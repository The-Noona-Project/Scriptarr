/** @file Bounded, content-free observation counters and benchmark gate for Appa. */
import {createHash} from "node:crypto";
import {MODERATION_POLICY_VERSION} from "./moderationAssessment.mjs";
const observationId = "appa_moderation_observation_context_v2", benchmarkId = "appa_moderation_benchmark_context_v2";

/** Observe successful human-message assessments and gate opt-in limited automation.
 * @param {{vault:object,clock?:Function}} options Durable broker and clock.
 * @returns {object} Observation, feedback and read-only status methods.
 */
export const createModerationRollout = ({vault, clock = Date.now}) => {
  let tail = Promise.resolve();
  const serial = fn => {const p = tail.catch(() => {}).then(fn); tail = p; return p;};
  const save = result => vault.upsertJob(observationId, {kind: "discord-moderation-observation", ownerService: "scriptarr-sage", status: "running", result});
  const status = async () => {
    const observation = (await vault.getJob(observationId))?.result || {}, benchmark = (await vault.getJob(benchmarkId))?.result || {};
    const benchmarkPassed = benchmark.passed === true && benchmark.policyVersion === MODERATION_POLICY_VERSION && benchmark.model === observation.model
      && (benchmark.knowledgeRevision || "") === (observation.knowledgeRevision || "")
      && benchmark.benignCount === 100 && benchmark.falseBenign === 0 && benchmark.clearCount === 50 && benchmark.clearDetected >= 48
      && benchmark.contextualCount === 50 && benchmark.falseContextual === 0 && benchmark.degradedCount === 0 && /^[a-f0-9]{64}$/.test(benchmark.datasetSha256 || "");
    return {policyVersion: MODERATION_POLICY_VERSION, model: observation.model || "", startedAt: observation.startedAt || null,
      assessedMessages: Number(observation.assessedMessages) || 0, falsePositives: Number(observation.falsePositives) || 0, benchmarkPassed,
      eligible: Boolean(benchmarkPassed && observation.policyVersion === MODERATION_POLICY_VERSION && observation.assessedMessages >= 100
        && observation.falsePositives === 0 && clock() - Date.parse(observation.startedAt) >= 86400000)};
  };
  return {status,
    observe: (identity, assessment) => serial(async () => {
      if (assessment?.policyVersion !== MODERATION_POLICY_VERSION || !assessment.model) return;
      const old = (await vault.getJob(observationId))?.result || {}, now = new Date(clock()).toISOString();
      const revision = assessment.knowledgeRevision || "";
      const same = old.model === assessment.model && old.policyVersion === MODERATION_POLICY_VERSION && (old.knowledgeRevision || "") === revision;
      if (!same && old.model) {
        const digest = createHash("sha256").update(JSON.stringify([old.model,old.policyVersion,old.knowledgeRevision,old.startedAt])).digest("hex");
        const benchmark = (await vault.getJob(benchmarkId))?.result;
        await vault.upsertJob("appa_history_"+digest,{kind:"discord-moderation-history",ownerService:"scriptarr-sage",
          status:"completed",result:{observation:old,benchmark:benchmark?.model===old.model ? benchmark : null}});
      }
      const row = same ? old : {model: assessment.model, knowledgeRevision:revision, policyVersion: MODERATION_POLICY_VERSION,
        startedAt: now, assessedMessages: 0, falsePositives: 0, seen: []};
      const key = createHash("sha256").update(identity).digest("hex").slice(0, 32);
      if ((row.seen || []).includes(key)) return;
      await save({...row, assessedMessages: row.assessedMessages + 1, lastAssessmentAt: now, seen: [...(row.seen || []), key].slice(-1000)});
    }),
    falsePositive: id => serial(async () => {
      const row = (await vault.getJob(observationId))?.result;
      if (!row || (row.feedback || []).includes(id)) return;
      await save({...row, falsePositives: (row.falsePositives || 0) + 1, feedback: [...(row.feedback || []), id].slice(-1000)});
    })};
};
