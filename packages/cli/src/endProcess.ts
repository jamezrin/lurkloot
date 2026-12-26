// What may still be open once `run` or `serve` has finished and is not worth
// waiting for: connections, name lookups, their timers, and the standard
// streams with nothing left to write. The names are Node's own, as
// process.getActiveResourcesInfo() gives them.
const LEFTOVERS = new Set([
  "TCPSocketWrap",
  "ConnectWrap",
  "GetAddrInfoReqWrap",
  "Timeout",
  "PipeWrap",
  "TTYWrap",
]);
const CHECK_INTERVAL_MS = 100;

// For `run` and `serve`, once their loop has returned: farming has stopped,
// everything is saved and the storage is closed. The process then normally ends
// by itself within milliseconds. In an outage it would not: a connection that is
// being opened cannot be cancelled, and Node waits until it times out, for longer
// than `docker stop` does. So this ends the process when nothing but leftovers
// keeps it running. Anything else, such as a file being written or output that a
// slow reader has not taken yet, is still waited for.
export function endProcessWhenDone(): void {
  setInterval(() => {
    if (process.getActiveResourcesInfo().every((kind) => LEFTOVERS.has(kind))) process.exit();
  }, CHECK_INTERVAL_MS).unref();
}
