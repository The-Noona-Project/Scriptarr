/**
 * @file Scriptarr Warden module: services/warden/core/managedStackRuntime.mjs.
 */
import {
  DEFAULT_DOCKER_SOCKET_PATH,
  DEFAULT_STACK_ID,
  DEFAULT_WARDEN_CONTAINER_NAME,
  DEFAULT_WARDEN_NETWORK_ALIAS
} from "../config/constants.mjs";
import {resolveManagedNetworkName, resolveServicePlan, resolveStackMode} from "../config/servicePlan.mjs";
import {ensureScriptarrStorageFolders} from "../filesystem/storageLayout.mjs";
import {
  connectContainerToNetwork,
  disconnectContainerFromNetwork,
  dockerSocketAvailable,
  ensureDockerNetwork,
  inspectDockerContainer,
  listContainersByLabel,
  removeDockerContainer,
  runDetachedContainer,
  startDockerContainer,
  waitForContainerHealthy,
  waitForMySqlReady
} from "../docker/dockerCli.mjs";
import {toDockerDesktopHostPath} from "../filesystem/storageLayout.mjs";
import {resolveClusterTopology} from "../config/clusterTopology.mjs";
import {resolveMysqlConfig} from "../config/mysqlConfig.mjs";
import {containerDnsMatchesInspect} from "../config/containerDns.mjs";
import {isRavenWorkerService} from "../config/workerIdentity.mjs";
import {createConversionAdmissionRuntime} from "./conversionAdmissionRuntime.mjs";

const normalizeString = (value) => String(value ?? "").trim();

const DURATION_UNITS_IN_NANOSECONDS = Object.freeze({
  ns: 1n,
  us: 1000n,
  ms: 1000000n,
  s: 1000000000n,
  m: 60000000000n,
  h: 3600000000000n
});

const normalizeMapEntries = (entries) =>
  Object.entries(entries || {})
    .map(([key, value]) => [key, String(value)])
    .sort(([left], [right]) => left.localeCompare(right));

const mapFromEnvList = (envList = []) =>
  Object.fromEntries(envList.map((entry) => {
    const [key, ...value] = String(entry).split("=");
    return [key, value.join("=")];
  }));

const desiredMountsFor = (mounts) =>
  (mounts || [])
    .filter((mount) => mount?.hostPath && mount?.containerPath)
    .map((mount) => `${mount.type === "volume" ? "volume:" + mount.hostPath : toDockerDesktopHostPath(mount.hostPath)}=>${mount.containerPath}`)
    .sort();

const actualMountsFor = (inspect) =>
  (inspect?.Mounts || [])
    .filter((mount) => ["bind", "volume"].includes(mount.Type) && mount.Source && mount.Destination)
    .map((mount) => `${mount.Type === "volume" ? "volume:" + mount.Name : mount.Source}=>${mount.Destination}`)
    .sort();

const readOnlyMountsMatch = (mounts, inspect) => (mounts || []).filter(mount => mount.readOnly).every(mount =>
  (inspect?.Mounts || []).some(actual => actual.Type === "bind" && actual.Source === toDockerDesktopHostPath(mount.hostPath)
    && actual.Destination === mount.containerPath && actual.RW === false));

const normalizeHostIp = (ip) => !ip || ip === "0.0.0.0" || ip === "::" ? "*" : ip;
const desiredPortsFor = (ports) =>
  (ports || [])
    .map((entry) => `${normalizeHostIp(entry.hostIp)}:${entry.hostPort}:${entry.containerPort}`)
    .sort();

const actualPortsFor = (inspect) => {
  const bindings = inspect?.HostConfig?.PortBindings || {};
  return Object.entries(bindings)
    .flatMap(([containerPort, hostBindings]) =>
      (hostBindings || []).map((binding) => `${normalizeHostIp(binding.HostIp)}:${binding.HostPort}:${containerPort.replace(/\/tcp$/, "")}`)
    )
    .sort();
};

const desiredAliasesFor = (descriptor) =>
  (descriptor.networkAliases || []).slice().sort();

const actualAliasesFor = (inspect, networkName) =>
  ((inspect?.NetworkSettings?.Networks || {})[networkName]?.Aliases || [])
    .filter(Boolean)
    .sort();

const sameList = (left, right) =>
  left.length === right.length && left.every((entry, index) => entry === right[index]);

/** Compare Docker publication bindings with equivalent wildcard host addresses.
 * @param {object[]} ports Desired published ports.
 * @param {object} inspect Docker container inspection.
 * @returns {boolean} Whether the publication bindings match.
 */
export const publishedPortsMatch = (ports, inspect) => sameList(actualPortsFor(inspect), desiredPortsFor(ports));

const includesAll = (actual, desired) => desired.every((entry) => actual.includes(entry));

