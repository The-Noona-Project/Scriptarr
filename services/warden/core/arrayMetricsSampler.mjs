/** @file Read-only Unraid physical-array counter deltas; unsupported or incomplete counters stay unavailable. */
import {readFile} from "node:fs/promises";

/** Sample the devices identified by Unraid, excluding unrelated cache/OS disks.
 * @param {object} [options] Injectable counter readers and clock.
 * @param {Function} [options.read] Text counter reader.
 * @param {Function} [options.now] Millisecond clock.
 * @returns {Function} Numeric array metrics, or null until a complete delta exists.
 */
export const createArrayMetricsSampler = ({read = path => readFile(path, "utf8"), now = Date.now} = {}) => {
  let previous;
  return async () => {
    try {
      const [mdText, diskText] = await Promise.all([read("/proc/mdstat"), read("/proc/diskstats")]);
      const md = Object.fromEntries(mdText.trim().split("\n").map(line => {const i = line.indexOf("="); return [line.slice(0, i), line.slice(i + 1)];}));
      if (md.mdState !== "STARTED") {previous = null; return null;}
      const names = Object.keys(md).filter(key => /^rdevName\.\d+$/.test(key)).map(key => md[key]).filter(Boolean).sort();
      const devices = Object.fromEntries(diskText.trim().split("\n").map(line => {const a = line.trim().split(/\s+/); return [a[2], a.slice(3).map(Number)];}));
      if (!names.length || new Set(names).size !== names.length || names.some(name => !devices[name] || devices[name].length < 11)) {previous = null; return null;}
      const current = {at: now(), names, devices}, old = previous; previous = current;
      if (!old || JSON.stringify(names) !== JSON.stringify(old.names) || current.at <= old.at) return null;
      const ms = current.at - old.at;
      if (ms > 90000) return null;
      const deltas = names.map(name => devices[name].slice(0, 11).map((n, i) => i === 8 ? n : n - old.devices[name][i]));
      if (deltas.some(a => a.some(n => !Number.isFinite(n) || n < 0))) return null;
      const ids = Object.keys(md).filter(key => /^rdevName\.\d+$/.test(key) && md[key]).map(key => key.slice("rdevName.".length));
      if (ids.some(id => !Object.hasOwn(md, "rdevNumErrors." + id) || !md["rdevStatus." + id])) return null;
      const errors = ids.map(id => Number(md["rdevNumErrors." + id]));
      if (errors.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
      const degraded = ["mdNumDisabled", "mdNumMissing", "mdNumInvalid", "mdNumWrong"].map(key => Number(md[key] ?? 0));
      if (degraded.some(n => !Number.isSafeInteger(n) || n < 0)) return null;
      return {
        arrayDeviceCount: names.length, arrayDeviceErrors: Math.max(errors.reduce((a, b) => a + b, 0) + ids.filter(id => md["rdevStatus." + id] !== "DISK_OK").length,
          ...degraded, Math.max(0, Number(md.mdNumDisks || names.length) - names.length)),
        arrayReadAwaitMs: Math.max(...deltas.map(d => d[0] ? d[3] / d[0] : 0)),
        arrayWriteAwaitMs: Math.max(...deltas.map(d => d[4] ? d[7] / d[4] : 0)),
        arrayQueueDepth: Math.max(...deltas.map(d => d[10] / ms)),
        arrayBusyPercent: Math.min(100, Math.max(...deltas.map(d => 100 * d[9] / ms))),
        arrayReadBytesPerSecond: deltas.reduce((n, d) => n + d[2] * 512000 / ms, 0),
        arrayWriteBytesPerSecond: deltas.reduce((n, d) => n + d[6] * 512000 / ms, 0)
      };
    } catch {previous = null; return null;}
  };
};
