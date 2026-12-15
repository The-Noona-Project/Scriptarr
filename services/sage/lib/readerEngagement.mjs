/** @file Shared reader follows, saved titles, and durable chapter-ready DM checkpoints. */
import {createHash, randomUUID} from "node:crypto";
import {releaseReadyChapters, buildReleaseFeedEvent} from "./releaseFeed.mjs";

const instances = new WeakMap();
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const array = value => Array.isArray(value) ? value : [];
const text = value => typeof value === "string" ? value.trim() : "";
const fail = (status, message) => Object.assign(new Error(message), {status});
const subscriptionId = (user, title) => `reader_follow_${hash([user, title])}`;
const projectionKey = user => `moon.following.${user}`;
const CONTROL = "reader_engagement_control";
const publicTitle = title => ({titleId: title.id, title: title.title, latestChapter: title.latestChapter || "",
  mediaType: title.mediaType || title.libraryTypeSlug, libraryTypeLabel: title.libraryTypeLabel,
  libraryTypeSlug: title.libraryTypeSlug});

/** Reuse one serialized reader mutation owner across web and Discord routes.
 * @param {object} vaultClient Brokered Vault client.
 * @param {object} config Trusted site configuration.
 * @param {Function} clock Injectable clock for window and restart tests.
 * @returns {object} Reader mutation and notification operations.
 */
