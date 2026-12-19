/** @file Short-lived, memory-only inference work. Store neither prompts nor bearer tokens in receipts. */
import {randomUUID, timingSafeEqual} from "node:crypto";

const healthy = (row, now) => row?.ready && now - row.seen < 15000;
const numeric = (value, max) => (Number.isFinite(value) && value >= 0 && value <= max ? value : null);
const equal = (a, b) => a && b && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Issue a single fenced lease per job. Only public document batches and eligible, anonymous WebP segments can leave the primary.
 * @param {{primary:string,desktop:string,publicGpu?:string,clock?:Function}} options Per-worker credentials and optional test clock.
 * @returns {object} Scheduler, polling endpoint and safe metrics.
 */
export function createAiWorkerBroker({primary, desktop, publicGpu, clock = Date.now}) {
  const credentials = Object.entries({primary, publicGpu, desktop}).filter(([, value]) => value);
  if (new Set(credentials.map(([, value]) => value)).size !== credentials.length)
    throw new Error("AI worker identities must differ.");
  const hosts = new Map(),
    pending = new Map();
  let paused = true,
    sample,
    healthySince,
    standbyUntil = 0;
  const pressure = () =>
    !sample || clock() - sample.at > 75000 || healthySince == null || clock() - healthySince < 300000;
  const metrics = ({availableMemoryBytes, gpuPercent, gpuFreeMiB}) => {
    const at = clock();
    if (!sample || at - sample.at > 75000) healthySince = undefined;
    sample = {at, gpuPercent: numeric(gpuPercent, 100), gpuFreeMiB: numeric(gpuFreeMiB, 100000)};
    if (
      sample.gpuPercent == null ||
      sample.gpuPercent >= 70 ||
      sample.gpuFreeMiB < 2500 ||
      !(availableMemoryBytes >= 6 * 1024 ** 3)
    )
      healthySince = undefined;
    else healthySince ??= at;
  };
  const available = (role) =>
    healthy(hosts.get(role), clock()) &&
    !(role === "desktop" && (paused || pressure())) &&
    !(role === "publicGpu" && clock() < standbyUntil);
  const run = (operation, data, {timeout = 2500, priority = 1} = {}) => {
    if (!available("primary") || pending.size >= 32) return Promise.reject(new Error("AI worker unavailable"));
    return new Promise((resolve, reject) => {
      const id = randomUUID(),
        deadline = clock() + timeout;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("AI worker deadline"));
      }, timeout);
      const finish = (ok, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (ok) resolve(result);
        else reject(new Error("AI worker failed"));
      };
      pending.set(id, {
        id,
        operation,
        data,
        priority,
        finish,
        deadline,
        publicBatch: operation === "embed-public",
      });
    });
  };
  let visionUntil = 0;
  const visionAllowed = () =>
    desktop &&
    !paused &&
    !pressure() &&
    hosts.get("desktop")?.visionCapable &&
    clock() - hosts.get("desktop").seen < 15000;
  const vision = (bytes) => {
    if (
      !visionAllowed() ||
      !Buffer.isBuffer(bytes) ||
      bytes.length > 6000000 ||
      bytes.toString("ascii", 0, 4) !== "RIFF" ||
      bytes.toString("ascii", 8, 12) !== "WEBP" ||
      [...pending.values()].some((x) => x.operation === "read-panel")
    )
      throw new Error("Vision unavailable");
    visionUntil = clock() + 60000;
    return run("read-panel", {image: bytes.toString("base64")}, {priority: 5, timeout: 55000});
  };
  const poll = (role, body) => {
    const now = clock();
    const {receipt} = body;
    if (receipt) {
      const job = pending.get(receipt.id);
      if (job && job.role === role && job.lease === receipt.lease && job.until > now && job.deadline > now) {
        if (
          job.operation === "read-panel" &&
          (role !== "desktop" || !body.visionCapable || !body.vision || paused || pressure())
        )
          job.finish(false);
        else if (receipt.ok !== true && role !== "primary" && job.operation !== "read-panel") {
          job.until = now;
          if (role === "publicGpu") standbyUntil = now + 60000;
        } else job.finish(receipt.ok === true, receipt.result);
      }
    }
    if ([...pending.values()].some((job) => job.role === "publicGpu" && job.until <= now))
      standbyUntil = now + 60000;
    const wantsVision =
      role === "desktop" &&
      body.visionCapable === true &&
      now < visionUntil &&
      !paused &&
      !pressure() &&
      (available("publicGpu") || ![...pending.values()].some((x) => x.publicBatch));
    const stop = role === "desktop" && (paused || pressure() || (available("publicGpu") && !wantsVision));
    const mode = role === "desktop" && body.visionCapable === true ? {vision: wantsVision} : {};
    hosts.set(role, {
      seen: now,
      visionCapable: role === "desktop" && body.visionCapable === true,
      ...mode,
      ready: !stop && body.ready === true && Boolean(body.vision) === wantsVision,
      paused: stop,
      pressure: role === "desktop" && pressure(),
      ...(role === "desktop" ? sample : {}),
      inferenceMs: numeric(body.inferenceMs, 120000),
    });
    if (!available(role)) return {paused: stop, ...mode};
    const job = [...pending.values()]
      .sort((a, b) => a.priority - b.priority)
      .find((item) => {
        if (item.deadline <= now || item.until > now) return false;
        if (item.operation === "read-panel") return wantsVision;
        if (wantsVision) return false;
        if (item.publicBatch) {
          if (item.role) (item.failed ||= new Set()).add(item.role);
          const preferred = ["publicGpu", "desktop"].find((host) => !item.failed?.has(host) && available(host));
          if (preferred) return role === preferred;
          if (
            desktop &&
            !paused &&
            !pressure() &&
            !item.failed?.has("desktop") &&
            item.deadline - now > 12000 &&
            hosts.get("desktop")?.seen > now - 15000
          )
            return false;
        }
        return role === "primary";
      });
    if (!job) return {paused: stop, ...mode};
    job.role = role;
    job.lease = randomUUID();
    job.until = Math.min(job.deadline, now + (wantsVision ? 40000 : role === "primary" ? 30000 : 9500));
    return {
      ...mode,
      job: {id: job.id, lease: job.lease, operation: job.operation, data: job.data, ttl: job.until - now},
    };
  };
  const handle = (req, res) => {
    const key = /^Bearer ([!-~]{32,256})$/.exec(req.headers.authorization || "")?.[1];
    const role = credentials.find(([, value]) => equal(value, key))?.[0];
    if (!role || !req.socket.encrypted) return res.sendStatus(403);
    res.set("Cache-Control", "no-store").json(poll(role, req.body || {}));
  };
  return {
    run,
    vision,
    visionAllowed,
    poll,
    available,
    handle,
    metrics,
    setPaused(value) {
      paused = value;
    },
    status: () => ({
      paused,
      pending: pending.size,
      workers: Object.fromEntries(
        ["primary", "publicGpu", "desktop"].map((role) => [
          role,
          {...hosts.get(role), ready: Boolean(available(role))},
        ]),
      ),
    }),
  };
}
