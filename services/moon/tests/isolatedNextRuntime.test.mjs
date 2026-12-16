import assert from "node:assert/strict";
import http from "node:http";
import {EventEmitter} from "node:events";
import {test} from "node:test";
import {createIsolatedNextRuntime} from "../lib/createIsolatedNextRuntime.mjs";

const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const stop = server => new Promise(resolve => {server.closeAllConnections(); server.close(resolve);});
const fakeChild = () => {
  const c = new EventEmitter(); c.connected = true; c.unref = () => {}; c.channel = {unref() {}};
  c.kill = () => {c.connected = false; c.emit("exit", 0);}; return c;
};

test("isolated runtime streams original paths, cookies, status and response headers through loopback", async t => {
  const target = http.createServer((req, res) => {assert.equal(req.url, "/reader/manga/t/c?page=2"); assert.equal(req.headers.cookie, "scriptarr_session=isolated-proof"); assert.equal(req.headers.host, "pax.test"); res.writeHead(206, {"Content-Type": "text/plain", "Set-Cookie": "test=kept; HttpOnly", "Cache-Control": "private"}); res.write("first-"); setTimeout(() => res.end("last"), 10);});
  const port = await listen(target), child = fakeChild();
  const runtime = await createIsolatedNextRuntime({app: "reader", forkImpl: (_file, args) => {assert.deepEqual(args, ["reader"]); queueMicrotask(() => child.emit("message", {type: "ready", port})); return child;}});
  const parent = http.createServer(runtime.handle), parentPort = await listen(parent);
  t.after(async () => {runtime.close(); await stop(parent); await stop(target);});
  const response = await new Promise((resolve, reject) => http.get(`http://127.0.0.1:${parentPort}/reader/manga/t/c?page=2`, {headers: {Cookie: "scriptarr_session=isolated-proof", Host: "pax.test"}}, res => {
    let body = ""; res.on("data", b => {body += b;}); res.on("end", () => resolve({status: res.statusCode, body, cookies: res.headers["set-cookie"]})); res.on("error", reject);
  }).on("error", reject));
  assert.equal(response.status, 206); assert.equal(response.body, "first-last"); assert.deepEqual(response.cookies, ["test=kept; HttpOnly"]);
});

test("startup deadline kills a failed child and removes the parent lifecycle listener", async () => {
  const count = process.listenerCount("exit"), child = fakeChild();
  await assert.rejects(createIsolatedNextRuntime({app: "reader", startTimeoutMs: 15, forkImpl: () => child}), /startup timed out/);
  assert.equal(child.connected, false); assert.equal(process.listenerCount("exit"), count);
});

test("parent HTML no-store survives child cache headers while versioned assets retain caching", async t => {
  const target = http.createServer((_req, res) => {res.writeHead(200, {"Cache-Control": "public,max-age=31536000,immutable", "CDN-Cache-Control": "public,max-age=31536000"}); res.end("data");});
  const port = await listen(target), child = fakeChild();
  const runtime = await createIsolatedNextRuntime({app: "user", forkImpl: () => {queueMicrotask(() => child.emit("message", {type: "ready", port})); return child;}});
  const parent = http.createServer((req, res) => {if (req.url === "/") res.setHeader("Cache-Control", "no-store"); void runtime.handle(req, res);}), parentPort = await listen(parent);
  t.after(async () => {runtime.close(); await stop(parent); await stop(target);});
  const html = await fetch(`http://127.0.0.1:${parentPort}/`); assert.equal(html.headers.get("cache-control"), "no-store"); assert.equal(html.headers.get("cdn-cache-control"), null); await html.text();
  const asset = await fetch(`http://127.0.0.1:${parentPort}/_next/static/app.hash.js`); assert.equal(asset.headers.get("cache-control"), "public,max-age=31536000,immutable"); await asset.text();
});

test("aborted browser navigation closes its upstream stream without breaking the renderer", async t => {
  const target = http.createServer((_req, res) => {res.write("start"); setTimeout(() => res.end("end"), 40);});
  const port = await listen(target), child = fakeChild();
  const runtime = await createIsolatedNextRuntime({app: "reader", forkImpl: () => {queueMicrotask(() => child.emit("message", {type: "ready", port})); return child;}});
  const parent = http.createServer(runtime.handle), parentPort = await listen(parent);
  t.after(async () => {runtime.close(); await stop(parent); await stop(target);});
  await new Promise(resolve => {const req = http.get(`http://127.0.0.1:${parentPort}/reader`, res => res.once("data", () => {req.destroy(); resolve();})); req.on("error", resolve);});
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(await (await fetch(`http://127.0.0.1:${parentPort}/reader`)).text(), "startend"); assert.equal(child.connected, true);
});

test("a crashed renderer returns uncached errors and coalesces recovery without affecting sibling runtimes", async t => {
  const target = http.createServer((_req, res) => res.end("ready")), port = await listen(target), children = [];
  const runtime = await createIsolatedNextRuntime({app: "user", forkImpl: () => {const c = fakeChild(); children.push(c); setTimeout(() => c.emit("message", {type: "ready", port}), 10); return c;}});
  const parent = http.createServer(runtime.handle), parentPort = await listen(parent);
  t.after(async () => {runtime.close(); await stop(parent); await stop(target);});
  children[0].kill();
  const unavailable = await fetch(`http://127.0.0.1:${parentPort}/library`); assert.equal(unavailable.status, 503); assert.equal(unavailable.headers.get("cache-control"), "no-store"); await unavailable.text();
  await new Promise(resolve => setTimeout(resolve, 1050));
  const responses = await Promise.all([1, 2, 3].map(() => fetch(`http://127.0.0.1:${parentPort}/library`).then(r => r.text())));
  assert.deepEqual(responses, ["ready", "ready", "ready"]); assert.equal(children.length, 2);
});
