// How long a read may go without a byte before it is sent again. As often as the
// app asks for a snapshot, so a connection that died is replaced no later than
// the next poll would have been sent.
export const FIRST_PATIENCE_MS = 5_000;
export const MAX_PATIENCE_MS = 60_000;

/** What one kind of read has lately needed. Kept from one to the next. */
export interface Patience {
  ms?: number;
}

/** Sends a read until it is answered in full, and returns that answer.
 *
 * A server or a network that takes a request and then says nothing would keep it
 * open for minutes, and with it one of the six connections a browser opens to a
 * server. So a request that is silent for too long is cancelled, which closes its
 * connection, and sent again. Only silence counts: a download that goes on, however
 * slowly, is never cut. Where silences are long the patience grows, so that no
 * answer that would come within `MAX_PATIENCE_MS` is cut for ever.
 *
 * Only for what can be sent twice. `stop` cancels it for good. */
export async function fetchPatiently(
  send: (signal: AbortSignal) => Promise<Response>,
  patience: Patience,
  stop?: AbortSignal,
): Promise<Response> {
  for (let attempt = 1; ; attempt += 1) {
    const request = new AbortController();
    const cancel = () => request.abort();
    const limit = patience.ms ?? FIRST_PATIENCE_MS;
    let silent = false;
    let longest = 0;
    let heardAt = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listen = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        silent = true;
        cancel();
      }, limit);
    };
    const heard = () => {
      const now = performance.now();
      longest = Math.max(longest, now - heardAt);
      heardAt = now;
      listen();
    };
    stop?.addEventListener("abort", cancel);
    if (stop?.aborted) cancel();
    try {
      listen();
      const response = await send(request.signal);
      heard();
      const chunks: BlobPart[] = [];
      if (response.body) {
        const reader = response.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          heard();
          if (done) break;
          chunks.push(value as BlobPart);
        }
      }
      // No longer than the limit: more than that is a computer that slept.
      const needed = 2 * Math.min(longest, limit);
      patience.ms = Math.min(MAX_PATIENCE_MS, Math.max(FIRST_PATIENCE_MS, needed));
      const { status, statusText, headers } = response;
      return new Response(chunks.length > 0 ? new Blob(chunks) : null, {
        status,
        statusText,
        headers,
      });
    } catch (error) {
      if (!silent || stop?.aborted) throw error;
      // The first is sent again just as soon: a single lost connection is the
      // likeliest reason.
      if (attempt > 1) patience.ms = Math.min(MAX_PATIENCE_MS, 2 * limit);
    } finally {
      clearTimeout(timer);
      stop?.removeEventListener("abort", cancel);
    }
  }
}