const resolveRestartPolicy = (descriptor) => descriptor.restartPolicy || "no";

const valuesForOption = (extraArgs = [], option) => {
  const values = [];
  const normalizedOption = normalizeString(option);
  for (let index = 0; index < extraArgs.length; index += 1) {
    const entry = normalizeString(extraArgs[index]);
    if (entry === normalizedOption && index + 1 < extraArgs.length) {
      values.push(normalizeString(extraArgs[index + 1]));
      index += 1;
      continue;
    }
    if (entry.startsWith(`${normalizedOption}=`)) {
      values.push(normalizeString(entry.slice(normalizedOption.length + 1)));
    }
  }
  return values.filter(Boolean);
};

const normalizeLinuxCapability = (value) => normalizeString(value).toUpperCase().replace(/^CAP_/, "");

/**
 * Compare explicit CPU and memory ceilings with Docker's normalized configuration.
 *
 * @param {string[]} extraArgs Docker CLI resource arguments
 * @param {object} inspect Docker inspect record
 * @returns {boolean} whether configured resource ceilings match
 */
export const resourceLimitsMatchExtraArgs = (extraArgs = [], inspect = {}) => {
  const cpus = valuesForOption(extraArgs, "--cpus")[0];
  if (Math.round(Number(cpus || 0) * 1e9) !== Number(inspect.HostConfig?.NanoCpus || 0)) return false;
  const memory = valuesForOption(extraArgs, "--memory")[0];
  if (memory) {
    const match = /^([\d.]+)([bkmg])?b?$/i.exec(memory);
    if (!match) return false;
    const multiplier = {b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3}[String(match[2] || "b").toLowerCase()];
    if (Math.round(Number(match[1]) * multiplier) !== Number(inspect.HostConfig?.Memory || 0)) return false;
  } else if (Number(inspect.HostConfig?.Memory || 0) !== 0) return false;
  const swap = valuesForOption(extraArgs, "--memory-swap")[0];
  if (swap) {
    const match = /^([\d.]+)([bkmg])?b?$/i.exec(swap);
    if (!match) return false;
    const multiplier = {b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3}[String(match[2] || "b").toLowerCase()];
    if (Math.round(Number(match[1]) * multiplier) !== Number(inspect.HostConfig?.MemorySwap || 0)) return false;
  }
  return true;
};

/**
 * Resolve desired Linux capabilities from descriptor extra Docker arguments.
 *
 * @param {string[]} extraArgs Docker CLI arguments
 * @returns {string[]} normalized capabilities
 */
export const desiredCapabilitiesForExtraArgs = (extraArgs = []) =>
  valuesForOption(extraArgs, "--cap-add")
    .map(normalizeLinuxCapability)
    .filter(Boolean)
    .sort();

/**
 * Resolve actual Linux capabilities from Docker inspect output.
 *
 * @param {Record<string, unknown>} inspect Docker inspect payload
 * @returns {string[]} normalized capabilities
 */
export const actualCapabilitiesForInspect = (inspect) =>
  (inspect?.HostConfig?.CapAdd || [])
    .map(normalizeLinuxCapability)
    .filter(Boolean)
    .sort();

const normalizeDeviceSpec = (spec) => {
  const [hostPath, containerPath] = normalizeString(spec).split(":");
  const host = normalizeString(hostPath);
  return host ? `${host}=>${normalizeString(containerPath) || host}` : "";
};

/**
 * Resolve desired device bindings from descriptor extra Docker arguments.
 *
 * @param {string[]} extraArgs Docker CLI arguments
 * @returns {string[]} normalized device bindings
 */
export const desiredDevicesForExtraArgs = (extraArgs = []) =>
  valuesForOption(extraArgs, "--device")
    .map(normalizeDeviceSpec)
    .filter(Boolean)
    .sort();

/**
 * Resolve actual device bindings from Docker inspect output.
 *
 * @param {Record<string, unknown>} inspect Docker inspect payload
 * @returns {string[]} normalized device bindings
 */
export const actualDevicesForInspect = (inspect) =>
  (inspect?.HostConfig?.Devices || [])
    .map((entry) => {
      const host = normalizeString(entry?.PathOnHost);
      const container = normalizeString(entry?.PathInContainer) || host;
      return host ? `${host}=>${container}` : "";
    })
    .filter(Boolean)
    .sort();

/**
 * Resolve the requested Docker runtime from descriptor extra Docker arguments.
 *
 * @param {string[]} extraArgs Docker CLI arguments
 * @returns {string} runtime name, or empty string when none is requested
 */
export const desiredRuntimeForExtraArgs = (extraArgs = []) =>
  valuesForOption(extraArgs, "--runtime")[0] || "";

/**
 * Resolve the actual Docker runtime from Docker inspect output.
 *
 * @param {Record<string, unknown>} inspect Docker inspect payload
 * @returns {string} runtime name, or empty string when Docker used its default runtime
 */
