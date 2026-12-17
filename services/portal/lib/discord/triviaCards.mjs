/** @file One durable Discord card per round, retried by receipt and stable nonce. */
import {createHash} from "node:crypto";
import {createTriviaArtwork} from "./triviaArtwork.mjs";

const checked = value => {if (!value?.ok || value.payload?.ok === false) throw new Error(value?.payload?.error || "Trivia receipt unavailable."); return value.payload;};

function openingRole(round, channelId, settings) {
  if (round.status !== "open" || channelId !== round.channelId) return "";
  const routes = settings.gameAlerts;
  if (!routes) return settings.gameChannels ? "" : round.alertRoleId || settings.alertRoleId || "";
  const route = Object.hasOwn(routes, round.mode) && routes[round.mode];
  if (!route || route.channel !== channelId || !/^\d{17,20}$/.test(route.role) ||
    route.role === settings.alertRoleId || (round.alertRoleId && round.alertRoleId !== route.role)) return "";
  const matches = Object.values(routes).filter(r => r.role === route.role || r.channel === channelId);
  return matches.length === 1 ? route.role : "";
}

/** Render a title-safe round card; private answer data never reaches an open card.
 * @param {object} round Public round projection.
 * @param {object|null} art Prepared artwork.
 * @returns {object} Discord payload.
 */
export const triviaCard = (round, art = null) => {
  const open = round.status === "open";
  const hints = round.hintsPosted?.length || 0;
  const description = open ? round.mode === "cover" ? "Guess the title from the cover. The picture gets clearer with each hint."
    : round.prompt?.slice(0, 1600) || "Guess the title." : `**${round.title}**\n${round.status === "won" ? `<@${round.winnerDiscordUserId}> wins **${round.score?.xp || 0} XP**!` : round.status === "cancelled" ? "Round cancelled. No XP awarded." : "Time’s up! No XP awarded."}`;
  const embed = {title: `Noona Trivia · ${open ? round.mode === "choice" ? "Choose a title" : round.mode === "cover" ? "Cover mystery" : "Summary mystery" : "Answer revealed"}`, color: open ? 0x9165ef : 0x56b89a,
    description: `${description}${open ? `\n\nFirst correct answer wins. ${round.mode === "choice" ? "One choice per player." : "Five seconds between guesses."}\nEnds <t:${Math.floor(Date.parse(round.expiresAt) / 1000)}:R>${hints ? `\nHint ${hints}: ${round.hintText || round.libraryTypeSlug}` : ""}` : ""}`,
    footer: {text: `Noona · ${round.id}`}};
  if (!open && round.moonTitleUrl) embed.url = round.moonTitleUrl;
  const image = art && (!open || round.mode === "cover") ? open ? art.clues[Math.min(2, hints)] : art.full : null;
  if (image) embed.image = {url: "attachment://mystery.webp"};
  const controls = open && round.mode === "choice" ? [{type: 1, components: round.choices.map(c => ({type: 2, style: 2, label: c.label.slice(0, 80), custom_id: `trivia-choice:${round.id}:${c.key}`}))}]
    : !open && round.moonTitleUrl ? [{type: 1, components: [
      {type: 2, style: 5, label: "Start reading", url: round.moonTitleUrl},
      {type: 2, style: 2, label: "Follow title", custom_id: `reader:follow:${round.titleId}`}]}] : [];
  return {content: "", embeds: [embed], components: controls, allowedMentions: {parse: []}, attachments: [], ...(image ? {files: [{attachment: image, name: "mystery.webp"}]} : {})};
};

/** Own receipt retries and edits for all trivia cards in one Portal runtime.
 * @param {object} options Broker, Discord connection and logger.
 * @returns {Function} Idempotent round-card synchronizer.
 */
