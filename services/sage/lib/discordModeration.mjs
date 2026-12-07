/** @file Sage-owned moderation policy, durable cases, and idempotent action receipts. */
import {createHash} from "node:crypto";
import {isDiscordAiStaff} from "@scriptarr/access";
const instances = new WeakMap();
const text = v => typeof v === "string" ? v.trim() : "";
const hash = v => createHash("sha256").update(v).digest("hex");
const fail = (status, message) => Object.assign(new Error(message), {status});
const excerpt = v => text(v).replace(/\b(?:https?:\/\/\S+|[\w-]{20,}\.[\w-]{6,}\.[\w-]{20,})/g, "[redacted]")
  .replace(/\b(token|password|secret|api[_ -]?key)\s*[:=]\s*\S+/gi, "$1=[redacted]").slice(0, 240);

/** Create a single-runtime serialized moderation owner backed by durable jobs.
 * @param {{vault: object, serviceJson: Function, config: object, readSettings: Function, clock?: Function}} options Broker clients, policy loader, and optional clock.
 * @returns {object} Assessment, cases, decisions and delivery operations.
 */
export const createDiscordModeration = ({vault, serviceJson, config, readSettings, clock = Date.now}) => {
  if (instances.has(vault)) return instances.get(vault);
  const locks = new Map(), cache = new Map(), recent = new Map(); let inFlight = 0;
  const serial = (key, fn) => {const p = (locks.get(key) || Promise.resolve()).catch(() => {}).then(fn); locks.set(key, p);
    void p.finally(() => {if (locks.get(key) === p) locks.delete(key);}).catch(() => {}); return p;};
  const now = () => new Date(clock()).toISOString();
  const save = (job, result) => vault.upsertJob(job.jobId, {...job, result, updatedAt: now()});
  const get = async id => {if (!/^appa_case_[a-f0-9]{40}$/.test(text(id))) throw fail(400, "Invalid case.");
    const row = await vault.getJob(id); if (!row || row.kind !== "discord-moderation") throw fail(404, "Case unavailable."); return row;};
  const staff = async actor => {const settings = await readSettings(); if (!isDiscordAiStaff(actor, settings)) throw fail(403, "Appa is restricted to configured staff."); return settings;};
  const assess = async p => {
    const settings = await readSettings(), m = settings.appa?.moderation;
    if (!m?.enabled || p.guildId !== settings.guildId || !(m.channelIds || []).includes(p.parentChannelId || p.channelId)) return {ok: true, decision: {verdict: "allow"}, disabled: true};
    let repeatedFlood = false, context = [];
    if (p.direction !== "output") {
      for (const [key, row] of recent) if (clock() - row.at > 60000) recent.delete(key);
      const key = [p.guildId, p.channelId, p.user?.discordUserId].join(":"), previous = recent.get(key)?.messages || [];
      const message = text(p.message).slice(0, 4000), fingerprint = hash(message.toLowerCase());
      context = previous.slice(-4).map(row => row.excerpt);
      if (!previous.some(row => row.id === p.messageId)) {
        const messages = [...previous.filter(row => clock() - row.at < 10000), {id: p.messageId, at: clock(), fingerprint, excerpt: excerpt(message)}].slice(-20);
        repeatedFlood = message.length >= 8 && messages.filter(row => row.fingerprint === fingerprint).length >= 6;
        recent.set(key, {at: clock(), messages});
        while (recent.size > 500) recent.delete(recent.keys().next().value);
      }
    }
    const cacheKey = hash(JSON.stringify([p.guildId, p.channelId, p.messageId, p.direction, p.message, (p.images || []).map(i => hash(i.data || "")), p.unsupportedMedia]));
    for (const [key, row] of cache) if (clock() - row.at > 30000) cache.delete(key);
    // Edits must recheck durable ownership: an older content version may be cached.
    const cached = cache.get(cacheKey)?.result;
    if (cached?.caseId && !(await vault.getJob(cached.caseId))?.result?.supersededBy) return cached;
    if (inFlight >= 12) return {ok: true, decision: {verdict: "review", category: "busy", confidence: 0, reason: "Local checks are busy."}, degraded: true};
    let result; inFlight++;
    try {result = repeatedFlood ? {payload: {decision: {verdict: "block", category: "repeated-flood", confidence: 1, reason: "Six identical messages within ten seconds."}}} : await serviceJson(config.oracleBaseUrl, "/api/moderate", {method: "POST", body: {message: text(p.message).slice(0, 4000),
      direction: p.direction === "output" ? "output" : "input", images: (p.images || []).slice(0, 4), context, unsupportedMedia: p.unsupportedMedia === true}, timeoutMs: 20000}).catch(() => null);} finally {inFlight--;}
    const d = result?.ok === false ? null : result?.payload?.decision;
    const decision = d && ["allow", "review", "block"].includes(d.verdict) ? {verdict: d.verdict, category: text(d.category).slice(0, 60),
      confidence: Number.isFinite(Number(d.confidence)) ? Math.max(0, Math.min(1, Number(d.confidence))) : 0, reason: excerpt(d.reason)} : {verdict: "review", category: "unavailable", confidence: 0, reason: "Local checks unavailable."};
    if (decision.verdict === "block" && decision.confidence < 0.98) decision.verdict = "review";
    if (!/^\d{5,25}$/.test(text(p.messageId)) || !/^\d{5,25}$/.test(text(p.user?.discordUserId))) return {ok: true, decision};
    const id = `appa_case_${hash([p.guildId, p.messageId, p.direction || "input"].join(":")).slice(0, 40)}`;
    const job = await serial(id, async () => {
      const root = await vault.getJob(id), old = (root?.result?.latestCaseId ? await vault.getJob(root.result.latestCaseId) : root) || root;
      if (old?.payload?.assessmentHash === cacheKey && !old.result.supersededBy) return old;
      if (!old && decision.verdict === "allow") return null;
      const revisionId = old ? `appa_case_${hash(old.jobId + ":" + cacheKey).slice(0, 40)}` : id;
      if (old) {
        // Fence old approvals before publishing the new assessment; retain delivery evidence.
        await save(old, {...old.result, supersededBy: revisionId});
      }
      const row = await vault.upsertJob(revisionId, {jobId: revisionId, kind: "discord-moderation", ownerService: "scriptarr-sage", requestedBy: "scriptarr-portal",
        status: "running", label: "Appa moderation case", createdAt: now(), updatedAt: now(), payload: {guildId: p.guildId, channelId: p.channelId,
          messageId: p.messageId, assessmentHash: cacheKey, parentChannelId: text(p.parentChannelId), discordUserId: p.user.discordUserId, direction: p.direction === "output" ? "output" : "input", excerpt: excerpt(p.message), expiresAt: new Date(clock() + 30 * 86400000).toISOString()},
        result: {decision, confirmed: false, dismissed: decision.verdict === "allow", actions: decision.verdict === "allow" ? {report: {phase: "skipped", at: now()}} : {}, reportChannelId: m.reportChannelId, mode: m.mode}});
      if (root) {const anchor = await vault.getJob(id); await save(anchor, {...anchor.result, latestCaseId: revisionId});}
      return row;
    });
    const outcome = {ok: true, ...(job ? {caseId: job.jobId} : {}), decision: job?.result.decision || decision, mode: m.mode}; cache.set(cacheKey, {at: clock(), result: outcome}); while (cache.size > 500) cache.delete(cache.keys().next().value); return outcome;
  };
  const confirm = (id, actor, action = "confirm") => serial(id, async () => {
    const settings = await staff(actor); const job = await get(id);
    if (job.result.supersededBy) throw fail(409, "Message changed; review the current case.");
    if (!["confirm", "dismiss", "undo-strike", "timeout", "untimeout"].includes(action)) throw fail(400, "Unsupported case action.");
    if (Date.parse(job.payload.expiresAt) <= clock()) throw fail(410, "Case expired.");
    const result = {...job.result, actions: {...job.result.actions}, staffActor: actor.discordUserId, reviewedAt: now()};
    if (action === "confirm") {result.confirmed = true; result.dismissed = false; result.mode = settings.appa?.moderation?.mode || "observe";}
    if (action === "dismiss" || action === "undo-strike") {result.confirmed = false; result.dismissed = true;}
    if (["timeout", "untimeout"].includes(action) && job.payload.direction !== "input") throw fail(409, "Generated reply cases cannot penalize users.");
    if (["timeout", "untimeout"].includes(action) && settings.appa?.moderation?.mode !== "enforce") throw fail(409, "Enable enforcement before approving a timeout action.");
    if (action === "timeout" || action === "untimeout") {result.manualTimeout = action; result.mode = settings.appa?.moderation?.mode || "observe"; if (action === "timeout") {result.confirmed = true; result.dismissed = false;}}
    if (["confirm", "timeout", "untimeout"].includes(action)) {
      for (const [name, receipt] of Object.entries(result.actions)) if (receipt.phase === "failed" && (action === "confirm" || name === action)) {
        result.previousAttempts = [...(result.previousAttempts || []), {action: name, ...receipt, reapprovedBy: actor.discordUserId, reapprovedAt: now()}];
        delete result.actions[name];
      }
    }
    await save(job, result); return {ok: true};
  });
  const strikesFor = (rows, job) => rows.filter(r => r.payload?.guildId === job.payload.guildId && r.payload?.discordUserId === job.payload.discordUserId && r.payload?.direction === "input" && r.result?.confirmed && !r.result?.dismissed && !r.result?.supersededBy && Date.parse(r.createdAt) > clock() - 86400000 && (r.createdAt < job.createdAt || r.createdAt === job.createdAt && BigInt(r.payload.messageId) <= BigInt(job.payload.messageId))).length;
  const plan = id => serial(id, async () => {
    const job = await get(id), settings = await readSettings(), m = settings.appa?.moderation;
    if (job.result.supersededBy) return {ok: true, actions: []};
    if (m?.enabled && m.mode === "enforce" && job.result.manualTimeout === "untimeout") return {ok: true, job, timeoutMinutes: m.timeoutMinutes, actions: job.result.actions?.untimeout ? [] : ["untimeout"]};
    if (!m?.enabled || m.mode !== "enforce" || job.result.mode !== "enforce" || job.result.dismissed || Date.parse(job.payload.expiresAt) <= clock()) return {ok: true, actions: []};
    let confirmed = job.result.confirmed;
    // Model uncertainty and output mistakes never create user strikes.
    if (!confirmed && job.payload.direction === "input" && job.result.decision.verdict === "block" && job.result.decision.confidence >= 0.98) {
      confirmed = true; await save(job, {...job.result, confirmed: true});
    }
    if (!confirmed || job.payload.direction !== "input") return {ok: true, actions: []};
    const all = await vault.listJobs({kind: "discord-moderation", requestedBy: "scriptarr-portal"});
    const rows = Array.isArray(all) ? all : all?.items || all?.jobs || [];
    const strikes = strikesFor(rows, job);
    const actions = ["remove", "warning-dm", "warning-public"];
    if (strikes >= m.strikesBeforeTimeout || job.result.manualTimeout === "timeout") actions.push("timeout");
    if (job.result.manualTimeout === "untimeout") actions.push("untimeout");
    return {ok: true, job, strikes, timeoutMinutes: m.timeoutMinutes, actions: actions.filter(a => !job.result.actions?.[a])};
  });
  const claim = (id, action) => serial(id, async () => {
    const job = await get(id); if (!text(action) || !["remove", "warning-dm", "warning-public", "timeout", "untimeout", "report"].includes(action)) throw fail(400, "Invalid delivery action.");
    if (job.result.supersededBy) throw fail(409, "Message changed; delivery requires the current case.");
    if (action !== "report") {
      const settings = await readSettings();
      if (settings.appa?.moderation?.mode !== "enforce" || job.payload.direction !== "input" || action !== "untimeout" && (job.result.dismissed || !job.result.confirmed || job.result.mode !== "enforce") || action === "untimeout" && job.result.manualTimeout !== "untimeout") throw fail(409, "Case is not approved for enforcement.");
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
  const pending = async () => {
    const r = await vault.listJobs({kind: "discord-moderation"}), rows = Array.isArray(r) ? r : r?.items || r?.jobs || [];
    const pending = [], settings = await readSettings();
    for (const job of rows) {
      if (Date.parse(job.payload?.expiresAt) <= clock()) {
        if (job.payload.excerpt || job.result.decision?.reason) await save({...job, payload: {...job.payload, excerpt: ""}}, {...job.result, decision: {verdict: "review", reason: ""}, dismissed: true});
        continue;
      }
      const actions = job.result.actions || {};
      if (job.result.supersededBy) continue;
      const enforce = settings.appa?.moderation?.mode === "enforce" && job.result.mode === "enforce";
      const timeoutPending = enforce && ((job.result.manualTimeout === "untimeout" && !actions.untimeout) || !job.result.dismissed && !actions.timeout && (job.result.manualTimeout === "timeout" || job.result.confirmed && strikesFor(rows, job) >= settings.appa.moderation.strikesBeforeTimeout));
      if (timeoutPending || !actions.report || Object.values(actions).some(r => ["sending", "ambiguous"].includes(r.phase)) || !job.result.dismissed && job.result.mode === "enforce" && job.payload.direction === "input" && (job.result.confirmed || job.result.decision.verdict === "block") && ["remove", "warning-dm", "warning-public"].some(a => !actions[a])) pending.push(job);
    }
    return {ok: true, cases: pending.slice(0, 100)};
  };
  const api = {assess, confirm, plan, claim, receipt, pending, async cases(actor) {await staff(actor); const r = await vault.listJobs({kind: "discord-moderation"});
    return (Array.isArray(r) ? r : r?.items || r?.jobs || []).filter(j => Date.parse(j.payload?.expiresAt) > clock()).slice(0, 100);}};
  const retention = setInterval(() => {void pending().catch(() => {});}, 300000); retention.unref?.();
  instances.set(vault, api); return api;
};
