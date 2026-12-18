/** @file Deterministic, private Discord request cards. Never append generated chat text. */
import {createHash} from "node:crypto";

const copy = new Map([
  ["completed", [0x36b37e, "🎉 Your request is ready!", "I’ve added your request to the library. Enjoy reading! ✨"]],
  ["ready", [0x36b37e, "📚 Your title is available", "The title you were waiting for is ready to read."]],
  ["approved", [0x36b37e, "✅ Your request was approved", "I’ll let you know when it’s ready to read."]],
  ["blocked", [0x488fea, "🔔 You’re on the waitlist", "Someone already requested this title. I’ll let you know when it’s ready."]],
  ["source-found", [0x9365ef, "🔍 Your title is back in review", "I found a match and sent it to the team for review."]],
  ["denied", [0xe05555, "Request declined", "The team couldn’t approve this request."]],
  ["expired", [0xf0ad40, "Request expired", "We couldn’t find a match in 90 days. You can request it again."]]
]);

const eventType = row => {
  const type = String(row.decisionType || row.eventType || row.notificationType || row.type || row.status || "completed").toLowerCase();
  if (type === "queued" || type === "downloading") return "approved";
  if (type === "rejected") return "denied";
  return type === "source_found" ? "source-found" : type;
};

const clean = (value, limit) => typeof value === "string" ? value
  .replace(/\b(?:context|requestId|notificationId|taskId)\s*[:=][\s\S]*$/i, "")
  .replace(/(?:https?:\/\/|www\.)\S+|<[^>]*>|@(?:everyone|here)\b/gi, "")
  .replace(/[\u0000-\u001f\s]+/g, " ").trim().slice(0, limit) : "";

