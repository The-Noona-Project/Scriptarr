/** @file Deterministic, source-backed Discord title cards and compact chapter updates. */
import {chapterAnnouncement} from "./chapterAnnouncement.mjs";
const text = value => typeof value === "string" ? value.trim() : "";
const truncate = (value, limit) => value.length > limit ? value.slice(0, limit - 1).trimEnd() + "…" : value;
const escape = value => text(value).replace(/([\\*_`~|\[\]])/g, "\\$1").replace(/@/g, "＠");
const safeUrl = value => {try {const url = new URL(value); return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";} catch {return "";}};

/** Strip provider appendices and markup without generating new synopsis facts.
 * @param {string} value Provider synopsis.
 * @returns {string} Compact readable synopsis.
 */
export const releaseSynopsis = value => truncate(text(value).split(/\n\s*(?:_{3,}|-{3,}|\*{0,2}(?:Links|Notes?)\s*:\*{0,2})/i)[0]
  .replace(/<br\s*\/?\s*>/gi, "\n").replace(/<[^>]*>/g, "").replace(/!\[[^\]]*\]\([^)]*\)/g, "")
  .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/https?:\/\/[^\s<>"')]+/gi, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\n{3,}/g, "\n\n").replace(/@/g, "＠").trim(), 900);

/** Render canonical notification facts once, with useful reader links and no AI appendix.
 * @param {object} event Durable release event.
 * @param {string} brand Configured public site name.
 * @returns {object} Discord message payload.
 */
export const buildReleaseCard = (event, brand = "Scriptarr") => {
  const announcement = chapterAnnouncement(Array.isArray(event.chapters) ? event.chapters : []);
  const titleUrl = safeUrl(event.titleUrl), readerUrl = announcement.firstReaderUrl || safeUrl(event.readerUrl);
  const type = truncate(text(event.libraryTypeLabel), 60), siteName = truncate(text(brand), 80), title = truncate(escape(event.titleName), 230);
  const actions = [{label: "Open title", url: titleUrl}, {label: event.kind === "title" ? "Start reading" : "Read new chapters", url: readerUrl}]
    .filter(action => action.url).map(action => ({type: 2, style: 5, ...action}));
  if (event.readerActionsEnabled && event.titleId && `reader:follow:${event.titleId}`.length <= 100) {
    actions.push({type: 2, style: 1, label: "Follow", emoji: {name: "🔔"}, custom_id: `reader:follow:${event.titleId}`});
  }
  const roleId = /^\d{1,25}$/.test(event.notificationRoleId || "") ? event.notificationRoleId : "";
  const allowedMentions = {parse: [], roles: roleId ? [roleId] : []};
  const ping = roleId ? `<@&${roleId}> ` : "";
  const search = query => {
    if (!titleUrl) return "";
    const url = new URL("/library", titleUrl); url.searchParams.set("type", event.libraryTypeSlug || "manga");
    if (query) url.searchParams.set("q", query);
    return url.href;
  };
  const linked = (label, url, limit = 1024) => {
    const plain = truncate(escape(label), limit), value = url ? `[${plain}](${url})` : plain;
    return value.length <= limit ? value : plain;
  };
  if (event.kind === "chapters") {
    const total = Math.max(Number(event.chapterCount) || 0, announcement.count);
    return {content: `${ping}📖 ${announcement.count} new chapter${announcement.count === 1 ? "" : "s"} ready`, allowedMentions, embeds: [{title: `${announcement.count} new chapter${announcement.count === 1 ? "" : "s"} · ${title}`, url: titleUrl || undefined,
      description: announcement.text, color: 0x8b5cf6,
      fields: [{name: "Total ready to read", value: `${total} chapter${total === 1 ? "" : "s"}`, inline: true}],
      footer: {text: `${type} • ${siteName} • Noona`}}], components: actions.length ? [{type: 1, components: actions}] : []};
  }
  const seenTags = new Set();
  const tags = (event.tags || []).filter(t => {
    const key = text(t).normalize("NFKC").toLowerCase();
    if (!key || seenTags.has(key)) return false;
    seenTags.add(key); return true;
  }).map(text);
  const visibleTags = [];
  for (const tag of tags.slice(0, 8)) {
    const next = [...visibleTags, linked(tag, search(tag))];
    if (next.join(" • ").length > 850) break;
    visibleTags.push(next.at(-1));
  }
  const tagLine = visibleTags.join(" • ");
  const chapterCount = Number(event.chapterCount) || announcement.count;
  const fields = [
    {name: "Library", value: linked(type || "Library", search()), inline: true},
    event.author ? {name: "Author", value: linked(truncate(event.author, 120), search(event.author)), inline: true} : null,
    {name: "Ready to read", value: `${chapterCount} chapter${chapterCount === 1 ? "" : "s"}`, inline: true},
    announcement.count ? {name: "Chapters available", value: announcement.text} : null,
    tagLine ? {name: "Tags", value: tagLine + (tags.length > visibleTags.length ? ` • ${linked(`+${tags.length - visibleTags.length} more`, titleUrl, 1021 - tagLine.length)}` : "")} : null,
    event.guildId && event.notificationRoleChannelId ? {name: "Alerts", value: `[Choose notification roles](https://discord.com/channels/${event.guildId}/${event.notificationRoleChannelId})`, inline: true} : null
  ].filter(Boolean);
  return {content: `${ping}✨ New title added · ${type || "Library"} · ${chapterCount} chapter${chapterCount === 1 ? "" : "s"} ready\n${truncate(releaseSynopsis(event.summary), 500) || "A synopsis is not available yet."}`,
    allowedMentions, embeds: [{title, url: titleUrl || undefined, color: 0x8b5cf6,
    image: event.artUrl ? {url: event.artUrl} : undefined, fields,
    footer: {text: event.readerActionsEnabled ? `${siteName} • 🔔 Follow · 🔕 Unfollow · 🔖 Save for later` : `New ${type || "title"} • ${siteName} • Noona`}}], components: actions.length ? [{type: 1, components: actions}] : []};
};
