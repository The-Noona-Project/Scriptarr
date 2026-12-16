/** @file Atomic owned download/job/task checkpoints with durable replay and ordering fences. */
import {createHash} from "node:crypto";
import {withDownloadTitleThroughput} from "./downloadTitleThroughput.mjs";
const stable = value => value && typeof value === "object" ? Array.isArray(value) ? value.map(stable)
  : Object.fromEntries(Object.keys(value).sort().map(key=>[key,stable(value[key])])) : value;
const fingerprint = value => createHash("sha256").update(JSON.stringify(stable(value)) ?? "undefined").digest("hex");
const conflict = () => Object.assign(new Error("Owned checkpoint conflicts with durable execution state."), {status:409,code:"CHECKPOINT_CONFLICT"});

/** Compose three authoritative writes on one transaction and acknowledge only after commit.
 * @param {object} store Uncached store.
 * @param {{pool?:object,state?:object}} adapter Storage transaction context.
 * @returns {object} Extended store.
 */
export const withOwnedDownloadCheckpoint = (store,{pool,state}) => {
  let chain = Promise.resolve();
  const atomic = work => {
    if (pool) return pool.transaction(work);
    const next = chain.then(async()=>{
      const copies = Object.fromEntries(["jobs","jobTasks","ravenDownloadTasks","settings"].filter(key=>state[key] instanceof Map).map(key=>[key,new Map(state[key])]));
      try {return await work();} catch(error) {for(const [key,copy] of Object.entries(copies))state[key]=copy;throw error;}
    });
    chain = next.catch(()=>{}); return next;
  };
  const retryAtomic = async work => {
    for(let attempt=0;attempt<3;attempt++) {
      try{return await atomic(work);}
      catch(error){
        if(error?.errno!==1213 && error?.code!=="ER_LOCK_DEADLOCK")throw error;
        // InnoDB confirms the entire deadlocked transaction was rolled back. Unknown commits never enter this retry.
        if(attempt===2)throw Object.assign(new Error("Owned checkpoint is temporarily busy. Retry the same checkpoint."),{status:503,code:"CHECKPOINT_BUSY"});
        await new Promise(resolve=>setTimeout(resolve,10*(attempt+1)));
      }
    }
  };
  return {...withDownloadTitleThroughput(store, {pool, state}), async checkpointOwnedDownload(body = {}) {
    const {task,job,jobTask,sequence} = body;
    const details = task?.details || {};
    const pipeline = details.pipeline?.version === 1 && details.pipeline.taskId === task?.taskId;
    if (!task?.taskId || (!details.bulkRunId && !pipeline) || !job?.jobId || job.jobId !== (task.jobId || task.taskId) || jobTask?.jobId !== job.jobId || !jobTask?.taskId
      || !Number.isSafeInteger(sequence) || sequence < 1 || details.checkpointSequence !== sequence) throw conflict();
    const key = `raven.checkpoint.${task.taskId}`, hash = fingerprint(body);
    return retryAtomic(async()=>{
      if(pool) {
        await pool.query("INSERT IGNORE INTO settings(setting_key,setting_value,updated_at) VALUES (?,'null',NOW())",[key]);
        await pool.query("SELECT setting_value FROM settings WHERE setting_key=? FOR UPDATE",[key]);
        // Fence the parent before taking a potentially shared missing-task gap lock.
        if (details.bulkRunId) await pool.query("SELECT job_id FROM vault_jobs WHERE job_id=? FOR UPDATE",[details.bulkRunId]);
        await pool.query("SELECT task_id FROM raven_download_tasks WHERE task_id=? FOR UPDATE",[task.taskId]);
      }
      const previous = (await store.listRavenDownloadTasks({taskId:task.taskId})).find(row=>row.taskId===task.taskId);
      const before = previous?.details || {}, parent = details.bulkRunId ? await store.getJob(details.bulkRunId) : null;
      if(parent?.status === "cancelled" && !["cancelled","failed"].includes(task.status))throw conflict();
      if(previous) {
        if (before.completedAt && before.completedAt !== details.completedAt) throw conflict();
        for(const name of ["bulkRunId","bulkBatchId","bulkPlanId"])if(before[name] && before[name] !== details[name])throw conflict();
        for(const name of ["titleUrl","providerId","requestedBy","requestType"])if(previous[name] && previous[name] !== task[name])throw conflict();
        if(before.selectedMetadata && fingerprint(before.selectedMetadata) !== fingerprint(details.selectedMetadata || {}))throw conflict();
        if(before.selectedDownload) {
          // Discovery may bind expected chapters once, before download begins. The saved selection itself is immutable.
          const {expectedChapters:oldExpected,...oldSelection}=before.selectedDownload;
          const {expectedChapters:nextExpected,...nextSelection}=details.selectedDownload || {};
          if(fingerprint(oldSelection)!==fingerprint(nextSelection)
            || Array.isArray(oldExpected)&&oldExpected.length>0&&fingerprint(oldExpected)!==fingerprint(nextExpected))throw conflict();
        }
        const oldAttempt = before.bulkRetryAttempt, nextAttempt = details.bulkRetryAttempt;
        const oldOrdinal = Number(oldAttempt?.cumulativeAttempt || 1), nextOrdinal = Number(nextAttempt?.cumulativeAttempt || 1);
        if(nextOrdinal < oldOrdinal || nextOrdinal > oldOrdinal+1)throw conflict();
        if(nextOrdinal === oldOrdinal && fingerprint(oldAttempt || {}) !== fingerprint(nextAttempt || {}))throw conflict();
        if(nextOrdinal > oldOrdinal && (task.status !== "queued" || !nextAttempt?.attemptId || !["failed","cancelled"].includes(previous.status)))throw conflict();
        if(nextOrdinal === oldOrdinal && ["failed","cancelled","completed"].includes(previous.status) && task.status !== previous.status)throw conflict();
      }
      const receipt = (await store.getSetting(key))?.value;
      if(receipt?.sequence === sequence && receipt.hash === hash)return receipt;
      if(receipt && sequence <= receipt.sequence)throw conflict();
      await store.upsertJob(job);
      await store.upsertJobTask(job.jobId,jobTask);
      await store.upsertRavenDownloadTask(task);
      const saved = {taskId:task.taskId,sequence,hash,committed:true};
      await store.setSetting(key,saved);
      return saved;
    });
  }};
};