export const createTriviaCards = ({sage, discord, logger, getSettings}) => {
  const artwork = createTriviaArtwork(sage), gates = new Map();
  const sync = async (initial, settings) => {
    if (!initial?.id || !initial.channelId) return;
    let round = initial, art = null;
    if (sage.getTriviaState) {
      const current = checked(await sage.getTriviaState());
      round = current.rounds?.find(r => r.id === initial.id) || current.activeRound?.id === initial.id && current.activeRound || initial;
    }
    if (!round?.id || !round.channelId) return; // Legacy rounds never produce old timeout spam.
    // Re-read the same community policy used by #roles, even for manual starts and timer retries.
    const current = () => getSettings?.()?.trivia || settings;
    const plannedKey = `${round.status}:${round.hintsPosted?.join(",") || ""}:${round.mode}`;
    if (round.status !== "open" && round.delivery?.renderedKey === plannedKey) return;
    if (round.mode === "cover" || round.status !== "open") {
      try {
        art = await artwork(round);
        if (!round.artwork) round = checked(await sage.updateTriviaRound(round.id, {artwork: {hash: art.hash, recipe: art.recipe}})).round;
      } catch (error) {
        if (round.status === "open" && (current().gameAlerts || round.alertRoleId || round.delivery?.messageId || round.delivery?.attemptedAt)) {
          checked(await sage.updateTriviaRound(round.id, {cancel: true, delivery: {problem: "Published artwork could not be restored; no XP awarded."}}));
          logger?.warn?.("Trivia artwork restoration requires attention.", {roundId: round.id}); return;
        }
        if (round.status === "open") round = checked(await sage.updateTriviaRound(round.id, {mode: "summary"})).round;
      }
    }
    const payload = triviaCard(round, art);
    const key = `${round.status}:${round.hintsPosted?.join(",") || ""}:${round.mode}`;
    if (round.delivery?.renderedKey === key) return;
    const channelId = round.delivery?.channelId || round.channelId;
    let message;
    if (round.delivery?.messageId) message = await discord.fetchChannelMessage(channelId, round.delivery.messageId);
    else {
      const nonce = createHash("sha256").update(`trivia:${round.id}`).digest("hex").slice(0, 25);
      let attemptedAt = round.delivery?.attemptedAt;
      if (attemptedAt) {
        message = await discord.reconcileChannelMessage(channelId, {nonce, attemptedAt, payload, marker: `Noona · ${round.id}`});
        if (!message && Date.now() - Date.parse(attemptedAt) >= 120000) {
          checked(await sage.updateTriviaRound(round.id, {delivery: {problem: "An ambiguous round send needs reconciliation."}})); return;
        }
      } else {
        attemptedAt = new Date().toISOString();
        round = checked(await sage.updateTriviaRound(round.id, {delivery: {attemptedAt, channelId}})).round;
      }
      const role = openingRole(round, channelId, current());
      if (!message && !role && round.status === "open" && current().gameAlerts) {
        logger?.warn?.("Game alert routing could not be verified. Posting without a ping.", {mode: round.mode});
      }
      message ||= await discord.sendChannelMessage(channelId, {...payload, content: role ? `<@&${role}>` : "",
        allowedMentions: {roles: role ? [role] : [], parse: []}, nonce, enforceNonce: true});
      round = checked(await sage.updateTriviaRound(round.id, {delivery: {messageId: message.id, channelId}})).round;
    }
    // Leave the original mention untouched on hints, recovery and reveals.
    const edit = {...payload, allowedMentions: {parse: []}};
    delete edit.content;
    await message.edit(edit);
    checked(await sage.updateTriviaRound(round.id, {delivery: {renderedKey: key, problem: ""}}));
  };
  return (round, settings) => {
    const next = (gates.get(round.id) || Promise.resolve()).catch(() => {}).then(() => sync(round, settings)); gates.set(round.id, next);
    void next.finally(() => {if (gates.get(round.id) === next) gates.delete(round.id);}).catch(() => {}); return next;
  };
};
