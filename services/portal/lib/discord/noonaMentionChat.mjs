import {sendNoonaCards, clearNoonaCardNotes} from "./noonaCards.mjs";
import {editPublicAiReply, queueStatusText, sendPublicAiReply} from "./aiChatMessages.mjs";
import {createAiResponseQueue, isAiResponseQueueCancelError} from "./aiResponseQueue.mjs";
import {normalizeString} from "./utils.mjs";
import {createOperationalChatHandler} from "./operationalChat.mjs";

const defaultNoonaAiQueue = createAiResponseQueue();

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const escapeRegExp = (value) => normalizeString(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const resolveGuildId = (message) =>
  normalizeString(message?.guildId || message?.guild?.id || (message?.inGuild?.() ? message?.guildId : ""));

const resolveBotUserId = (message, getBotUserId) =>
  normalizeString(getBotUserId?.() || message?.client?.user?.id || "");

const normalizeBotUserIds = (value) => normalizeArray(value).map((entry) => normalizeString(entry)).filter(Boolean);

const hasMention = (message, botUserId) => {
  if (!botUserId) {
    return false;
  }
  const users = message?.mentions?.users;
  if (typeof users?.has === "function" && users.has(botUserId)) {
    return true;
  }
  if (typeof message?.mentions?.has === "function") {
    try {
      if (message.mentions.has(botUserId)) {
        return true;
      }
    } catch {
      // Fake Discord.js shims may only support the users collection.
    }
  }
  return new RegExp(`<@!?${escapeRegExp(botUserId)}>`).test(normalizeString(message?.content));
};

const stripMentions = (content, botUserIds) => normalizeBotUserIds(botUserIds).reduce(
  (current, botUserId) => current.replace(new RegExp(`<@!?${escapeRegExp(botUserId)}>`, "g"), ""),
  normalizeString(content)
).replace(/\s+/g, " ").trim().replace(/^(?:and|,|&|\+)\s+/i, "").trim();

const classifyChatFailure = (message) => {
  const text = normalizeString(message).toLowerCase();
  if (/timed out|timeout|aborted|fetch failed|network|econn|socket/.test(text)) {
    return "sage-timeout";
  }
  return "sage-error";
};

const buildUserPayload = (author = {}, member = {}) => ({
  discordUserId: normalizeString(author.id),
  username: normalizeString(author.username || member.displayName || author.globalName, "Discord Reader"),
  globalName: normalizeString(author.globalName),
  displayName: normalizeString(member.displayName || author.globalName || author.username),
  roleIds: [...(member.roles?.cache?.keys?.() || member._roles || [])],
  avatarUrl: typeof author.displayAvatarURL === "function" ? normalizeString(author.displayAvatarURL()) : normalizeString(author.avatarUrl)
});

/**
 * Create Portal's public Noona mention handler for guild messages.
 *
 * @param {{
 *   getSettings: () => Record<string, unknown>,
 *   getBotUserId?: () => string,
 *   sage: {noonaChat?: Function},
 *   roleManager?: {checkAccess: Function},
 *   logger?: {warn?: Function, error?: Function},
 *   onRuntimeEvent?: Function,
 *   onReviewCandidate?: Function,
 *   onPeerMentionFollowup?: Function,
 *   getPeerBotUserIds?: () => string[],
 *   isPeerMentionAllowed?: (input: {message: any, guildId: string, channelId: string, peerBotUserIds: string[]}) => boolean,
 *   allowBotAuthoredMessage?: (message: any) => boolean,
 *   preparePrompt?: (input: {prompt: string, message: any}) => string,
 *   aiQueue?: ReturnType<typeof createAiResponseQueue>
 * }} options
 * @returns {(message: any) => Promise<boolean>}
 */
export const createNoonaMentionHandler = ({
  getSettings,
  getBotUserId,
  sage,
  logger,
  onRuntimeEvent,
  onReviewCandidate,
  onPeerMentionFollowup,
  getPeerBotUserIds,
  isPeerMentionAllowed,
  allowBotAuthoredMessage,
  preparePrompt,
  companion,
  publicBaseUrl = "",
  aiQueue = defaultNoonaAiQueue
}) => {
  const followups=new Map(),bursts=new Map(),seen=new Map();
  const operationalChat = createOperationalChatHandler({getSettings, sage, persona: "Noona", onRuntimeEvent});
  return async (message, {operationsOnly = false} = {}) => {
  if (operationsOnly && message?.author?.bot) return false;
  const settings = getSettings?.() || {};
  const noonaChat = settings.noonaChat || {};
  const guildId = resolveGuildId(message);
  const botUserId = resolveBotUserId(message, getBotUserId);
  const peerBotUserIds = normalizeBotUserIds(getPeerBotUserIds?.());
  const peerBotMentioned = peerBotUserIds.some((peerBotUserId) => hasMention(message, peerBotUserId));
  const botAuthoredAllowed = message?.author?.bot && allowBotAuthoredMessage?.(message) === true;

  let repliesToBot = false;
  if (message.reference?.messageId && !message.author?.bot) {
    try {const referenced = await message.fetchReference?.(); repliesToBot = referenced?.author?.id === botUserId;} catch { /* Missing references do not broaden access. */ }
  }
  const pilot=companion?.policy?.(message);
  const key=[guildId,message.channelId,message.author?.id].join(":");
  for(const [id,until] of followups)if(until<Date.now())followups.delete(id);
  const followup=pilot&&followups.has(key)&&!message.reference&&!peerBotMentioned&&!message.mentions?.users?.size;
  const activeChannel = companion?.active?.(message) || (noonaChat.activeChannelIds || []).includes(message.channelId) || (noonaChat.activeChannelIds || []).includes(message.channel?.parentId);
  if (!guildId || (message?.author?.bot && !botAuthoredAllowed) || noonaChat.enabled !== true || !hasMention(message, botUserId) && !repliesToBot && !activeChannel && !followup) {
    return false;
  }

  const configuredGuildId = normalizeString(settings.guildId);
  if (configuredGuildId && guildId !== configuredGuildId) {
    return false;
  }

  const allowedChannelIds = normalizeArray(noonaChat.allowedChannelIds).map((entry) => normalizeString(entry)).filter(Boolean);
  const channelId = normalizeString(message?.channelId || message?.channel?.id);
  const noonaChannelAllowed = !allowedChannelIds.length || allowedChannelIds.includes(channelId) || allowedChannelIds.includes(message.channel?.parentId);
  const peerChannelAllowed = peerBotMentioned && isPeerMentionAllowed?.({message, guildId, channelId, peerBotUserIds}) === true;

  const strippedPrompt = stripMentions(message?.content, [botUserId, ...peerBotUserIds]);
  let prompt = normalizeString(preparePrompt?.({prompt: strippedPrompt, message}) ?? strippedPrompt);
  if (!prompt) {
    return false;
  }
  if (await operationalChat(message, prompt)) return true;
  if (operationsOnly) return false;
  if (!noonaChannelAllowed && !peerChannelAllowed) return false;
  const ambient=Boolean(pilot&&activeChannel&&!repliesToBot&&!hasMention(message,botUserId)&&!followup);
  if(pilot&&!message.author.bot){
    for(const [id,until] of seen)if(until<Date.now()||seen.size>1500)seen.delete(id);
    if(seen.has(message.id))return true;
    seen.set(message.id,Date.now()+300000);
    const pending=bursts.get(key);
    if(pending){pending.push(prompt);return true;}
    const batch=[prompt];bursts.set(key,batch);
    await new Promise(resolve=>setTimeout(resolve,950));
    bursts.delete(key);
    prompt=batch.slice(0,5).join("\n").slice(0,1600);
  }
  const userId = normalizeString(message?.author?.id);

  const buildCandidate = ({
    reply,
    replies,
    response,
    noonaOk,
    reason = ""
  }) => ({
    message,
    prompt,
    reply,
    replyMessageId: normalizeString(replies?.[0]?.id),
    guildId,
    channelId,
    messageId: normalizeString(message?.id),
    user: buildUserPayload(message?.author, message?.member),
    oracle: response?.payload?.oracle || null,
    noonaOk,
    noonaErrorReason: reason
  });

  const runReview = async (candidate, {awaitReview = false} = {}) => {
    if (typeof onReviewCandidate !== "function") {
      return;
    }
    const review = Promise.resolve(onReviewCandidate(candidate)).catch((error) => {
      logger?.warn?.("Portal Appa review callback failed.", {error});
      onRuntimeEvent?.({
        type: "appa-review",
        at: new Date().toISOString(),
        error: error instanceof Error ? error.message : String(error)
      });
    });
    if (awaitReview) {
      await review;
    }
  };

  const runPeerFollowup = async (candidate) => {
    if (!peerBotMentioned || typeof onPeerMentionFollowup !== "function") {
      return;
    }
    try {
      await onPeerMentionFollowup(candidate);
    } catch (error) {
      logger?.warn?.("Portal peer mention follow-up failed.", {error});
      onRuntimeEvent?.({
        type: "appa-chat-error",
        at: new Date().toISOString(),
        authorId: userId,
        channelId,
        reason: "noona-led-followup-failed",
        message: "noona-led-followup-failed"
      });
    }
  };

  let placeholder = null;
  try {
    let typing;
    const response = await aiQueue.run(async ({signal}) => {
      if(pilot)typing=setInterval(()=>message.channel.sendTyping().catch(()=>{}),8000);
      await message?.channel?.sendTyping?.();
      const member = message.guild?.members?.fetch ? await message.guild.members.fetch({user: message.author.id, force: true}) : message.member;
      return sage.noonaChat?.({
        message: prompt, ambient,
        rawMessage: normalizeString(message?.content),
        guildId,
        channelId,
        parentChannelId: normalizeString(message.channel?.parentId),
        messageId: normalizeString(message?.id),
        user: buildUserPayload(message?.author, member),
        memoryEnabled: noonaChat.memoryEnabled !== false,
        proposalMode: normalizeString(noonaChat.proposalMode, "conservative")
      }, {signal});
    }, {
      onQueued: async ({ahead}) => {
        if(pilot)return;
        [placeholder] = await sendPublicAiReply(message, queueStatusText(ahead), {
          userId,
          fallback: "Thinking..."
        });
      },
      onStart: async ({ahead}) => {
        if (!pilot && ahead > 0) {
          [placeholder] = await editPublicAiReply({
            message,
            placeholder,
            content: "Thinking...",
            userId,
            fallback: "Thinking..."
          });
        }
      }
    }).finally(()=>clearInterval(typing));
    const payload = response?.payload || {};
    if(payload.quiet || ambient && !response?.ok){
      if(payload.react)await message.react?.("💛").catch(()=>{});
      return true;
    }
    const permissionDenied = response?.status === 403 || payload.status === 403;
    const reply = payload.reply || (response?.ok
      ? "Noona is here."
      : permissionDenied
        ? "You do not have Noona chat access yet. Ask an admin to update your Scriptarr user groups."
        : "Noona is having trouble reaching her brain right now. Try me again soon.");
    const replies = await editPublicAiReply({
      message,
      placeholder,
      content: reply,
      userId,
      fallback: "Noona is here, but she could not find the words that time."
    });
    if(pilot&&response?.ok)followups.set(key,Date.now()+90000);
    if(payload.confirmation)await companion?.buttons?.(replies[0],payload.confirmation);
    if (payload.action === "forget-user") clearNoonaCardNotes(userId);
    if (payload.recommendations || payload.privateNotes) await sendNoonaCards({message, recommendations: payload.recommendations, privateNotes: payload.privateNotes, publicBaseUrl, sage});
    if (replies?.placeholderEditFailed) {
      onRuntimeEvent?.({
        type: "noona-chat-delivery-degraded",
        at: new Date().toISOString(),
        authorId: userId,
        channelId,
        reason: "placeholder-edit-failed",
        message: replies.placeholderEditError || ""
      });
    }
    onRuntimeEvent?.({
      type: response?.ok ? "noona-chat-handled" : "noona-chat-error",
      at: new Date().toISOString(),
      authorId: userId,
      channelId,
      message: response?.ok ? "" : permissionDenied ? "permission-denied" : "sage-error",
      degraded: payload.oracle?.degraded === true,
      degradedReason: payload.oracle?.degraded === true ? "oracle.degraded" : ""
    });
    const candidate = buildCandidate({
      reply,
      replies,
      response,
      noonaOk: response?.ok === true,
      reason: response?.ok ? "" : permissionDenied ? "permission-denied" : "sage-error"
    });
    if (response?.ok || peerBotMentioned) {
      await runReview(candidate, {awaitReview: peerBotMentioned});
    }
    await runPeerFollowup(candidate);
    return true;
  } catch (error) {
    if (isAiResponseQueueCancelError(error)) {
      return true;
    }
    const messageText = error instanceof Error ? error.message : String(error);
    const reason = classifyChatFailure(messageText);
    logger?.warn?.("Portal Noona mention chat failed.", {error});
    onRuntimeEvent?.({
      type: "noona-chat-error",
      at: new Date().toISOString(),
      authorId: userId,
      channelId,
      reason,
      message: reason
    });
    try {
      const replies = await editPublicAiReply({
        message,
        placeholder,
        content: "Noona is having trouble reaching her brain right now. Try me again soon.",
        userId,
        fallback: "Noona is having trouble reaching her brain right now. Try me again soon."
      });
      if (replies?.placeholderEditFailed) {
        onRuntimeEvent?.({
          type: "noona-chat-delivery-degraded",
          at: new Date().toISOString(),
          authorId: userId,
          channelId,
          reason: "placeholder-edit-failed",
          message: replies.placeholderEditError || ""
        });
      }
      const candidate = buildCandidate({
        reply: "Noona is having trouble reaching her brain right now. Try me again soon.",
        replies,
        response: null,
        noonaOk: false,
        reason
      });
      await runReview(candidate, {awaitReview: peerBotMentioned});
      await runPeerFollowup(candidate);
    } catch (deliveryError) {
      logger?.warn?.("Portal Noona mention chat could not post a public failure reply.", {error: deliveryError});
      await runPeerFollowup(buildCandidate({
        reply: "Noona is having trouble reaching her brain right now. Try me again soon.",
        replies: [],
        response: null,
        noonaOk: false,
        reason
      }));
    }
    return true;
  }
  };
};

export default createNoonaMentionHandler;
