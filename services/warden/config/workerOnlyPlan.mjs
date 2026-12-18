/** @file Least-privilege steward plan for a host assigned only conversion workers. */
import {isRavenWorkerService} from "./workerIdentity.mjs";
import {resolveRavenWorkerPlans} from "./ravenWorkerPlan.mjs";
import {aiWorkerPlan} from "./aiWorkerPlan.mjs";

/**
 * Build a local plan without coordinator, database or provider secrets.
 * @param {{env: object, topology: object, storageLayout: object, stackMode: string, managedNetworkName: string, publicBaseUrl: string, callbackUrl: string, containerNameFor: Function}} options Shared plan context.
 * @returns {object|null} Local worker-only plan.
 */
export const resolveWorkerOnlyPlan = ({env, topology, storageLayout, stackMode, managedNetworkName, publicBaseUrl, callbackUrl, containerNameFor}) => {
  if (!topology.enabled || topology.isPrimary) return null;
  const host = topology.hosts.find(row => row.id === topology.hostId);
  if (!host.services.every(name=>isRavenWorkerService(name)||["scriptarr-ai-desktop","scriptarr-ai-public"].includes(name))) return null;
  const token = String(env.SCRIPTARR_WARDEN_SERVICE_TOKEN || "").trim();
  if (!token || /-dev-token$/i.test(token)) throw new Error("Worker-only Warden requires an explicit control credential.");
  const serviceTokens = {"scriptarr-warden": token};
  const workers = resolveRavenWorkerPlans({env, topology, storageLayout, serviceTokens, localOnly: true, containerNameFor});
  const ai = aiWorkerPlan({env,topology,containerNameFor,localOnly:true});
  if (ai.services.some(item=>item.env.AI_TOKEN===token || workers.some(w=>w.env.SCRIPTARR_SERVICE_TOKEN===item.env.AI_TOKEN)))
    throw new Error("Desktop AI credential must be distinct.");
  workers.push(...ai.services);
  for (const worker of workers) worker.hostId = topology.hostId;
  return {installMode: "worker-only", stackMode, managedNetworkName, publicBaseUrl, callbackUrl, superuserId: "", discordTokenConfigured: false,
    noonaPersonaName: "Noona", imageNamespace: env.SCRIPTARR_IMAGE_NAMESPACE, imageTag: env.SCRIPTARR_IMAGE_TAG,
    mysql: {mode: "external", host: "", port: 3306, database: "", user: "", passwordConfigured: false, managedServiceName: null},
    serviceTokens, topology, allServices: workers, services: workers, storageLayout};
};
