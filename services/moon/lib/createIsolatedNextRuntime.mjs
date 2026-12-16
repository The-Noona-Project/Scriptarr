/** @file Separate Next module registries while retaining Moon's authenticated same-origin routing. */
import http from "node:http";
import {fork} from "node:child_process";
import {fileURLToPath} from "node:url";

const workerFile = fileURLToPath(new URL("./nextRuntimeWorker.mjs", import.meta.url));
const hopHeaders = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);

/** Create one application worker and a bounded streaming loopback proxy.
 * @param {object} options Runtime identity and injectable lifecycle dependencies.
 * @param {string} options.app User, reader or admin application.
 * @param {object} [options.logger] Existing service logger.
 * @param {Function} [options.forkImpl] Child-process factory.
 * @param {number} [options.startTimeoutMs] Startup deadline.
 * @returns {Promise<object>} Ready request handler and explicit shutdown operation.
 */
export const createIsolatedNextRuntime = async ({app, logger, forkImpl = fork, startTimeoutMs = 60000}) => {
  if (!["user", "reader", "admin"].includes(app)) throw new Error("Unknown Next application.");
  let child, port, pending, closed = false, lastStart = 0;
  const onParentExit = () => child?.kill("SIGTERM");
  process.once("exit", onParentExit);
  const start = () => {
    if (closed) return Promise.reject(new Error("Page runtime is closed."));
    if (port && child?.connected) return Promise.resolve(port);
    if (pending) return pending;
    if (Date.now() - lastStart < 1000) return Promise.reject(new Error("Page runtime is recovering."));
    lastStart = Date.now();
    pending = new Promise((resolve, reject) => {
      const instance = forkImpl(workerFile, [app], {stdio: ["ignore", "inherit", "inherit", "ipc"]}); child = instance;
      let settled = false;
      const finish = (error, value) => {if (settled) return; settled = true; clearTimeout(deadline); error ? reject(error) : resolve(value);};
      const deadline = setTimeout(() => {finish(new Error("Page runtime startup timed out.")); instance.kill("SIGTERM");}, startTimeoutMs);
      instance.on("message", message => {
        if (message?.type === "ready" && Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) {
          port = message.port; instance.unref?.(); instance.channel?.unref?.(); finish(null, port);
        } else if (message?.type === "failed") finish(new Error("Page runtime could not prepare."));
      });
      instance.once("error", () => {if (child === instance) port = null; finish(new Error("Page runtime could not start."));});
      instance.once("exit", () => {if (child === instance) port = null; finish(new Error("Page runtime exited."));});
    }).finally(() => {pending = null;});
    return pending;
  };
  const unavailable = response => {
    if (response.destroyed || response.writableEnded) return;
    if (response.headersSent) {response.destroy(); return;}
    response.statusCode = 503; response.setHeader("Cache-Control", "no-store"); response.end("Page rendering is temporarily unavailable.");
  };
  const handle = async (request, response) => {
    let target;
    try {target = await start();} catch {unavailable(response); return;}
    if (response.destroyed || request.aborted) return;
    await new Promise(resolve => {
      let settled = false;
      const finish = () => {if (!settled) {settled = true; resolve();}};
      const headers = Object.fromEntries(Object.entries(request.headers).filter(([key]) => !hopHeaders.has(key.toLowerCase())));
      const upstream = http.request({hostname: "127.0.0.1", port: target, path: request.url, method: request.method, headers}, result => {
        response.statusCode = result.statusCode || 502;
        const parentNoStore = String(response.getHeader("Cache-Control") || "").includes("no-store");
        const cacheHeaders = new Set(["cache-control", "surrogate-control", "cdn-cache-control", "vercel-cdn-cache-control", "expires"]);
        for (const [key, value] of Object.entries(result.headers)) {
          if (value != null && !hopHeaders.has(key.toLowerCase()) && !(parentNoStore && cacheHeaders.has(key.toLowerCase()))) response.setHeader(key, value);
        }
        result.once("error", () => {unavailable(response); finish();});
        result.once("aborted", () => {unavailable(response); finish();});
        result.once("end", finish); result.pipe(response);
      });
      upstream.setTimeout(30000, () => upstream.destroy(new Error("Page runtime response timed out.")));
      upstream.once("error", () => {unavailable(response); finish();});
      request.once("aborted", () => {upstream.destroy(); finish();});
      request.once("error", () => {upstream.destroy(); finish();});
      response.once("error", () => {upstream.destroy(); finish();});
      response.once("close", () => {if (!response.writableEnded) upstream.destroy(); finish();});
      if (request.readableEnded) upstream.end(); else request.pipe(upstream);
    });
  };
  const close = () => {closed = true; port = null; child?.kill("SIGTERM"); process.removeListener("exit", onParentExit);};
  try {await start(); logger?.info?.("Moon isolated page runtime prepared.", {app});}
  catch (error) {close(); throw error;}
  return {handle, close};
};