export const actualRuntimeForInspect = (inspect) => normalizeString(inspect?.HostConfig?.Runtime);

/**
 * Detect whether a Docker descriptor requested GPU access through CLI-style args.
 *
 * @param {string[]} [extraArgs] container runtime args
 * @returns {boolean} true when `--gpus` is requested
 */
export const desiredGpuRequestForExtraArgs = (extraArgs = []) =>
  valuesForOption(extraArgs, "--gpus").some(Boolean);

/**
 * Resolve the requested Docker GPU bindings from descriptor extra arguments.
 *
 * @param {string[]} extraArgs Docker CLI arguments
 * @returns {string[]} normalized GPU request values
 */
export const desiredGpuRequestsForExtraArgs = (extraArgs = []) =>
  valuesForOption(extraArgs, "--gpus")
    .map((entry) => normalizeString(entry).toLowerCase())
    .filter(Boolean)
    .sort();

const hasGpuCapability = (entry) =>
  (entry?.Capabilities || [])
    .some((capabilitySet) => (capabilitySet || []).map((value) => normalizeString(value).toLowerCase()).includes("gpu"));

/**
 * Resolve the actual Docker GPU bindings from Docker inspect data.
 *
 * @param {Record<string, unknown> | null | undefined} inspect Docker inspect payload
 * @returns {string[]} normalized GPU request values
 */
export const actualGpuRequestsForInspect = (inspect) =>
  (inspect?.HostConfig?.DeviceRequests || [])
    .filter(hasGpuCapability)
    .map((entry) => {
      const count = Number(entry?.Count);
      if (count === -1) {
        return "all";
      }
      const deviceIds = (entry?.DeviceIDs || [])
        .map((value) => normalizeString(value))
        .filter(Boolean)
        .sort();
      if (deviceIds.length > 0) {
        return `device=${deviceIds.join(",")}`;
      }
      if (Number.isInteger(count) && count > 0) {
        return String(count);
      }
      return "present";
    })
    .filter(Boolean)
    .sort();

/**
 * Detect whether Docker inspect data shows an assigned GPU device request.
 *
 * @param {Record<string, unknown> | null | undefined} inspect Docker inspect payload
 * @returns {boolean} true when a gpu capability set is present
 */
export const actualGpuRequestForInspect = (inspect) =>
  actualGpuRequestsForInspect(inspect).length > 0;

/**
 * Compare requested Docker GPU bindings with Docker's actual assignment.
 *
 * @param {string[]} extraArgs Docker CLI arguments
 * @param {Record<string, unknown> | null | undefined} inspect Docker inspect payload
 * @returns {boolean} true when the actual request satisfies the desired request
 */
export const gpuRequestsMatchExtraArgs = (extraArgs = [], inspect) => {
  const desired = desiredGpuRequestsForExtraArgs(extraArgs);
  if (desired.length === 0) {
    return true;
  }
  const actual = actualGpuRequestsForInspect(inspect);
  if (actual.length === 0) {
    return false;
  }
  return desired.every((entry) => entry === "all" ? actual.includes("all") : actual.includes(entry) || actual.includes("all"));
};

const toNanoseconds = (value) => {
  const normalized = normalizeString(value).toLowerCase();
  if (!normalized) {
    return null;
  }

  const match = normalized.match(/^(\d+)(ns|us|ms|s|m|h)$/);
  if (!match) {
    return null;
  }

  const [, amount, unit] = match;
  return BigInt(amount) * DURATION_UNITS_IN_NANOSECONDS[unit];
};

const desiredHealthCheckFor = (descriptor) => {
  if (!descriptor?.healthCheck?.command) {
    return null;
  }

  return {
    command: normalizeString(descriptor.healthCheck.command),
    interval: toNanoseconds(descriptor.healthCheck.interval),
    timeout: toNanoseconds(descriptor.healthCheck.timeout),
    startPeriod: toNanoseconds(descriptor.healthCheck.startPeriod),
    retries: Number.isInteger(descriptor.healthCheck.retries) ? descriptor.healthCheck.retries : null
  };
};

const actualHealthCheckFor = (inspect) => {
  const healthCheck = inspect?.Config?.Healthcheck;
  if (!healthCheck || !Array.isArray(healthCheck.Test) || healthCheck.Test[0] === "NONE") {
    return null;
  }

  const command = healthCheck.Test[0] === "CMD-SHELL"
    ? normalizeString(healthCheck.Test.slice(1).join(" "))
    : normalizeString(healthCheck.Test.join(" "));

  return {
    command,
    interval: typeof healthCheck.Interval === "bigint"
      ? healthCheck.Interval
      : BigInt(Number(healthCheck.Interval || 0)),
    timeout: typeof healthCheck.Timeout === "bigint"
      ? healthCheck.Timeout
      : BigInt(Number(healthCheck.Timeout || 0)),
    startPeriod: typeof healthCheck.StartPeriod === "bigint"
      ? healthCheck.StartPeriod
      : BigInt(Number(healthCheck.StartPeriod || 0)),
    retries: Number.isInteger(healthCheck.Retries) ? healthCheck.Retries : Number(healthCheck.Retries || 0)
  };
};

