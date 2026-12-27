import type { FlushPayload, TransportResult } from "./types";

// Retry-After can be delta-seconds or an HTTP-date.
function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const date = Date.parse(header);
  if (!Number.isNaN(date)) {
    return Math.max(0, date - Date.now());
  }
  return undefined;
}

// Browsers refuse keepalive bodies over 64 KB. A character is at most 3 bytes.
const MAX_KEEPALIVE_LENGTH = 20_000;

let rejectionLogged = false;

// Rejected events are gone for good, so this prints without `debug`: with a
// wrong key it is the only sign of what happened. Once per context, so a
// published build does not fill the console.
function logRejection(status: number): void {
  if (rejectionLogged || typeof console === "undefined") return;
  rejectionLogged = true;
  console.error(
    `[moderok] ${status === 401 ? "Unknown appKey" : `Rejected (${status})`}: events are dropped. Check Moderok.init().`,
  );
}

export async function sendPayload(
  endpoint: string,
  payload: FlushPayload,
  debug: boolean,
): Promise<TransportResult> {
  try {
    const body = JSON.stringify(payload);
    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "text/plain;charset=UTF-8",
      },
      body,
      // Lets a request outlive the popup or page that sent it.
      keepalive: body.length < MAX_KEEPALIVE_LENGTH,
    });

    if (response.ok) {
      return { success: true };
    }

    // 429 (usage cap or rate limit) is retryable: the events are valid, the
    // server just can't take them right now. Dropping them here would erase
    // whole user-days permanently during capped windows.
    if (response.status >= 500 || response.status === 429) {
      if (debug && typeof console !== "undefined") {
        console.warn(`[moderok] Will retry: status ${response.status}.`);
      }
      return {
        success: false,
        retryable: true,
        status: response.status,
        retryAfterMs: parseRetryAfterMs(response.headers.get("Retry-After")),
      };
    }

    logRejection(response.status);
    return { success: false, retryable: false, status: response.status };
  } catch (error) {
    if (debug && typeof console !== "undefined") {
      console.warn("[moderok] Will retry: network error.", error);
    }

    return { success: false, retryable: true };
  }
}
