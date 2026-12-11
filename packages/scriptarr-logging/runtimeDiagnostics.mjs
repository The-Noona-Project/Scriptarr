/** @file Redacted request timing and event-loop diagnostics for server runtimes. */
import {randomUUID} from "node:crypto";
import {monitorEventLoopDelay} from "node:perf_hooks";

let loop;
/** Return an allowlisted cause without copying URLs or exception messages.
 * @param {any} error Failure object.
 * @returns {string} Safe cause category.
 */
export const transportFailureCode = error => {
  const code = error?.cause?.code || error?.code || error?.name;
  return /^(?:E(?:CONNRESET|CONNREFUSED|TIMEDOUT|HOSTUNREACH|AI_AGAIN|PIPE|N[OE]TFOUND)|UND_ERR_[A-Z_]+|STORE_TIMEOUT|TimeoutError|AbortError)$/.test(code || "") ? code : "UPSTREAM_FAILURE";
};

/** Create observational middleware using route patterns, never raw credential paths.
 * @param {object} logger Structured service logger.
 * @returns {Function} Express request middleware.
 */
export const requestDiagnostics = logger => {
  if (!loop) {
    loop = monitorEventLoopDelay({resolution: 20}); loop.enable();
    const reset = setInterval(() => loop.reset(), 30000); reset.unref();
  }
  return (req, res, next) => {
    const incoming = req.get("X-Request-Id");
    res.locals.requestId = /^[a-f0-9-]{36}$/i.test(incoming || "") ? incoming : randomUUID();
    res.setHeader("X-Request-Id", res.locals.requestId);
    const startedAt = performance.now();
    res.once("finish", () => {
      const durationMs = Math.round(performance.now() - startedAt);
      if (durationMs < 1000 && res.statusCode < 500) return;
      logger.warn("Service request timing.", {requestId: res.locals.requestId, route: req.route?.path || "unmatched",
        method: req.method, status: res.statusCode, durationMs, eventLoopMaxMs: Math.round(loop.max / 1e6)});
    });
    next();
  };
};