export const getReaderEngagement = (vaultClient, config, clock = Date.now) => {
  if (instances.has(vaultClient)) return instances.get(vaultClient);
  const vault = vaultClient, queues = new Map();
  const serial = (key, work) => {
    const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(work);
    queues.set(key, next);
    void next.finally(() => {if (queues.get(key) === next) queues.delete(key);}).catch(() => {});
    return next;
  };
  const now = () => new Date(clock()).toISOString();
  const save = (id, kind, payload, result, old) => vault.upsertJob(id, {jobId: id, ownerService: "scriptarr-sage", kind,
    requestedBy: payload.discordUserId || "scriptarr-portal", label: "Reader notifications", status: result.problem || ["blocked", "ambiguous"].includes(result.phase) ? "blocked" : result.pending ? "running" : "completed",
    payload, result, createdAt: old?.createdAt || now(), updatedAt: now()});
  const title = async id => {
    if (!text(id) || id.length > 150) throw fail(400, "A valid title is required.");
    const row = await vault.getRavenTitle(id);
    if (!row?.id || row.id !== id || !row.title || !Array.isArray(row.chapters)) throw fail(404, "This title is unavailable.");
    return row;
  };
  const following = async user => array((await vault.getSetting(projectionKey(user)))?.value);
  const started = async () => {if (!await vault.getJob(CONTROL)) await save(CONTROL, "reader-engagement-control", {}, {});};
  const syncProjection = async job => {
    const user = job.payload.discordUserId, id = job.payload.titleId;
    const rows = (await following(user)).filter(row => row.titleId !== id);
    if (job.payload.active) rows.push(job.payload.title);
    await vault.setSetting(projectionKey(user), rows);
    return rows;
  };
  const mutate = async (user, id, action, account) => {
    if (!["follow", "unfollow", "save", "unsave"].includes(action)) throw fail(400, "Unsupported reader action.");
    if (action === "save" || action === "unsave") {
      const key = `moon.savedTitles.${user}`, current = array((await vault.getSetting(key))?.value);
      const row = action === "save" ? await title(id) : null;
      const rows = current.filter(entry => entry.titleId !== id);
      if (row) rows.unshift({...publicTitle(row), savedAt: current.find(entry => entry.titleId === id)?.savedAt || now()});
      await vault.setSetting(key, rows);
      return {saved: action === "save", titleId: id};
    }
    await started();
    const jobId = subscriptionId(user, id), old = await vault.getJob(jobId), active = action === "follow";
    let job = old;
    if (active && old?.payload.active && old.result.pending) {
      await serial(old.result.pending.id, async () => {
        const delivery = await vault.getJob(old.result.pending.id);
        // Only a definite Discord rejection may be retried on explicit follow approval.
        if (delivery?.result.phase === "blocked" && !delivery.result.messageId) {
          await save(delivery.jobId, delivery.kind, delivery.payload, {phase: "pending"}, delivery);
        }
      });
    }
    if (!old || old.payload.active !== active || old.payload.principalCreatedAt !== account.createdAt) {
      const row = active ? await title(id) : null;
      const legacyFollow=active&&!old&&(await following(user)).some(r=>r.titleId===id);
      if(active && vault.readerTracking)await vault.readerTracking(user,`seen/${encodeURIComponent(id)}`,{reset:!legacyFollow});
      const defaults=active?(await vault.getSetting(`moon.readerDmDefaults.${user}`))?.value:null;
      job = await save(jobId, "reader-follow", {discordUserId: user, titleId: id, active, generation: randomUUID(), principalCreatedAt: account.createdAt,
        dmEnabled:old?.payload.dmEnabled ?? (legacyFollow?true:defaults?.enabled ?? true),
        title: row ? publicTitle(row) : old?.payload.title || {titleId: id}},
      {knownChapterIds: row ? releaseReadyChapters(row).map(c => c.id) : [], pending: null, windowOpenedAt: ""}, old);
    }
    // The durable membership is authoritative if a compatibility projection write is interrupted.
    return {following: await syncProjection(job), titleId: id, followed: active};
  };
  const loadDelivery = async id => {
    if (!/^reader_dm_[a-f0-9]{64}$/.test(id)) throw fail(400, "Invalid notification identity.");
    const job = await vault.getJob(id);
    if (!job || job.kind !== "reader-follow-delivery") throw fail(404, "Notification not found.");
    return job;
  };
  const liveMembership = async delivery => {
    const sub = await vault.getJob(delivery.payload.subscriptionId);
    if (!sub?.payload.active || sub.payload.dmEnabled===false || sub.payload.generation !== delivery.payload.generation) return null;
    const account = await vault.getUserByDiscordId(sub.payload.discordUserId);
    return account && account.createdAt === sub.payload.principalCreatedAt ? sub : null;
  };
  const api = {
    requestAction:(user,id,body)=>serial(`user:${user}`,()=>vault.readerTracking(user,`requests/${encodeURIComponent(id)}`,body)),
    preferences:(user,id,body)=>serial(`user:${user}`,async()=>{
      if(typeof body.enabled!=="boolean")throw fail(400,"enabled must be a Boolean.");
      if(!await vault.getUserByDiscordId(user))throw fail(403,"A registered reader is required.");
      if(!id){await vault.setSetting(`moon.readerDmDefaults.${user}`,{enabled:body.enabled});return {enabled:body.enabled};}
      let membership=await vault.getJob(subscriptionId(user,id));
      if(!membership?.payload.active)throw fail(409,"Follow this title first.");
      if((membership.payload.dmEnabled!==false)===body.enabled)return {enabled:body.enabled};
      const row=await title(id);
      membership=await save(membership.jobId,membership.kind,{...membership.payload,dmEnabled:body.enabled,generation:randomUUID()},
        {...membership.result,pending:null,windowOpenedAt:"",knownChapterIds:releaseReadyChapters(row).map(c=>c.id)},membership);
      return {enabled:membership.payload.dmEnabled};
    }),
    autoFollow:request=>Promise.all([
      {discordUserId:request.requestedBy,preferences:request.details?.readerPreferences},
      ...array(request.details?.waitlist)
    ].filter(p=>p.preferences?.followWhenReady).map(p=>serial(`user:${p.discordUserId}`,async()=>{
      const fresh=await vault.getRequest(request.id),owner=fresh?.requestedBy===p.discordUserId;
      const pref=owner?fresh?.details?.readerPreferences:array(fresh?.details?.waitlist).find(e=>e.discordUserId===p.discordUserId)?.preferences;
      if(fresh?.status!=="completed"||!pref?.followWhenReady||pref.generation!==p.preferences.generation)return;
      const receipt=`reader_request_follow_${hash([request.id,p.discordUserId,pref.generation])}`;
      if(await vault.getJob(receipt))return;
      const details=fresh.details||{},task=details.taskId||details.jobId?await vault.getJob(details.taskId||details.jobId):null;
      const id=text(details.titleId||task?.result?.titleId);if(!id)return;
      const row=await title(id);if(!releaseReadyChapters(row).length || row.ingestStatus!=="ready")return;
      const account=await vault.getUserByDiscordId(p.discordUserId);if(!account)return;
      const existing=await vault.getJob(subscriptionId(p.discordUserId,id));
      if(!existing)await mutate(p.discordUserId,id,"follow",account);
      await save(receipt,"reader-request-auto-follow",{discordUserId:p.discordUserId,requestId:request.id,titleId:id},{applied:true});
    }))),
    retryDms: user => serial(`user:${user}`, async () => {
      let retried = 0;
      for (const job of array(await vault.listJobs({ownerService: "scriptarr-sage", kind: "reader-follow-delivery"}))) {
        if (job.payload.discordUserId !== user || job.result.phase !== "blocked" || job.result.messageId || !await liveMembership(job)) continue;
        await save(job.jobId, job.kind, job.payload, {phase: "pending", retryApprovedAt: now()}, job); retried++;
      }
      return {ok: true, retried};
    }),
    owns: async (user, id) => Boolean(await vault.getJob(subscriptionId(user, id))),
    hasStarted: async () => Boolean(await vault.getJob(CONTROL)),
    action: (user, id, action, requestId = "", expectedGeneration = "") => serial(`user:${user}`, async () => {
      if (!/^\d{1,25}$/.test(user || "")) throw fail(400, "A reader identity is required.");
      if (typeof id !== "string" || !/^[\w-]{1,150}$/.test(id)) throw fail(400, "A valid title is required.");
      if (typeof requestId !== "string" || requestId.length > 200) throw fail(400, "Invalid action identity.");
      const account = await vault.getUserByDiscordId(user);
      if (!account) throw fail(403, "A registered reader is required.");
      const receiptId = `reader_action_${hash([user, requestId])}`;
      const fingerprint = hash([id, action, expectedGeneration]);
      const old = requestId ? await vault.getJob(receiptId) : null;
      if (old && old.payload.fingerprint !== fingerprint) throw fail(409, "This action identity has different options.");
      if (old?.result.response) return old.result.response;
      if (expectedGeneration && (await vault.getJob(subscriptionId(user, id)))?.payload.generation !== expectedGeneration) throw fail(409, "This follow changed; use the current title-page controls.");
      const intentKey = `reader.action.${user}`;
      if (requestId) {
        if (old && (await vault.getSetting(intentKey))?.value !== requestId) throw fail(409, "This action is superseded or incomplete; use a new control.");
        if (!old) {
          await save(receiptId, "reader-action", {discordUserId: user, fingerprint}, {phase: "claimed"});
        }
      }
      if (!old) await vault.setSetting(intentKey, requestId || `web:${randomUUID()}`);
      const response = await mutate(user, id, action, account);
      if (requestId) await save(receiptId, "reader-action", {discordUserId: user, fingerprint}, {response}, old);
      return response;
    }),
    notificationAction: async (user, id, requestId) => {
      const delivery = await loadDelivery(id);
      if (delivery.payload.discordUserId !== user) throw fail(403, "This notification belongs to another reader.");
      return api.action(user, delivery.payload.event.titleId, "unfollow", requestId, delivery.payload.generation);
    },
    reaction: (user, input) => serial(`reaction:${user}:${input.messageId}:${input.emoji}`, async () => {
      const action = {"🔔": "follow", "🔕": "unfollow", "🔖": "save"}[input.emoji];
      const source = await vault.getJob(`portal_release_message_${input.messageId}`);
      if (!action || !source || source.payload.channelId !== input.channelId || source.payload.titleId !== input.titleId) throw fail(404, "Release control not found.");
      const id = `reader_reaction_${hash([user, input.messageId, input.emoji])}`, old = await vault.getJob(id);
      if (input.removed === true) {
        if (old) await save(id, "reader-reaction", old.payload, {...old.result, present: false}, old);
        return {ok: true}; // Removing an input never reverses the reader's explicit action.
      }
      let job = old;
      if (!old?.result.present) job = await save(id, "reader-reaction", {discordUserId: user, titleId: input.titleId},
        {present: true, requestId: `reaction:${randomUUID()}`}, old);
      const response = await api.action(user, input.titleId, action, job.result.requestId);
      return {ok: true, ...response};
    }),
    saved: async (user, {cursor = 0, pageSize = 20} = {}) => {
      const rows = array((await vault.getSetting(`moon.savedTitles.${user}`))?.value);
      const start = Math.max(0, Number(cursor) || 0), size = Math.min(50, Math.max(1, Number(pageSize) || 20));
      return {titles: rows.slice(start, start + size), total: rows.length,
        pageInfo: {hasMore: start + size < rows.length, nextCursor: String(start + size)}};
    },
    state: async (user, id) => {
      const membership = await vault.getJob(subscriptionId(user, id));
      const delivery=membership?.result.pending?.id?await vault.getJob(membership.result.pending.id):null;
      return {following: membership ? membership.payload.active : (await following(user)).some(row => row.titleId === id),
        dmEnabled:membership?.payload.dmEnabled!==false,dmStatus:delivery?.result.phase==="blocked"?"blocked":delivery?.result.phase==="ambiguous"?"ambiguous":"enabled",
        saved: array((await vault.getSetting(`moon.savedTitles.${user}`))?.value).some(row => row.titleId === id)};
    },
    prepare: () => serial("prepare", async () => {
      await started();
      const users = await vault.listUsers();
      if (!Array.isArray(users)) throw fail(503, "Reader identities are unavailable.");
      const accounts = new Map(users.map(user => [user.discordUserId, user]));
      // Migrate legacy follows by capturing current readiness; never replay old task completions.
      for (const user of users) {
        for (const entry of await following(user.discordUserId)) {
          if (!await vault.getJob(subscriptionId(user.discordUserId, entry.titleId))) {
            try {await api.action(user.discordUserId, entry.titleId, "follow");}
            catch (error) {
              if (error.status !== 404) throw error;
              await save(`reader_missing_${hash([user.discordUserId, entry.titleId])}`, "reader-follow-problem",
                {discordUserId: user.discordUserId, titleId: entry.titleId}, {problem: "Followed title is unavailable; baseline deferred."});
            }
          }
        }
      }
      const titles = new Map();
      for (const original of array(await vault.listJobs({ownerService: "scriptarr-sage", kind: "reader-follow"}))) {
        await serial(`user:${original.payload.discordUserId}`, async () => {
          let job = await vault.getJob(original.jobId);
          const account = accounts.get(job.payload.discordUserId);
          if (!account || account.createdAt !== job.payload.principalCreatedAt) {
            if (job.payload.active) job = await save(job.jobId, job.kind, {...job.payload, active: false, generation: randomUUID()},
              {...job.result, pending: null, problem: "Reader account was removed or replaced."}, job);
            if (account) await syncProjection(job);
            return;
          }
          await syncProjection(job);
          if (!job.payload.active || job.payload.dmEnabled===false || job.result.pending) return;
          const id = job.payload.titleId;
          if (!titles.has(id)) {
            try {titles.set(id, await title(id));}
            catch (error) {
              if (error.status !== 404) throw error;
              await save(job.jobId, job.kind, job.payload, {...job.result, problem: "Followed title is unavailable."}, job); return;
            }
          }
          const row = titles.get(id), ready = releaseReadyChapters(row), known = new Set(array(job.result.knownChapterIds));
          const fresh = ready.filter(c => !known.has(c.id));
          if (!fresh.length) return;
          const openedAt = job.result.windowOpenedAt || now();
          if (row.ingestStatus !== "ready" && clock() - Date.parse(openedAt) < 600000) {
            await save(job.jobId, job.kind, job.payload, {...job.result, windowOpenedAt: openedAt}, job); return;
          }
          const notificationId = `reader_dm_${hash([job.jobId, job.payload.generation, fresh.map(c => c.id).sort()])}`;
          const event = {...buildReleaseFeedEvent({title: row, chapters: fresh, kind: "chapters", channelId: "", publicBaseUrl: config.publicBaseUrl}),
            id: notificationId, discordUserId: job.payload.discordUserId, generation: job.payload.generation};
          // Freeze the outbox before materialization so interrupted writes cannot change its chapter set.
          job = await save(job.jobId, job.kind, job.payload, {...job.result, problem: "", pending: event, windowOpenedAt: ""}, job);
        });
      }
      for (const job of array(await vault.listJobs({ownerService: "scriptarr-sage", kind: "reader-follow"}))) {
        const event = job.result.pending;
        if (job.payload.active && event && !await vault.getJob(event.id)) {
          await save(event.id, "reader-follow-delivery", {discordUserId: job.payload.discordUserId, subscriptionId: job.jobId,
            generation: job.payload.generation, event}, {phase: "pending"});
        }
      }
      return {ok: true};
    }),
    list: async () => {
      const result = [];
      for (const job of array(await vault.listJobs({ownerService: "scriptarr-sage", kind: "reader-follow-delivery"}))) {
        if (!["acknowledged", "blocked"].includes(job.result.phase) && await liveMembership(job)) {
          result.push({...job.payload.event, delivery: {...job.result, updatedAt: job.updatedAt}});
        }
      }
      const uncertain = row => row.delivery.phase === "ambiguous" || row.delivery.phase === "sending"
        && clock() - Date.parse(row.delivery.attemptedAt) >= 120000;
      const byAge = (a, b) => String(a.delivery.updatedAt || "").localeCompare(String(b.delivery.updatedAt || ""));
      const ambiguous = result.filter(uncertain).sort(byAge), sendable = result.filter(row => !uncertain(row));
      const ready = sendable.slice(0, ambiguous.length ? 40 : 50);
      return [...ready, ...ambiguous.slice(0, 50 - ready.length)];
    },
    begin: id => serial(id, async () => {
      const job = await loadDelivery(id);
      if (!await liveMembership(job)) throw fail(409, "This subscription changed.");
      let result = job.result;
      if (result.phase === "pending") result = {phase: "sending", nonce: hash(id).slice(0, 25), attemptedAt: now()};
      else if (result.phase === "sending" && clock() - Date.parse(result.attemptedAt) >= 120000) result = {...result, phase: "ambiguous"};
      await save(id, job.kind, job.payload, result, job);
      return result;
    }),
    record: (id, receipt) => serial(id, async () => {
      const job = await loadDelivery(id);
      if (!/^[0-9]{1,25}$/.test(receipt.messageId || "") || !/^[0-9]{1,25}$/.test(receipt.channelId || "")) throw fail(400, "A Discord receipt is required.");
      if (job.result.messageId && (job.result.messageId !== receipt.messageId || job.result.channelId !== receipt.channelId)) throw fail(409, "A different message is already recorded.");
      if (!["sending", "ambiguous", "sent", "acknowledged"].includes(job.result.phase)) throw fail(409, "Delivery must be claimed first.");
      const result = {...job.result, ...receipt, phase: job.result.phase === "acknowledged" ? "acknowledged" : "sent"};
      await save(id, job.kind, job.payload, result, job); return result;
    }),
    acknowledge: async id => {
      const owner = (await loadDelivery(id)).payload.discordUserId;
      return serial(`user:${owner}`, () => serial(id, async () => {
        const delivery = await loadDelivery(id);
        if (!["sent", "acknowledged"].includes(delivery.result.phase) || !delivery.result.messageId) throw fail(409, "Record the accepted message first.");
        const sub = await liveMembership(delivery);
        if (sub?.result.pending?.id === id) await save(sub.jobId, sub.kind, sub.payload, {...sub.result, pending: null,
          knownChapterIds: [...new Set([...array(sub.result.knownChapterIds), ...delivery.payload.event.chapters.map(c => c.id)])]}, sub);
        await save(id, delivery.kind, delivery.payload, {...delivery.result, phase: "acknowledged", acknowledgedAt: now()}, delivery);
        return {ok: true};
      }));
    },
    block: id => serial(id, async () => {
      const job = await loadDelivery(id);
      if (job.result.messageId) throw fail(409, "An accepted delivery cannot be blocked.");
      await save(id, job.kind, job.payload, {...job.result, phase: "blocked", reason: "Discord DMs are unavailable for this recipient."}, job);
      return {ok: true};
    })
  };
  instances.set(vault, api);
  return api;
};