const sameHealthCheck = (actual, desired) => {
  if (!desired) {
    return true;
  }

  if (!actual) {
    return false;
  }

  if (actual.command !== desired.command) {
    return false;
  }

  if (desired.interval != null && actual.interval !== desired.interval) {
    return false;
  }

  if (desired.timeout != null && actual.timeout !== desired.timeout) {
    return false;
  }

  if (desired.startPeriod != null && actual.startPeriod !== desired.startPeriod) {
    return false;
  }

  if (desired.retries != null && actual.retries !== desired.retries) {
    return false;
  }

  return true;
};

const managedLabelsFor = ({serviceName, stackMode, stackId}) => ({
  "scriptarr.managed-by": DEFAULT_WARDEN_NETWORK_ALIAS,
  "scriptarr.service": serviceName,
  "scriptarr.stack-mode": stackMode,
  "scriptarr.stack-id": stackId
});

/**
 * Limit pruning to services explicitly assigned to this local steward.
 *
 * @param {object} topology validated host placement
 * @param {Record<string, string>} labels container ownership labels
 * @returns {boolean} whether this host may prune the container
 */
export const ownsManagedContainer = (topology, labels = {}) => !topology.enabled
  || (labels["scriptarr.host-id"] === topology.hostId && topology.owners[labels["scriptarr.service"]] === topology.hostId);

/**
 * Build a normalized runtime status object from Docker inspect data.
 *
 * @param {{
 *   descriptor: Record<string, unknown>,
 *   inspect: Record<string, any> | null,
 *   driftReasons?: string[],
 *   conflict?: string | null
 * }} options
 * @returns {Record<string, unknown>}
 */
const buildServiceStatus = ({
  descriptor,
  inspect,
  driftReasons = [],
  conflict = null
}) => {
  const state = inspect?.State || {};
  const health = state?.Health?.Status || (state?.Running ? "running" : (inspect ? "stopped" : "missing"));

  return {
    name: descriptor.name,
    containerName: descriptor.containerName,
    image: descriptor.image,
    optional: descriptor.optional === true,
    running: Boolean(state?.Running),
    status: state?.Status || "missing",
    health,
    conflict,
    managed: inspect?.Config?.Labels?.["scriptarr.managed-by"] === DEFAULT_WARDEN_NETWORK_ALIAS,
    driftReasons,
    publishedPorts: descriptor.publishedPorts,
    networkAliases: descriptor.networkAliases,
    containerImageId: normalizeString(inspect?.Image)
  };
};

/**
 * Create the mutable managed-stack runtime that lets Warden reconcile sibling
 * Scriptarr containers and report their current state through the API.
 *
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   logger: {info: Function, warn: Function, error: Function},
 *   resolvePlan?: typeof resolveServicePlan,
 *   conversionAdmission?: object,
 *   dockerOps?: object
 * }} options
 * @returns {{
 *   initialize: () => Promise<void>,
 *   refreshStatus: () => Promise<{warden: Record<string, unknown>, managedServices: Array<Record<string, unknown>>}>,
 *   getStatusSnapshot: () => {warden: Record<string, unknown>, managedServices: Array<Record<string, unknown>>}
 * }}
 */
