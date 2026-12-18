/** @file Sage-owned moderation policy, durable cases, and idempotent action receipts. */
import {communityState} from "./community.mjs";
import {createHash} from "node:crypto";
import {failedModerationCheck, moderationRevision, moderationPolicyVersion, moderationCaseView, moderationOutcome} from "./moderationCaseState.mjs";
import {isDiscordModerator} from "@scriptarr/access";
import {MODERATION_POLICY_VERSION, moderationContext, groundedModerationDecision, automaticModerationCandidate} from "./moderationAssessment.mjs";
import {createModerationRollout} from "./moderationRollout.mjs";
import {knowledgeFor} from "./aiKnowledge.mjs";
const instances = new WeakMap();
const text = v => typeof v === "string" ? v.trim() : "";
const hash = v => createHash("sha256").update(v).digest("hex");
const fail = (status, message) => Object.assign(new Error(message), {status});
const excerpt = v => text(v).replace(/\b(?:https?:\/\/\S+|[\w-]{20,}\.[\w-]{6,}\.[\w-]{20,})/g, "[redacted]")
  .replace(/\b(token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, 240);

/** Create a single-runtime serialized moderation owner backed by durable jobs.
 * @param {{vault: object, serviceJson: Function, config: object, readSettings: Function, clock?: Function, fetchMember?: Function}} options Broker clients, policy loader, clock and member resolver.
 * @returns {object} Assessment, cases, decisions and delivery operations.
 */
export const createDiscordModeration = ({vault, serviceJson, config, readSettings, clock = Date.now, fetchMember}) => {
  if (instances.has(vault)) return instances.get(vault);
  const locks = new Map(), cache = new Map(), recent = new Map(); let inFlight = 0;
  const rollout = createModerationRollout({vault, clock});
  const knowledge = knowledgeFor(config || {},vault);
  const canAutomate = async (job, settings) => !config?.aiWorkers?.primary && settings.appa?.moderation?.approvalPolicy === "limited-auto" && !(await communityState(vault)).enabled
    && automaticModerationCandidate(job.result.decision) && await rollout.status().then(s => s.eligible && s.model === job.result.assessmentModel).catch(() => false);
  const serial = (key, fn) => {const p = (locks.get(key) || Promise.resolve()).catch(() => {}).then(fn); locks.set(key, p);
    void p.finally(() => {if (locks.get(key) === p) locks.delete(key);}).catch(() => {}); return p;};
  const now = () => new Date(clock()).toISOString();
  const save = (job, result) => vault.upsertJob(job.jobId, {...job, result, updatedAt: now()});
  const get = async id => {if (!/^appa_case_[a-f0-9]{40}$/.test(text(id))) throw fail(400, "Invalid case.");
    const row = await vault.getJob(id); if (!row || row.kind !== "discord-moderation") throw fail(404, "Case unavailable."); return row;};
  const staff = async actor => {const settings = await readSettings(); if (!isDiscordModerator(actor, settings)) throw fail(403, "Appa is restricted to configured moderation staff."); return settings;};
  const rows = async () => {const result = await vault.listJobs({kind: "discord-moderation", requestedBy: "scriptarr-portal"}); return Array.isArray(result) ? result : result?.items || result?.jobs || [];};
  const penalty = async (actor,action) => {
    const s=await communityState(vault);
    if(!s.enabled || ["dismiss","false-positive"].includes(action))return;
    const member=s.members[actor.discordUserId];
    if(action==="undo-strike" || !(member?.mod||member?.admin))throw fail(403,"Moderator approval required. Use /strike for strike decisions.");
  };
  const caseView=async(job,items)=>{
    const s=await communityState(vault);
    if(!s.enabled)return moderationCaseView(job,strikesFor(items,job));
    const count=s.strikes.filter(x=>x.target===job.payload.discordUserId&&x.confirmed&&!x.revoked&&x.expires>clock()).length;
    const result=moderationCaseView(job,count);
    result.view.separateStrikes=true;
    result.view.controls=result.view.controls.filter(a=>a!=="undo-strike");
    return result;
  };
  const view = async job => caseView(job, await rows());
  const memberFor = async job => {
    const member = fetchMember ? await fetchMember(job.payload.discordUserId) : (await serviceJson(config.portalBaseUrl,
      `/api/runtime/discord/actor/${encodeURIComponent(job.payload.discordUserId)}`, {timeoutMs: 5000})).payload;
    if (member?.discordUserId !== job.payload.discordUserId || member.guildId !== job.payload.guildId || !Array.isArray(member.roleIds)) throw fail(409, "Current member roles could not be verified. No penalty applied.");
    return member;
  };
  const health = async (settings, decision = null) => {
    const id = `appa_case_${hash("health:" + settings.guildId).slice(0, 40)}`;
    return serial(id, async () => {
      const old = await vault.getJob(id);
      if (!decision) {
        if (old && !old.result.dismissed) await save(old, {...old.result, dismissed: true, recoveredAt: now(), decision: {verdict: "allow", category: "healthy", reason: "Local checks recovered. No member penalties were created by this alert."}});
        return;
      }
      if (old && !old.result.dismissed && old.result.decision.category === decision.category && clock() - Date.parse(old.updatedAt) < 300000) return id;
      await vault.upsertJob(id, {jobId: id, kind: "discord-moderation", ownerService: "scriptarr-sage", requestedBy: "scriptarr-portal", status: "running", label: "Appa check health", createdAt: old?.createdAt || now(), updatedAt: now(),
        payload: {caseType: "health", guildId: settings.guildId, direction: "health", expiresAt: new Date(clock() + 30 * 86400000).toISOString()},
        result: {decision, confirmed: false, dismissed: false, mode: "health", actions: old?.result.actions || {}, renderedRevision: old?.result.renderedRevision, reportChannelId: settings.appa.moderation.reportChannelId}});
      return id;
    });
  };
  const assess = async p => {
    const settings = await readSettings(), m = settings.appa?.moderation;
    if (!m?.enabled || p.guildId !== settings.guildId || !(m.channelIds || []).includes(p.parentChannelId || p.channelId)) return {ok: true, decision: {verdict: "allow"}, disabled: true};
    let repeatedFlood = false, context = moderationContext(p.context);
    if (p.direction !== "output") {
      for (const [key, row] of recent) if (clock() - row.at > 60000) recent.delete(key);
      const key = [p.guildId, p.channelId, p.user?.discordUserId].join(":"), previous = recent.get(key)?.messages || [];
      const message = text(p.message).slice(0, 4000), fingerprint = hash(message.toLowerCase());
      // Legacy callers may omit channel context; never replace real conversation evidence with one user's fragments.
      if (!context.length) context = previous.filter(row => /^\d+$/.test(row.id) && /^\d+$/.test(p.messageId) && BigInt(row.id) < BigInt(p.messageId)).slice(-4).map(row => ({speaker: "current-author", content: row.excerpt}));
      if (!previous.some(row => row.id === p.messageId)) {
        const messages = [...previous.filter(row => clock() - row.at < 10000), {id: p.messageId, at: clock(), fingerprint, excerpt: excerpt(message)}].slice(-20);
        repeatedFlood = message.length >= 8 && messages.filter(row => row.fingerprint === fingerprint).length >= 6;
        recent.set(key, {at: clock(), messages});
        while (recent.size > 500) recent.delete(recent.keys().next().value);
      }
    }
    const knowledgeRevision = knowledge.version();
    const cacheKey = hash(JSON.stringify([MODERATION_POLICY_VERSION, knowledgeRevision, p.guildId, p.channelId, p.messageId, p.direction, p.message, context, (p.images || []).map(i => hash(i.data || "")), p.unsupportedMedia]));
    for (const [key, row] of cache) if (clock() - row.at > 30000) cache.delete(key);
    // Edits must recheck durable ownership: an older content version may be cached.
    const cached = cache.get(cacheKey)?.result;
    const cachedJob = cached?.caseId ? await vault.getJob(cached.caseId) : null;
    if (cached && (!cached.caseId || cachedJob && !cachedJob.result?.supersededBy && !cachedJob.result?.sourceChanged)) return cached;
    if (inFlight >= 12) {
      const decision = {verdict: "review", category: "busy", confidence: 0, reason: "Local checks are busy."};
      return {ok: true, decision, healthCaseId: await health(settings, decision), degraded: true};
    }
    let result; inFlight++;
    const examples = knowledgeRevision ? await knowledge.guidance("examples",text(p.message)) : [];
    try {result = repeatedFlood ? {payload: {decision: {verdict: "block", category: "repeated-flood", confidence: 1, reason: "Six identical messages within ten seconds.", evidence: text(p.message).slice(0, 240), policyVersion: MODERATION_POLICY_VERSION}}} : await serviceJson(config.oracleBaseUrl, "/api/moderate", {method: "POST", body: {message: text(p.message).slice(0, 4000),
      direction: p.direction === "output" ? "output" : "input", images: (p.images || []).slice(0, 4), context, examples, unsupportedMedia: p.unsupportedMedia === true}, timeoutMs: 14500}).catch(() => null);} finally {inFlight--;}
    const d = result?.ok === false ? null : result?.payload?.decision;
    const decision = d && ["allow", "review", "block"].includes(d.verdict) ? {verdict: d.verdict, category: text(d.category).slice(0, 60),
      confidence: Number.isFinite(Number(d.confidence)) ? Math.max(0, Math.min(1, Number(d.confidence))) : 0, reason: excerpt(d.reason),
      evidence: excerpt(d.evidence), policyVersion: d.policyVersion, grounded: groundedModerationDecision(d, text(p.message).slice(0, 4000))} : {verdict: "review", category: "unavailable", confidence: 0, reason: "Local checks unavailable."};
    if (decision.verdict === "review" && ["ambiguous", "uncertain", "insufficient-context", "safe"].includes(decision.category)) Object.assign(decision, {verdict: "allow", category: "safe", reason: "No concrete rule violation established."});
    if (!failedModerationCheck(decision) && decision.verdict !== "allow" && !decision.grounded && !["explicit-image", "image-review", "unsupported-media"].includes(decision.category)) Object.assign(decision, {verdict: "review", category: "malformed", confidence: 0, reason: "Assessment did not establish current-message evidence."});
    if (decision.verdict === "block" && decision.confidence < 0.98) decision.verdict = "review";
    if (failedModerationCheck(decision) || result?.payload?.degraded === true) {
      decision.verdict = "review";
      const outcome = {ok: true, decision, degraded: true, healthCaseId: await health(settings, decision)};
      cache.set(cacheKey, {at: clock(), result: outcome}); while (cache.size > 500) cache.delete(cache.keys().next().value); return outcome;
    }
    if (!repeatedFlood) await health(settings);
    if (p.direction !== "output") await rollout.observe(cacheKey, {...result?.payload?.assessment, knowledgeRevision}).catch(() => {});
    const assessmentModel = result?.payload?.assessment?.model || (repeatedFlood ? (await rollout.status().catch(() => ({}))).model : "");
    if (!/^\d{5,25}$/.test(text(p.messageId)) || !/^\d{5,25}$/.test(text(p.user?.discordUserId))) return {ok: true, decision};
    const id = `appa_case_${hash([p.guildId, p.messageId, p.direction || "input"].join(":")).slice(0, 40)}`;
    const job = await serial(id, async () => {
      const root = await vault.getJob(id), old = (root?.result?.latestCaseId ? await vault.getJob(root.result.latestCaseId) : root) || root;
      if (old?.payload?.assessmentHash === cacheKey && !old.result.supersededBy && !old.result.sourceChanged) return old;
      if (!old && decision.verdict === "allow") return null;
      const revisionId = old ? `appa_case_${hash(old.jobId + ":" + cacheKey).slice(0, 40)}` : id;
      if (old) {
        // Fence old approvals before publishing the new assessment; retain delivery evidence.
        await save(old, {...old.result, supersededBy: revisionId});
      }
      const row = await vault.upsertJob(revisionId, {jobId: revisionId, kind: "discord-moderation", ownerService: "scriptarr-sage", requestedBy: "scriptarr-portal",
        status: "running", label: "Appa moderation case", createdAt: now(), updatedAt: now(), payload: {guildId: p.guildId, channelId: p.channelId,
          messageId: p.messageId, targetStaff: isDiscordModerator({...p.user, guildId: p.guildId}, settings), assessmentHash: cacheKey, parentChannelId: text(p.parentChannelId), discordUserId: p.user.discordUserId, direction: p.direction === "output" ? "output" : "input", excerpt: excerpt(p.message), expiresAt: new Date(clock() + 30 * 86400000).toISOString()},
        result: {decision, assessmentModel, confirmed: false, dismissed: decision.verdict === "allow", actions: decision.verdict === "allow" ? {report: {phase: "skipped", at: now()}} : {}, reportChannelId: m.reportChannelId, mode: m.mode}});
      if (root) {const anchor = await vault.getJob(id); await save(anchor, {...anchor.result, latestCaseId: revisionId});}
      return row;
    });
    const outcome = {ok: true, ...(job ? {caseId: job.jobId} : {}), decision: job?.result.decision || decision, mode: m.mode}; cache.set(cacheKey, {at: clock(), result: outcome}); while (cache.size > 500) cache.delete(cache.keys().next().value); return outcome;
  };
  const requestKey = value => {if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(value)) throw fail(400, "A stable action requestId is required."); return value;};
  const preview = (id, actor, action, options = {}) => serial(id, async () => {
    await penalty(actor,action);
    const settings = await staff(actor), job = await get(id), requestId = requestKey(options.requestId);
    if (!["confirm", "timeout"].includes(action) || failedModerationCheck(job.result.decision) || job.payload.caseType === "health") throw fail(409, "This check cannot establish a violation.");
    if (job.result.supersededBy || job.result.sourceChanged || job.result.dismissed || options.expectedRevision !== moderationRevision(job) || Date.parse(job.payload.expiresAt) <= clock()) throw fail(409, "Case changed or expired. Refresh it before applying a penalty.");
    if (action === "timeout" && (job.payload.direction !== "input" || settings.appa?.moderation?.mode !== "enforce")) throw fail(409, "Timeout is unavailable for this case or mode.");
    const target = job.payload.direction === "input" ? await memberFor(job) : null;
    const previewId = "pv_" + hash([id, actor.discordUserId, requestId].join(":")).slice(0, 24);
    const previews = {...job.result.previews};
    if (previews[previewId]) {
      const old = previews[previewId];
      if (old.action !== action || old.revision !== options.expectedRevision) throw fail(409, "Preview request was reused for a different decision.");
      return {ok: true, preview: old};
    }
    const count = (await communityState(vault)).enabled ? 0 : strikesFor(await rows(), job) + (job.result.confirmed ? 0 : 1);
    const enforcing = settings.appa?.moderation?.enabled && settings.appa.moderation.mode === "enforce" && job.payload.direction === "input";
    const actions = enforcing ? ["remove", "warning-dm", ...(action === "timeout" ? ["timeout"] : [])].filter(a => !job.result.actions?.[a] || job.result.actions[a].phase === "failed") : [];
    const next = {previewId, action, actorId: actor.discordUserId, revision: options.expectedRevision, policy: moderationPolicyVersion(settings), targetRoles: target ? hash(JSON.stringify([...target.roleIds].sort())) : "", expiresAt: new Date(clock() + 300000).toISOString(), actions, strikes: enforcing ? count : 0, timeoutMinutes: settings.appa?.moderation?.timeoutMinutes || 10, mode: enforcing ? "enforce" : "observe"};
    previews[previewId] = next; await save(job, {...job.result, previews}); return {ok: true, preview: next};
  });
  const confirm = (id, actor, action = "confirm", options = {}) => serial(id, async () => {
    await penalty(actor,action);
    const settings = await staff(actor), job = await get(id);
    const requestId = options.requireRequest || options.requestId ? requestKey(options.requestId) : "";
    const prior = requestId && job.result.decisions?.[requestId];
    if (prior) {
      if (prior.actorId !== actor.discordUserId || prior.action !== action) throw fail(409, "Action requestId conflicts with a different decision.");
      return {ok: true, replayed: true, job: await view(job), outcome: moderationOutcome(job, action)};
    }
    if ((job.result.supersededBy || job.result.sourceChanged) && action !== "untimeout" || Date.parse(job.payload.expiresAt) <= clock()) throw fail(409, "Case changed or expired. Review the current case.");
    if (!["confirm", "dismiss", "false-positive", "undo-strike", "timeout", "untimeout"].includes(action)) throw fail(400, "Unsupported case action.");
    if (options.requireRequest && options.expectedRevision !== moderationRevision(job)) throw fail(409, "This card is outdated. Refresh it before deciding.");
    if (["confirm", "timeout"].includes(action)) {
      const p = job.result.previews?.[options.previewId];
      if (!p || p.actorId !== actor.discordUserId || p.action !== action || p.revision !== moderationRevision(job) || p.policy !== moderationPolicyVersion(settings) || Date.parse(p.expiresAt) <= clock() || failedModerationCheck(job.result.decision) || job.payload.caseType === "health") throw fail(409, "A current penalty preview is required.");
      if (job.payload.direction === "input" && p.targetRoles !== hash(JSON.stringify([...(await memberFor(job)).roleIds].sort()))) throw fail(409, "Member roles changed. Review a fresh preview.");
    }
    if (action === "timeout" && (job.payload.direction !== "input" || settings.appa?.moderation?.mode !== "enforce")) throw fail(409, "Timeout is unavailable for this case or mode.");
    if (action === "untimeout" && (job.payload.direction !== "input" || settings.appa?.moderation?.mode !== "enforce" || job.result.actions?.timeout?.phase !== "accepted" || !(job.result.actions.timeout.timeoutUntil > clock()))) throw fail(409, "There is no active Appa-owned timeout to remove.");
    const result = {...job.result, actions: {...job.result.actions}, staffActor: actor.discordUserId, reviewedAt: now()};
    if (action === "confirm") {result.confirmed = true; result.dismissed = false; result.confirmationSource = "staff"; result.mode = settings.appa?.moderation?.enabled ? settings.appa.moderation.mode : "observe";}
    if (["dismiss", "false-positive", "undo-strike"].includes(action)) {result.confirmed = false; result.dismissed = true; delete result.manualTimeout;}
    if (action === "false-positive") {
      if (job.result.decision?.policyVersion === MODERATION_POLICY_VERSION) await rollout.falsePositive(job.jobId);
      result.feedback = {classification: "false-positive", actorId: actor.discordUserId, revision: moderationRevision(job), at: now()};
    }
    if (action === "timeout" || action === "untimeout") {result.manualTimeout = action; result.mode = settings.appa.moderation.mode; if (action === "timeout") {result.confirmed = true; result.dismissed = false; result.confirmationSource = "staff";}}
    if (["confirm", "timeout"].includes(action)) {
      const p = job.result.previews[options.previewId];
      result.executionApproval = {previewId: p.previewId, policy: p.policy, targetRoles: p.targetRoles, actions: [...p.actions], timeoutMinutes: p.timeoutMinutes};
      delete result.executionBlocked;
      if (action === "confirm") delete result.manualTimeout;
    }
    if (["confirm", "timeout", "untimeout"].includes(action)) for (const [name, receipt] of Object.entries(result.actions)) if (receipt.phase === "failed" && (action === "confirm" || name === action)) {
      result.previousAttempts = [...(result.previousAttempts || []), {action: name, ...receipt, reapprovedBy: actor.discordUserId, reapprovedAt: now()}]; delete result.actions[name];
    }
    if (requestId) result.decisions = {...result.decisions, [requestId]: {actorId: actor.discordUserId, action, at: now()}};
    await save(job, result); const next = await get(id); return {ok: true, job: await view(next), outcome: moderationOutcome(next, action)};
  });
  const strikesFor = (items, job) => items.filter(r => r.payload?.guildId === job.payload.guildId && r.payload?.discordUserId === job.payload.discordUserId && r.payload?.direction === "input" && !failedModerationCheck(r.result?.decision) && r.result?.confirmed && r.result?.mode === "enforce" && !r.result?.dismissed && !r.result?.supersededBy && Date.parse(r.createdAt) > clock() - 86400000 && (r.createdAt < job.createdAt || r.createdAt === job.createdAt && BigInt(r.payload.messageId) <= BigInt(job.payload.messageId))).length;
  const verifiedTarget = (target, job) => target?.discordUserId === job.payload.discordUserId && target.guildId === job.payload.guildId && Array.isArray(target.roleIds);
  const plan = (id, target) => serial(id, async () => {
    let job = await get(id); const settings = await readSettings(), m = settings.appa?.moderation;
    const empty = () => ({ok: true, job: moderationCaseView(job), actions: []});
    if ((job.result.supersededBy || job.result.sourceChanged) && job.result.manualTimeout !== "untimeout" || failedModerationCheck(job.result.decision) || job.payload.caseType === "health" || !m?.enabled || m.mode !== "enforce" || job.result.mode !== "enforce" || Date.parse(job.payload.expiresAt) <= clock()) return empty();
    if (job.payload.direction !== "input" || !verifiedTarget(target, job)) return empty();
    const targetStaff = isDiscordModerator(target, settings);
    if (job.result.targetStaff !== targetStaff) {await save(job, {...job.result, targetStaff}); job = await get(id);}
    if (targetStaff && job.result.confirmationSource !== "staff" && job.result.manualTimeout !== "untimeout") return empty();
    if (job.result.manualTimeout === "untimeout") return {ok: true, job: await view(job), timeoutMinutes: m.timeoutMinutes, actions: job.result.actions?.untimeout ? [] : ["untimeout"]};
    if (job.result.dismissed) return empty();
    if (job.result.confirmationSource !== "staff" && !await canAutomate(job, settings)) return empty();
    if (!job.result.confirmed && await canAutomate(job, settings)) {
      await save(job, {...job.result, confirmed: true, confirmationSource: "automatic", targetStaff}); job = await get(id);
    }
    if (!job.result.confirmed) return empty();
    const strikes = (await view(job)).view.strikes, actions = ["remove", "warning-dm"];
    if (job.result.confirmationSource === "staff" && job.result.manualTimeout === "timeout") actions.push("timeout");
    let pendingActions = actions.filter(a => !job.result.actions?.[a]);
    if (job.result.confirmationSource === "staff" && pendingActions.length) {
      const approval = job.result.executionApproval;
      if (!approval || approval.policy !== moderationPolicyVersion(settings) || approval.targetRoles !== hash(JSON.stringify([...target.roleIds].sort()))) {
        const reason = "Policy or member roles changed. Review a new preview before Discord actions can run.";
        if (job.result.executionBlocked !== reason) {await save(job, {...job.result, executionBlocked: reason}); job = await get(id);}
        return empty();
      }
      // Later strike decisions cannot add a penalty absent from this approval.
      pendingActions = pendingActions.filter(a => approval.actions.includes(a));
    }
    return {ok: true, job: await view(job), strikes, timeoutMinutes: job.result.confirmationSource === "staff" ? job.result.executionApproval?.timeoutMinutes : m.timeoutMinutes, actions: pendingActions};
  });
  const claim = (id, action, target) => serial(id, async () => {
    const job = await get(id); if (!["remove", "warning-dm", "warning-public", "timeout", "untimeout", "report"].includes(action)) throw fail(400, "Invalid delivery action.");
    if ((job.result.supersededBy || job.result.sourceChanged) && !["report", "untimeout"].includes(action)) throw fail(409, "Message changed; delivery requires the current case.");
    if (action !== "report") {
      const settings = await readSettings();
      if (failedModerationCheck(job.result.decision) || job.payload.caseType === "health" || !settings.appa?.moderation?.enabled || settings.appa.moderation.mode !== "enforce" || job.payload.direction !== "input" || Date.parse(job.payload.expiresAt) <= clock() || !verifiedTarget(target, job) || action !== "untimeout" && isDiscordModerator(target, settings) && job.result.confirmationSource !== "staff"
        || action !== "untimeout" && (job.result.dismissed || !job.result.confirmed || job.result.mode !== "enforce") || action === "untimeout" && job.result.manualTimeout !== "untimeout") throw fail(409, "Case is not approved for enforcement with current member roles.");
      if (action !== "untimeout" && job.result.confirmationSource !== "staff" && (!await canAutomate(job, settings) || !["remove", "warning-dm"].includes(action))) throw fail(409, "Staff approval is required for this action.");
      if (action !== "untimeout" && job.result.confirmationSource === "staff") {
        const p = job.result.executionApproval;
        if (!p || p.policy !== moderationPolicyVersion(settings) || p.targetRoles !== hash(JSON.stringify([...target.roleIds].sort())) || !p.actions.includes(action)) throw fail(409, "Discord execution needs a new penalty preview.");
      }
    }
    if (job.result.actions?.[action]) return {ok: true, claimed: false, receipt: job.result.actions[action]};
    await save(job, {...job.result, actions: {...job.result.actions, [action]: {phase: "sending", at: now()}}}); return {ok: true, claimed: true};
  });
  const receipt = (id, action, data) => serial(id, async () => {
    const job = await get(id), old = job.result.actions?.[action]; if (!old) throw fail(409, "Delivery was not claimed.");
    if (old.phase === "accepted") return {ok: true};
    const phase = ["accepted", "failed", "ambiguous", "skipped"].includes(data.phase) ? data.phase : "ambiguous";
    await save(job, {...job.result, actions: {...job.result.actions, [action]: {phase, at: old.at, messageId: text(data.messageId), channelId: text(data.channelId), reason: excerpt(data.reason), timeoutUntil: Number.isFinite(data.timeoutUntil) ? data.timeoutUntil : null}}}); return {ok: true};
  });
  const snapshot = async id => ({ok: true, job: await view(await get(id))});
  const sourceChanged = (id) => serial(id, async () => {
    const job = await get(id);
    if (!job.result.sourceChanged) await save(job, {...job.result, sourceChanged: true, confirmed: false,
      executionBlocked: "The source message changed. A new assessment is required."});
    return {ok: true};
  });
  const rendered = (id, revision) => serial(id, async () => {const job = await get(id); await save(job, {...job.result, renderedRevision: text(revision)}); return {ok: true};});
  const checkHealth = async actor => {
    const settings = await staff(actor); let response;
    try {response = await serviceJson(config.oracleBaseUrl, "/api/moderate", {method: "POST", body: {message: "A new reading update is ready.", images: [], direction: "input"}, timeoutMs: 20000});} catch {response = null;}
    const decision = response?.ok && response.payload?.decision || {verdict: "review", category: "unavailable", confidence: 0, reason: "Local checks unavailable."};
    const degraded = failedModerationCheck(decision) || response?.payload?.degraded;
    await health(settings, degraded ? decision : null); return {ok: true, degraded: Boolean(degraded), decision};
  };
  const pending = async () => {
    const items = await rows(), result = [], settings = await readSettings();
    for (const job of items) {
      if (Date.parse(job.payload?.expiresAt) <= clock()) {
        if (job.payload.excerpt || job.result.decision?.reason) await save({...job, payload: {...job.payload, excerpt: ""}}, {...job.result, decision: {verdict: "review", reason: ""}, dismissed: true});
        continue;
      }
      if (job.result.supersededBy) {
        if (job.result.actions?.report?.phase === "accepted" && job.result.renderedRevision !== moderationRevision(job) || job.result.manualTimeout === "untimeout" && !job.result.actions?.untimeout) result.push(moderationCaseView(job));
        continue;
      }
      // Include state changes on dismissed/legacy cards, without re-enforcing their actions.
      const dirtyCard = job.result.renderedRevision !== moderationRevision(job);
      const uncertain = Object.values(job.result.actions || {}).some(r => ["sending", "ambiguous"].includes(r.phase));
      const enforcement = settings.appa?.moderation?.enabled && settings.appa.moderation.mode === "enforce" && !(job.result.targetStaff && job.result.confirmationSource !== "staff") && !job.result.sourceChanged && !job.result.dismissed && !failedModerationCheck(job.result.decision) && job.payload.direction === "input" && (job.result.confirmed || job.result.decision.verdict === "block");
      const missingActions = ["remove", "warning-dm"].some(a => !job.result.actions?.[a]) || !job.result.actions?.timeout && job.result.manualTimeout === "timeout";
      if (dirtyCard || uncertain || enforcement && missingActions || job.result.manualTimeout === "untimeout" && !job.result.actions?.untimeout) result.push(await caseView(job,items));
    }
    return {ok: true, cases: result.slice(0, 100)};
  };
  const api = {assess, confirm, preview, plan, claim, receipt, pending, snapshot, sourceChanged, rendered, checkHealth, rollout: rollout.status, async cases(actor) {await staff(actor); const items = await rows(); return Promise.all(items.filter(j => Date.parse(j.payload?.expiresAt) > clock()).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 100).map(j => caseView(j,items)));}};
  const retention = setInterval(() => {void pending().catch(() => {});}, 300000); retention.unref?.();
  instances.set(vault, api); return api;
};
