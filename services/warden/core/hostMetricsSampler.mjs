/** @file Numeric Linux host counters for bounded conversion admission. */
import {readFile} from "node:fs/promises";
import {runDocker} from "../docker/dockerCli.mjs";

/** Build a host sampler without collecting process names, files or application activity.
 * @param {object} options Managed worker names and injectable OS/Docker readers.
 * @param {string[]} [options.workerNames] Local managed worker containers.
 * @param {Function} [options.read] Host counter reader.
 * @param {Function} [options.docker] Bounded Docker command runner.
 * @returns {Function} Numeric counter sampler.
 */
export const createHostMetricsSampler = ({workerNames = [], read = path => readFile(path, "utf8"), docker = runDocker} = {}) => {
  let previous = null;
  return async () => {
    const [stat, meminfo] = await Promise.all([read("/proc/stat"), read("/proc/meminfo")]);
    const cpu = stat.split("\n")[0].trim().split(/\s+/).slice(1, 9).map(Number);
    const memory = Object.fromEntries(meminfo.split("\n").filter(Boolean).map(line => { const [key, value] = line.split(":"); return [key, Number.parseInt(value, 10) * 1024]; }));
    const first = previous == null, delta = cpu.map((n, i) => n - (previous?.[i] ?? n)), total = delta.reduce((a, b) => a + b, 0); previous = cpu;
    if (first) return null; // The first counter snapshot establishes a baseline, not a measured zero.
    const metrics = {cpuPercent: total > 0 ? 100 * (total - delta[3] - delta[4]) / total : 0, ioWaitPercent: total > 0 ? 100 * delta[4] / total : 0, availableMemoryBytes: memory.MemAvailable};
    if (workerNames.length) {
      const result = await docker(["stats", "--no-stream", "--format", "{{json .}}", ...workerNames], {timeoutMs: 10000, maxOutputChars: 8192});
      const rows = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      metrics.workerMemoryRatio = Math.max(0, ...rows.map(row => Number.parseFloat(row.MemPerc) / 100));
    }
    return metrics;
  };
};
