/** @file Optional private retrieval support. Never place provider, database or chat credentials on a desktop. */
import path from "node:path";
const required = (key,value) => {
  if (!/^[!-~]{32,256}$/.test(value || "")) throw new Error("Invalid AI credential for " + key);
  return value;
};
const db = "scriptarr-qdrant", primary = "scriptarr-ai-primary", desktop = "scriptarr-ai-desktop";

/**
 * Create model and vector storage placements, disabled without explicit topology entries.
 * @param {{env:object,topology:object,containerNameFor:Function,localOnly?:boolean}} options Private Warden configuration.
 * @returns {object} Services and broker-only settings.
 */
export function aiWorkerPlan({env, topology, containerNameFor, localOnly=false}) {
  const {owners={},hostId} = topology;
  const services = [], sage = {};
  const amd = "scriptarr-ai-public";
  if (!owners[primary] && !owners[db] && !owners[desktop] && !owners[amd]) return {services,sage};
  if (owners[amd] && [owners[desktop],owners[primary],topology.primaryHostId].includes(owners[amd])) throw new Error("Public GPU requires a distinct worker.");
  if (!owners[primary] || owners[db] !== owners[primary] || owners[primary] !== owners["scriptarr-oracle"]
      || owners[desktop] === owners[primary] || !topology.enabled) throw new Error("Invalid AI worker placement.");
  const here = name => owners[name] && (!localOnly || owners[name] === hostId);
  const descriptor = name => ({name,containerName:containerNameFor(name),optional:true,hostId:owners[name],
    publishedPorts:[],networkAliases:[name],containerPort:name===db ? 6333 : 8891});
  const secrets = new Set();
  const token = (name,value) => {
    if (secrets.has(value)) throw new Error("Each AI credential must be unique.");
    secrets.add(required(name,value));
    return value;
  };
  const vectorKey = here(db) && token(db,env.SCRIPTARR_VECTOR_KEY);
  if (here(db)) services.push({...descriptor(db),
    image:"qdrant/qdrant@sha256:f1c7272cdac52b38c1a0e89313922d940ba50afd90d593a1605dbbc214e66ffb",
    env:{QDRANT__SERVICE__API_KEY:vectorKey,QDRANT__TELEMETRY_DISABLED:"true",QDRANT__SERVICE__ENABLE_CORS:"false"},
    mounts:[{hostPath:"scriptarr-qdrant-v1",type:"volume",containerPath:"/qdrant/storage"}],
    extraArgs:["--cpus","1","--memory","2g","--memory-swap","2g"]});
  for (const name of [primary,desktop,amd].filter(here)) {
    const pc = name === desktop, role = pc ? "desktop":name===amd?"public":"primary";
    const key = "SCRIPTARR_AI_"+role.toUpperCase()+"_TOKEN";
    const credential = token(name,env[key]);
    const modelDir = env["SCRIPTARR_AI_"+role.toUpperCase()+"_MODELS"];
    const ca = env["SCRIPTARR_AI_"+role.toUpperCase()+"_CA"];
    const image = name===amd ? env.SCRIPTARR_AI_VULKAN_IMAGE : env.SCRIPTARR_AI_WORKER_IMAGE;
    if (!/^[a-z0-9./:_-]+@sha256:[a-f0-9]{64}$/.test(image || "")
      || [modelDir,ca].some(p=>!p || !(path.posix.isAbsolute(p)||path.win32.isAbsolute(p)) || /[\r\n,]/.test(p)))
      throw new Error("AI worker requires an immutable image and dedicated model/CA mounts.");
    const owner = topology.hosts.find(h=>h.id === topology.primaryHostId);
    const port = Number(env.SCRIPTARR_SAGE_WORKER_TLS_PORT || 3444);
    sage[key] = credential;
    if (pc) sage.SCRIPTARR_AI_DESKTOP_HOST = owners[name];
    services.push({...descriptor(name),image,
      env:{AI_BROKER:"https://"+owner.address+":"+port,AI_WORKER_ROLE:role,AI_TOKEN:credential,...(name===primary?{VECTOR_KEY:vectorKey}:{})},
      mounts:[{hostPath:modelDir,containerPath:"/models",readOnly:true},{hostPath:ca,containerPath:"/worker/ca.crt",readOnly:true}],
      extraArgs:["--cpus","2","--memory","3g","--memory-swap","3g","--cap-drop","ALL",
        ...(pc?["--gpus","all"]:name===amd?["--device","/dev/dri/renderD128:/dev/dri/renderD128"]:[])],
      healthCheck:{command:"python3 -c \"import os,time; assert time.time()-os.path.getmtime('/tmp/poll')<60\"",
        interval:"30s",timeout:"5s",startPeriod:"90s",retries:3}});
  }
  return {services,sage};
}