const noteFor = (row, event) => {
  if (!["approved", "denied", "expired"].includes(event)) return "";
  const note = clean(row.moderatorNote || row.note || row.comment, 350);
  if (/\b(?:moon admin|sage|vault|raven|portal|localai|warden|oracle|weebcentral|mangadex|mangapill|mangaread|manhuaplus|webtoons?)\b|[{}]|^approved[.!]?$/i.test(note)) return "";
  return note.replace(/([\\*_~`|[\]])/g, "\\$1");
};

const baseFor = value => {
  try {
    const url = new URL(value);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.origin;
  } catch { /* An unconfigured site can still send a text-only card. */ }
  return "";
};

const artworkFor = async (row, sage) => {
  if (row.titleId && sage?.getNoonaArtwork) {
    try {
      const art = await sage.getNoonaArtwork(row.titleId);
      const ext = {"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp"}[art?.contentType];
      if (ext && art.buffer?.length) {
        const name = "cover." + ext;
        return {url: "attachment://" + name, files: [{name, attachment: art.buffer}]};
      }
    } catch { /* A missing cover must not block delivery. */ }
    return {};
  }
  try {
    const url = new URL(row.coverUrl);
    if (url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
      && url.href.length < 1500 && /\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return {url: url.href};
  } catch { /* Optional artwork. */ }
  return {};
};

/** Render a single status card, with only the actions that are available.
 * @param {object} row Broker notification.
 * @param {object} options Site settings and broker client.
 * @returns {Promise<object>} Discord message payload.
 */
export const requestCard = async (row, {publicBaseUrl, getBrandName, sage}) => {
  const event = eventType(row);
  const [color, name, sentence] = copy.get(event);
  const ready = event === "ready" || event === "completed";
  const base = baseFor(publicBaseUrl);
  const requests = base && base + "/myrequests";
  const titleLink = ready && base && row.titleUrl?.startsWith(base + "/title/") &&
    /^\/title\/[a-z0-9-]+\/[\w-]+$/i.test(row.titleUrl.slice(base.length)) ? row.titleUrl : "";
  const buttons = [];
  const button = (label, url) => buttons.push({type: 2, style: 5, label, url});
  const count = row.readyChapterCount;
  const readable = ready && Number.isSafeInteger(count) && count > 0;
  const target = row.readerTarget;
  if (titleLink && readable && ["first", "continue", "next-unread"].includes(target?.kind)
    && target.chapterId && !/^\.{1,2}$/.test(target.chapterId)) {
    const url = titleLink.replace("/title/", "/reader/") + "/" + encodeURIComponent(target.chapterId);
    if (url.length <= 512) button(target.kind === "first" ? "Start reading" : "Continue reading", url);
  }
  if (titleLink) button("Open title", titleLink);
  if (requests) button("My requests", requests);
  const type = new Map([["manga","Manga"], ["manhwa","Manhwa"], ["manhua","Manhua"], ["oel","OEL"], ["webtoon","Webtoon"]]).get(row.libraryTypeSlug);
  const detail = [type, readable && count + (count === 1 ? " chapter available" : " chapters available")].filter(Boolean).join(" · ");
  const art = await artworkFor(row, sage);
  const note = noteFor(row, event);
  return {
    allowedMentions: {parse: [], repliedUser: false},
    embeds: [{
      color, author: {name}, title: clean(row.titleName || row.title, 250) || "Your request",
      ...(titleLink || requests ? {url: titleLink || requests} : {}),
      description: [sentence, detail && "📚 " + detail].filter(Boolean).join("\n\n"),
      ...(note ? {fields: [{name: "Moderator note", value: note}]} : {}),
      ...(art.url ? {thumbnail: {url: art.url}} : {}),
      footer: {text: (clean(getBrandName?.(), 100) || "Scriptarr") + " • Noona"}
    }],
    ...(art.files ? {files: art.files} : {}),
    ...(buttons.length ? {components: [{type: 1, components: buttons}]} : {})
  };
};

/** Claim before sending. After an ambiguous failure recover the original message only.
 * @param {object} options Broker, Discord, site and poll lifetime.
 * @returns {Promise<void>} Poll completion.
 */
export const deliverRequestCards = async options => {
  const {sage, discord, logger, shouldContinue} = options;
  const response = await sage?.listRequestNotifications?.();
  if (!response?.ok) return;
  const seen = new Set();
  for (const row of response.payload?.notifications || []) {
    if (!shouldContinue()) return;
    const event = eventType(row);
    const id = row.id || (row.requestId && row.requestId + ":" + event);
    const user = row.discordUserId;
    if (!id || !user || seen.has(id) || !copy.has(event) || (event === "approved" && row.status === "completed")) continue;
    seen.add(id);
    try {
      const payload = await requestCard(row, options);
      if (!shouldContinue()) return;
      const nonce = createHash("sha256").update("request:" + id + ":" + user).digest("hex").slice(0, 24);
      const claim = await sage.requestDelivery(id, {phase: "claim", discordUserId: user});
      if (!claim?.ok) throw new Error("Request DM claim failed");
      const {action, attemptedAt} = claim.payload;
      let message;
      if (action === "reconcile") {
        message = await discord.reconcileDirectMessage(user, {nonce, attemptedAt, payload});
        if (!message) {
          logger?.warn?.("Request DM outcome uncertain. Holding for reconciliation.");
          continue;
        }
      } else if (action === "send") {
        try {
          message = await discord.sendDirectMessage(user, {...payload, nonce, enforceNonce: true});
        } catch (error) {
          const blocked = Number(error?.code || error?.rawError?.code) === 50007;
          if (blocked || [400, 401, 403, 404, 429].includes(error?.status)) {
            await sage.requestDelivery(id, {phase: "rejected", attemptedAt, blocked});
          }
          throw error;
        }
      } else continue;
      if (!message?.id) throw new Error("Missing Discord receipt");
      const receipt = await sage.acknowledgeRequestNotification(id, {messageId: message.id, channelId: message.channelId});
      if (!receipt?.ok) throw new Error("Request DM receipt pending");
    } catch {
      logger?.warn?.("Request DM pending. Will check delivery on the next poll.");
    }
  }
};
