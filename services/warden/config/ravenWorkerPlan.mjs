/**
 * @file Restricted, optional remote Raven ingest worker descriptor.
 */
import path from "node:path";
import {resolveServiceImage} from "./images.mjs";
import {isWindowsAbsolutePath} from "../filesystem/storageLayout.mjs";
import {ravenWorkerServices} from "./workerIdentity.mjs";

/** @param {object} env Deployment environment. @returns {object} Explicit additional worker settings, never public configuration. */
export const resolveAdditionalWorkers = env => {
  let value;
  try { value = JSON.parse(env.SCRIPTARR_RAVEN_WORKERS || "{}"); }
  catch { throw new Error("SCRIPTARR_RAVEN_WORKERS must be a JSON object."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("SCRIPTARR_RAVEN_WORKERS must be a JSON object.");
  return value;
};

/** @param {object} options Worker plan options. @returns {object[]} All assigned worker descriptors, or local descriptors for a worker-only steward. */
export const resolveRavenWorkerPlans = options => {
  const {env, topology, localOnly = false, containerNameFor = name => name} = options;
  const extra = resolveAdditionalWorkers(env);
  for (const name of Object.keys(extra)) if (!ravenWorkerServices(topology).includes(name) || name === "scriptarr-raven-worker") throw new Error("Additional worker configuration requires an assigned named worker.");
  const workers = ravenWorkerServices(topology).filter(name => !localOnly || topology.owners[name] === topology.hostId)
    .map(serviceName => resolveRavenWorkerPlan({...options, serviceName, containerName: containerNameFor(serviceName)}));
  if (!localOnly && workers.reduce((sum, worker) => sum + Number(worker.env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY), 0) > 8) throw new Error("The configured conversion pool cannot exceed eight lanes.");
  const tokens = workers.map(worker => worker.env.SCRIPTARR_SERVICE_TOKEN);
  if (new Set(tokens).size !== tokens.length) throw new Error("Every conversion worker requires a distinct token.");
  return workers;
};

/** @param {object} env Deployment environment. @param {object[]} workers Worker plans. @returns {number} Global pool bound, independently reducible without cancelling leases. */
export const resolveWebpPoolCapacity = (env, workers) => {
  const total = workers.reduce((sum, worker) => sum + Number(worker.env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY), 0) || resolveWebpChapterConcurrency(env);
  const raw = String(env.SCRIPTARR_RAVEN_WEBP_POOL_CAPACITY || total);
  if (!/^[1-8]$/.test(raw) || Number(raw) > total) throw new Error("WebP pool capacity must be 1 through 8 and cannot exceed assigned lanes.");
  return Number(raw);
};

/**
 * Resolve the single deployment-owned bound shared by the worker and durable pool.
 * @param {NodeJS.ProcessEnv} env Deployment environment.
 * @returns {number} One through four independent chapter lanes.
 */
export const resolveWebpChapterConcurrency = env => {
  const value = env.SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY || "1";
  if (!["1", "2", "3", "4"].includes(value)) throw new Error("WebP chapter concurrency must be 1 through 4.");
  return Number(value);
};

/**
 * Validate the worker-only broker identity and build its bounded CPU runtime.
 * No worker receives a coordinator credential, canonical file mount or provider configuration.
 *
 * @param {object} options deployment configuration
 * @param {NodeJS.ProcessEnv} options.env host environment
 * @param {object} options.topology authoritative placement
 * @param {object} options.serviceTokens existing coordinator/service credentials
 * @param {object} options.storageLayout host-local storage layout
 * @param {string} options.containerName prefixed worker container name
 * @param {string} [options.serviceName] Independent managed worker name.
 * @returns {object | null} optional service descriptor
 */
export const resolveRavenWorkerPlan = ({env, topology, serviceTokens, storageLayout, containerName, serviceName = "scriptarr-raven-worker"}) => {
  const additional = serviceName === "scriptarr-raven-worker" ? null : resolveAdditionalWorkers(env)[serviceName];
  if (serviceName !== "scriptarr-raven-worker" && (!additional || typeof additional !== "object" || Array.isArray(additional))) throw new Error("Named workers require explicit configuration.");
  const concurrency = additional ? Number(additional.chapterConcurrency ?? 1) : resolveWebpChapterConcurrency(env);
  if (![1, 2, 3, 4].includes(concurrency)) throw new Error("WebP chapter concurrency must be 1 through 4.");
  const workerHostId = topology.owners[serviceName];
  if (!topology.enabled || !workerHostId) return null;
  if (workerHostId === topology.primaryHostId) throw new Error("Raven ingest worker must be assigned to a remote host.");
  const token = String(additional ? additional.serviceToken || "" : env.SCRIPTARR_RAVEN_WORKER_SERVICE_TOKEN || "").trim();
  if (!token || /-dev-token$/i.test(token) || Object.values(serviceTokens).some(value => String(value).trim() === token)) {
    throw new Error("Raven worker requires an explicit non-development service token distinct from every other service.");
  }
  const primary = topology.hosts.find(host => host.id === topology.primaryHostId);
  let url;
  try { url = new URL(additional?.sageBaseUrl || env.SCRIPTARR_RAVEN_WORKER_SAGE_BASE_URL); } catch {
    throw new Error("Raven worker requires an explicit HTTPS Sage broker URL.");
  }
  if (url.protocol !== "https:" || url.hostname.replace(/^\[|\]$/g, "") !== primary.address
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Raven worker broker must use HTTPS on the primary host with no path or credentials.");
  }
  const caFile = String(additional?.caFile || env.SCRIPTARR_RAVEN_WORKER_CA_FILE || "").trim();
  if ((!path.isAbsolute(caFile) && !isWindowsAbsolutePath(caFile)) || /[\0\r\n]/.test(caFile) || !/\.(crt|pem)$/i.test(caFile)) {
    throw new Error("Raven worker requires an absolute dedicated Sage CA file path.");
  }
  const folders = storageLayout.services["scriptarr-raven-worker"];
  const scratchVolume = additional?.scratchVolume;
  if (scratchVolume && !/^scriptarr-[a-z0-9][a-z0-9_-]{0,100}$/.test(scratchVolume)) throw new Error("Worker scratch volume requires a bounded Scriptarr volume name.");
  return {
    name: serviceName, containerName, image: resolveServiceImage(serviceName, {env}),
    optional: true,
    env: {
      SCRIPTARR_RAVEN_ROLE: "ingest-worker",
      SCRIPTARR_SERVICE_TOKEN: token,
      SCRIPTARR_SAGE_BASE_URL: url.origin,
      SCRIPTARR_RAVEN_WORKER_CA_FILE: "/app/worker-tls/ca.crt",
      SCRIPTARR_RAVEN_WORKER_ID: workerHostId,
      SCRIPTARR_RAVEN_WORKER_SCRATCH_ROOT: "/work",
      SCRIPTARR_RAVEN_LOG_DIR: "/app/logs",
      SCRIPTARR_RAVEN_DERIVED_IMAGE_FORMAT: "webp",
      SCRIPTARR_RAVEN_WEBP_THREADS: "2",
      SCRIPTARR_RAVEN_WEBP_PAGE_CONCURRENCY: "1",
      SCRIPTARR_RAVEN_WORKER_CHAPTER_CONCURRENCY: String(concurrency),
      SCRIPTARR_RAVEN_WEBP_QUALITY: "85",
      SCRIPTARR_RAVEN_WEBP_METHOD: "4",
      JAVA_TOOL_OPTIONS: `-Xms128m -Xmx1536m -XX:MaxDirectMemorySize=256m -XX:ActiveProcessorCount=${concurrency * 2}`
    },
    mounts: [scratchVolume ? {hostPath: scratchVolume, containerPath: "/work", type: "volume"} : folders.scratch, folders.logs, {hostPath: caFile, containerPath: "/app/worker-tls/ca.crt", readOnly: true}],
    networkAliases: [serviceName], publishedPorts: [], containerPort: 8080,
    extraArgs: ["--cpus", String(concurrency * 2), "--memory", `${2 + concurrency * 2}g`, "--memory-swap", `${2 + concurrency * 2}g`, "--runtime", "runc", "--cap-drop", "ALL"],
    healthCheck: {command: "curl -fsS http://127.0.0.1:8080/health | grep -Eq '\"ready\"[[:space:]]*:[[:space:]]*true'", interval: "15s", timeout: "5s", startPeriod: "25s", retries: 5}
  };
};
