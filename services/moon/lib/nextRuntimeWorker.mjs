/** @file One process-local Next application. Only its parent can reach the ephemeral loopback listener. */
import http from "node:http";
import path from "node:path";
import next from "next";

const app = process.argv[2];
if (!["user", "reader", "admin"].includes(app) || !process.send) throw new Error("A managed Next application is required.");
const runtime = next({dev: false, dir: path.join(process.cwd(), "apps", app + "-next"), customServer: true});
let server, closing = false;
const close = () => {
  if (closing) return; closing = true;
  const deadline = setTimeout(() => process.exit(1), 5000); deadline.unref();
  if (server) server.close(() => process.exit(0)); else process.exit(0);
};
process.once("disconnect", close); process.once("SIGTERM", close); process.once("SIGINT", close);
try {
  await runtime.prepare();
  const handler = runtime.getRequestHandler();
  server = http.createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch(() => {
      if (!response.headersSent) {response.statusCode = 503; response.setHeader("Cache-Control", "no-store"); response.end("Page rendering is temporarily unavailable.");}
      else response.destroy();
    });
  });
  await new Promise((resolve, reject) => {server.once("error", reject); server.listen(0, "127.0.0.1", resolve);});
  process.send({type: "ready", port: server.address().port});
} catch {
  process.send?.({type: "failed"}); close();
}