export const createManagedStackRuntime = ({env = process.env, logger, resolvePlan = resolveServicePlan, conversionAdmission = createConversionAdmissionRuntime({env, logger}), dockerOps = {
  connectContainerToNetwork, disconnectContainerFromNetwork, dockerSocketAvailable, ensureDockerNetwork,
  inspectDockerContainer, listContainersByLabel, removeDockerContainer, runDetachedContainer,
  startDockerContainer, waitForContainerHealthy, waitForMySqlReady
}}) => {
  const {
    connectContainerToNetwork, disconnectContainerFromNetwork, dockerSocketAvailable, ensureDockerNetwork,
    inspectDockerContainer, listContainersByLabel, removeDockerContainer, runDetachedContainer,
    startDockerContainer, waitForContainerHealthy, waitForMySqlReady
  } = dockerOps;
  const stackMode = resolveStackMode({env});
  const stackId = normalizeString(env.SCRIPTARR_STACK_ID) || DEFAULT_STACK_ID;
  const topology = resolveClusterTopology({env});
  const mysql = resolveMysqlConfig({env});
  const managedNetworkName = resolveManagedNetworkName({env});
  const dataRoot = normalizeString(env.SCRIPTARR_DATA_ROOT);
  const selfContainerName = normalizeString(env.SCRIPTARR_WARDEN_CONTAINER_NAME) || DEFAULT_WARDEN_CONTAINER_NAME;
  const selfContainerRef = normalizeString(env.HOSTNAME) || selfContainerName;

  const state = {
    initialized: false,
    socketAvailable: false,
    lastReconciledAt: null,
    lastError: null,
    selfAttachedToManagedNetwork: false,
    selfContainerName,
    selfContainerRef,
    dockerSocketPath: DEFAULT_DOCKER_SOCKET_PATH,
    managedServices: []
  };

  const ownershipConflict = (inspect) => {
    const labels = inspect?.Config?.Labels || {};
    if (labels["scriptarr.managed-by"] !== DEFAULT_WARDEN_NETWORK_ALIAS) {
      return "A container with the managed service name already exists but is not Warden-managed.";
    }
    if (topology.enabled && labels["scriptarr.host-id"] !== topology.hostId) {
      return "The existing container is not explicitly owned by this Warden host.";
    }
    return null;
  };

  const refreshSelfStatus = async () => {
    if (!state.socketAvailable) {
      return {
        containerName: selfContainerName,
        containerRef: selfContainerRef,
        dockerSocketAvailable: false,
        dockerSocketPath: DEFAULT_DOCKER_SOCKET_PATH,
        runningInsideDocker: false,
        attachedNetworks: [],
        managedNetworkName,
        attachedToManagedNetwork: false,
        health: "unavailable",
        lastReconciledAt: state.lastReconciledAt,
        lastError: state.lastError
      };
    }

    const inspect = await inspectDockerContainer(selfContainerName) || await inspectDockerContainer(selfContainerRef);
    const attachedNetworks = Object.keys(inspect?.NetworkSettings?.Networks || {});
    const health = inspect?.State?.Health?.Status || (inspect?.State?.Running ? "running" : (inspect ? "stopped" : "unknown"));

    state.selfAttachedToManagedNetwork = attachedNetworks.includes(managedNetworkName);

    return {
      containerName: selfContainerName,
      containerRef: selfContainerRef,
      dockerSocketAvailable: state.socketAvailable,
      dockerSocketPath: DEFAULT_DOCKER_SOCKET_PATH,
      runningInsideDocker: Boolean(inspect),
      attachedNetworks,
      managedNetworkName,
      attachedToManagedNetwork: state.selfAttachedToManagedNetwork,
      health,
      lastReconciledAt: state.lastReconciledAt,
      lastError: state.lastError
    };
  };

  const desiredDescriptorFor = (service) => ({
    ...service,
    restartPolicy: stackMode === "test" ? "no" : "unless-stopped",
    labels: {
      ...managedLabelsFor({
        serviceName: service.name,
        stackMode,
        stackId
      }),
      ...(topology.enabled ? {"scriptarr.host-id": topology.hostId} : {})
    }
  });

  const compareDescriptor = (inspect, descriptor) => {
    const reasons = [];
    const envMap = mapFromEnvList(inspect?.Config?.Env || []);
    const desiredLabels = normalizeMapEntries(descriptor.labels);
    const actualLabels = inspect?.Config?.Labels || {};

    if (inspect?.Config?.Image !== descriptor.image) {
      reasons.push("image");
    }

    for (const [key, value] of normalizeMapEntries(descriptor.env)) {
      if (envMap[key] !== value) {
        reasons.push(`env:${key}`);
      }
    }

    for (const [key, value] of desiredLabels) {
      if (String(actualLabels[key] ?? "") !== value) {
        reasons.push(`label:${key}`);
      }
    }

    if (!sameList(actualMountsFor(inspect), desiredMountsFor(descriptor.mounts)) || !readOnlyMountsMatch(descriptor.mounts, inspect)) {
      reasons.push("mounts");
    }

    if (!publishedPortsMatch(descriptor.publishedPorts, inspect)) {
      reasons.push("ports");
    }

    if (!includesAll(actualAliasesFor(inspect, managedNetworkName), desiredAliasesFor(descriptor))) {
      reasons.push("network");
    }

    if (!containerDnsMatchesInspect(descriptor.dnsServers, inspect)) reasons.push("dns");

    if (!sameHealthCheck(actualHealthCheckFor(inspect), desiredHealthCheckFor(descriptor))) {
      reasons.push("healthCheck");
    }

    const desiredCapabilities = desiredCapabilitiesForExtraArgs(descriptor.extraArgs);
    if (desiredCapabilities.length && !includesAll(actualCapabilitiesForInspect(inspect), desiredCapabilities)) {
      reasons.push("capabilities");
    }

    const desiredDevices = desiredDevicesForExtraArgs(descriptor.extraArgs);
    if (desiredDevices.length && !includesAll(actualDevicesForInspect(inspect), desiredDevices)) {
      reasons.push("devices");
    }

    const desiredRuntime = desiredRuntimeForExtraArgs(descriptor.extraArgs);
    if (desiredRuntime && actualRuntimeForInspect(inspect) !== desiredRuntime) {
      reasons.push("runtime");
    }

    if (!gpuRequestsMatchExtraArgs(descriptor.extraArgs, inspect)) {
      reasons.push("gpus");
    }
    if (!resourceLimitsMatchExtraArgs(descriptor.extraArgs, inspect)) {
      reasons.push("resourceLimits");
    }
    if (isRavenWorkerService(descriptor.name) && (inspect.HostConfig?.Privileged
      || actualCapabilitiesForInspect(inspect).length || actualDevicesForInspect(inspect).length
      || !(inspect.HostConfig?.CapDrop || []).includes("ALL"))) reasons.push("workerIsolation");

    if (normalizeString(inspect?.HostConfig?.RestartPolicy?.Name || "no") !== resolveRestartPolicy(descriptor)) {
      reasons.push("restartPolicy");
    }

    return [...new Set(reasons)];
  };

  const ensureSelfNetworkAttachment = async () => {
    const inspect = await inspectDockerContainer(selfContainerName) || await inspectDockerContainer(selfContainerRef);
    if (!inspect) {
      logger.warn("Warden container could not be inspected for self-network attachment.", {
        container: selfContainerName,
        ref: selfContainerRef
      });
      return;
    }

    const attachedNetworks = Object.keys(inspect.NetworkSettings?.Networks || {});
    const aliases = actualAliasesFor(inspect, managedNetworkName);

    if (!attachedNetworks.includes(managedNetworkName)) {
      logger.info("Attaching Warden to the managed Docker network.", {
        container: inspect.Name?.replace(/^\//, "") || selfContainerName,
        network: managedNetworkName
      });
      await connectContainerToNetwork({
        containerName: inspect.Name?.replace(/^\//, "") || selfContainerName,
        networkName: managedNetworkName,
        aliases: [DEFAULT_WARDEN_NETWORK_ALIAS]
      });
      return;
    }

    if (!aliases.includes(DEFAULT_WARDEN_NETWORK_ALIAS)) {
      const resolvedName = inspect.Name?.replace(/^\//, "") || selfContainerName;
      logger.info("Reattaching Warden to refresh its managed network alias.", {
        container: resolvedName,
        network: managedNetworkName,
        alias: DEFAULT_WARDEN_NETWORK_ALIAS
      });
      await disconnectContainerFromNetwork({
        containerName: resolvedName,
        networkName: managedNetworkName
      });
      await connectContainerToNetwork({
        containerName: resolvedName,
        networkName: managedNetworkName,
        aliases: [DEFAULT_WARDEN_NETWORK_ALIAS]
      });
    }
  };

  const workerOperations = new Map();
  const serializeDescriptor = (descriptor, action) => {
    if (!isRavenWorkerService(descriptor.name)) return action();
    const previous = workerOperations.get(descriptor.containerName) || Promise.resolve();
    const operation = previous.catch(() => {}).then(action);
    workerOperations.set(descriptor.containerName, operation);
    void operation.finally(() => {if (workerOperations.get(descriptor.containerName) === operation) workerOperations.delete(descriptor.containerName);}).catch(() => {});
    return operation;
  };
  const reconcileDescriptor = descriptor => serializeDescriptor(descriptor, () => reconcileDescriptorUnlocked(descriptor));
  const reconcileDescriptorUnlocked = async (descriptor) => {
    const inspect = await inspectDockerContainer(descriptor.containerName);
    if (!inspect) {
      const maintenance = await conversionAdmission.recover(descriptor);
      logger.info("Creating missing managed container.", {
        service: descriptor.name,
        container: descriptor.containerName,
        image: descriptor.image
      });
      await runDetachedContainer({
        name: descriptor.containerName,
        image: descriptor.image,
        env: descriptor.env,
        networkName: managedNetworkName,
        networkAliases: descriptor.networkAliases,
        dnsServers: descriptor.dnsServers,
        mounts: descriptor.mounts,
        publishedPorts: descriptor.publishedPorts,
        extraArgs: descriptor.extraArgs,
        healthCheck: descriptor.healthCheck,
        labels: descriptor.labels,
        restartPolicy: descriptor.restartPolicy,
        logger
      });
      await waitForContainerHealthy(descriptor.containerName);
      await conversionAdmission.finish(descriptor, maintenance);
      logger.info("Managed container created.", {
        service: descriptor.name,
        container: descriptor.containerName
      });
      return buildServiceStatus({
        descriptor,
        inspect: await inspectDockerContainer(descriptor.containerName)
      });
    }

    const conflict = ownershipConflict(inspect);
    if (conflict) {
      logger.warn("Managed service name is already occupied by an unmanaged container.", {
        service: descriptor.name,
        container: descriptor.containerName
      });
      return buildServiceStatus({
        descriptor,
        inspect,
        conflict
      });
    }

    const driftReasons = compareDescriptor(inspect, descriptor);
    if (driftReasons.length > 0) {
      const maintenance = await conversionAdmission.begin(descriptor, {containerId: inspect.Id});
      logger.warn("Recreating managed container because configuration drift was detected.", {
        service: descriptor.name,
        container: descriptor.containerName,
        driftReasons: driftReasons.join(",")
      });
      await removeDockerContainer(inspect.Id || descriptor.containerName, {ignoreMissing: false});
      await runDetachedContainer({
        name: descriptor.containerName,
        image: descriptor.image,
        env: descriptor.env,
        networkName: managedNetworkName,
        networkAliases: descriptor.networkAliases,
        dnsServers: descriptor.dnsServers,
        mounts: descriptor.mounts,
        publishedPorts: descriptor.publishedPorts,
        extraArgs: descriptor.extraArgs,
        healthCheck: descriptor.healthCheck,
        labels: descriptor.labels,
        restartPolicy: descriptor.restartPolicy,
        logger
      });
      await waitForContainerHealthy(descriptor.containerName);
      await conversionAdmission.finish(descriptor, maintenance);
      logger.info("Managed container recreated.", {
        service: descriptor.name,
        container: descriptor.containerName
      });
      return buildServiceStatus({
        descriptor,
        inspect: await inspectDockerContainer(descriptor.containerName)
      });
    }

    if (!inspect?.State?.Running) {
      logger.info("Starting stopped managed container.", {
        service: descriptor.name,
        container: descriptor.containerName
      });
      await startDockerContainer(descriptor.containerName);
      await waitForContainerHealthy(descriptor.containerName);
    }

    if (inspect?.State?.Running && driftReasons.length === 0) {
      logger.debug("Managed container already matches the desired state.", {
        service: descriptor.name,
        container: descriptor.containerName
      });
    }

    const recovered = await conversionAdmission.recover(descriptor);
    const oldContainer = recovered && (recovered.previousContainerId
      ? recovered.previousContainerId === inspect.Id
      : recovered.currentInstanceId === recovered.previousInstanceId && Date.parse(inspect.Created) <= Date.parse(recovered.at));
    if (oldContainer) return recreateDescriptorUnlocked(descriptor, recovered);
    await conversionAdmission.finish(descriptor, recovered);
    return buildServiceStatus({descriptor, inspect: await inspectDockerContainer(descriptor.containerName)});
  };

  const removeStaleManagedContainers = async (plannedNames) => {
    const managed = await listContainersByLabel("scriptarr.managed-by", DEFAULT_WARDEN_NETWORK_ALIAS);
    for (const container of managed) {
      if (!ownsManagedContainer(topology, container.labels)) {
        continue;
      }
      if (container.labels["scriptarr.stack-id"] !== stackId) {
        continue;
      }
      if (!plannedNames.has(container.name)) {
        logger.info("Removing stale managed container.", {
          container: container.name,
          image: container.image
        });
        await removeDockerContainer(container.name, {ignoreMissing: true});
      }
    }
  };

  const recreateDescriptor = descriptor => serializeDescriptor(descriptor, () => recreateDescriptorUnlocked(descriptor));
  const recreateDescriptorUnlocked = async (descriptor, recovered = null) => {
    const inspect = await inspectDockerContainer(descriptor.containerName);
    if (inspect) {
      const conflict = ownershipConflict(inspect);
      if (conflict) {
        throw new Error(conflict);
      }
    }
    logger.info("Recreating managed container to apply an updated image.", {
      service: descriptor.name,
      container: descriptor.containerName,
      image: descriptor.image
    });
    const maintenance = recovered || (inspect ? await conversionAdmission.begin(descriptor, {containerId: inspect.Id}) : await conversionAdmission.recover(descriptor));
    await removeDockerContainer(inspect?.Id || descriptor.containerName, {ignoreMissing: true});
    await runDetachedContainer({
      name: descriptor.containerName,
      image: descriptor.image,
      env: descriptor.env,
      networkName: managedNetworkName,
      networkAliases: descriptor.networkAliases,
      dnsServers: descriptor.dnsServers,
      mounts: descriptor.mounts,
      publishedPorts: descriptor.publishedPorts,
      extraArgs: descriptor.extraArgs,
      healthCheck: descriptor.healthCheck,
      labels: descriptor.labels,
      restartPolicy: descriptor.restartPolicy,
      logger
    });
    await waitForContainerHealthy(descriptor.containerName);
    await conversionAdmission.finish(descriptor, maintenance);
    return buildServiceStatus({
      descriptor,
      inspect: await inspectDockerContainer(descriptor.containerName)
    });
  };

  const reconcileSelectedServices = async (serviceNames = [], {forceRecreate = false} = {}) => {
    const plan = resolvePlan({env});
    const requested = new Set((serviceNames || []).map((entry) => normalizeString(entry)).filter(Boolean));
    const descriptors = plan.services
      .filter((service) => requested.has(service.name))
      .map(desiredDescriptorFor);
    const statuses = [];

    for (const descriptor of descriptors) {
      const status = forceRecreate ? await recreateDescriptor(descriptor) : await reconcileDescriptor(descriptor);
      statuses.push(status);
      if (descriptor.name === "scriptarr-mysql" && plan.mysql.mode === "selfhost") {
        await waitForMySqlReady({
          containerName: descriptor.containerName,
          password: mysql.password
        });
      }
    }

    await refreshStatus();
    return statuses;
  };

  const refreshStatus = async () => {
    state.socketAvailable = await dockerSocketAvailable();
    if (!state.socketAvailable) {
      state.managedServices = [];
      return {
        warden: await refreshSelfStatus(),
        managedServices: []
      };
    }

    const plan = resolvePlan({env});
    const descriptors = plan.services.map(desiredDescriptorFor);
    const managedServices = await Promise.all(descriptors.map(async (descriptor) => {
      const inspect = await inspectDockerContainer(descriptor.containerName);
      return buildServiceStatus({
        descriptor,
        inspect,
        driftReasons: inspect ? compareDescriptor(inspect, descriptor) : []
      });
    }));

    state.managedServices = managedServices;

    return {
      warden: await refreshSelfStatus(),
      managedServices
    };
  };

  const initialize = async () => {
    if (dataRoot) {
      await ensureScriptarrStorageFolders(dataRoot, {mediaRoot: env.SCRIPTARR_MEDIA_ROOT});
    }

    state.socketAvailable = await dockerSocketAvailable();
    if (!state.socketAvailable) {
      state.lastError = "Docker socket is unavailable.";
      logger.warn("Docker socket is unavailable. Warden cannot reconcile the managed stack.");
      await refreshStatus();
      return;
    }

    const plan = resolvePlan({env});
    const descriptors = plan.services.map(desiredDescriptorFor);

    try {
      logger.info("Reconciling managed Scriptarr stack.", {
        stackMode,
        network: managedNetworkName,
        serviceCount: descriptors.length
      });
      const networkResult = await ensureDockerNetwork(managedNetworkName);
      logger.info("Managed Docker network is ready.", {
        network: managedNetworkName,
        created: networkResult.created
      });
      await ensureSelfNetworkAttachment();

      const statuses = [];
      for (const descriptor of descriptors) {
        try {
          statuses.push(await reconcileDescriptor(descriptor));
        } catch (error) {
          if (!descriptor.optional) throw error;
          logger.warn("Optional ingest worker is unavailable; reader services remain independent.", {service: descriptor.name});
          statuses.push(buildServiceStatus({descriptor, inspect: await inspectDockerContainer(descriptor.containerName)}));
        }
        if (descriptor.name === "scriptarr-mysql" && plan.mysql.mode === "selfhost") {
          await waitForMySqlReady({
            containerName: descriptor.containerName,
            password: mysql.password
          });
          logger.info("Managed MySQL is ready.", {
            container: descriptor.containerName
          });
        }
      }

      await removeStaleManagedContainers(new Set(descriptors.map((descriptor) => descriptor.containerName)));

      state.managedServices = statuses;
      state.lastReconciledAt = new Date().toISOString();
      state.lastError = statuses.find((entry) => entry.conflict && !entry.optional)?.conflict || null;
      state.initialized = true;
      logger.info("Managed Scriptarr stack reconciliation completed.", {
        managedServices: statuses.length,
        lastError: state.lastError || ""
      });
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error);
      logger.error("Failed to reconcile the managed Scriptarr stack.", {
        error: state.lastError
      });
    }

    await refreshStatus();
  };

  return {
    initialize,
    refreshStatus,
    reconcileSelectedServices,
    getStatusSnapshot: () => ({
      warden: {
        containerName: state.selfContainerName,
        containerRef: state.selfContainerRef,
        dockerSocketAvailable: state.socketAvailable,
        dockerSocketPath: DEFAULT_DOCKER_SOCKET_PATH,
        managedNetworkName,
        attachedToManagedNetwork: state.selfAttachedToManagedNetwork,
        lastReconciledAt: state.lastReconciledAt,
        lastError: state.lastError
      },
      managedServices: state.managedServices
    })
  };
};

