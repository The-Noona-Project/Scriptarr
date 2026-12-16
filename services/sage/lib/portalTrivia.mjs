/**
 * @file Durable Discord trivia helpers owned by Sage.
 */
import {communityState} from "./community.mjs";
import {addTriviaScore, triviaPeriods, triviaTotals} from "./portalTriviaProgress.mjs";

const TRIVIA_STATE_KEY = "portal.trivia.state";
const MAX_ROUNDS = 120;
const MAX_GUESSES = 1200;
const MAX_SCORE_EVENTS = 5000;
const MAX_ACKS = 500;
const ORACLE_MATCH_TIMEOUT_MS = 5000;

const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};

const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeObject = (value, fallback = null) => value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
const normalizeInteger = (value, fallback = 0) => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isInteger(parsed) ? parsed : fallback;
};

const parseDateMs = (value) => {
  const parsed = Date.parse(normalizeString(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const nowIso = () => new Date().toISOString();

const slug = (value) => normalizeString(value)
  .toLowerCase()
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .replace(/https?:\/\/\S+/g, " ")
  .replace(/[^\p{L}\p{N}]+/gu, " ")
  .trim()
  .replace(/\s+/g, " ");

const normalizeGuessText = (value) => {
  const withoutMentions = normalizeString(value)
    .replace(/<@!?\d+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const withoutTrailingPunctuation = withoutMentions
    .replace(/^[\s:,-]+/, "")
    .replace(/[\s?!.,;:]+$/g, "")
    .trim();
  const jeopardyMatch = withoutTrailingPunctuation.match(/^(?:what|who)\s+(?:is|are)\s+(.+)$/i);
  const answer = jeopardyMatch ? jeopardyMatch[1] : withoutTrailingPunctuation;
  return answer
    .replace(/^[\s:,-]+/, "")
    .replace(/[\s?!.,;:]+$/g, "")
    .trim();
};

const escapeRegExp = (value) => normalizeString(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const normalizeTypeSlug = (value, fallback = "manga") => {
  const normalized = normalizeString(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || fallback;
};

const defaultState = () => ({
  activeRoundId: "",
  nextRoundAfter: "",
  rounds: [],
  guesses: [],
  scoreEvents: [],
  leaderboardAcks: []
});

const normalizeRound = (round = {}) => ({
  id: normalizeString(round.id),
  titleId: normalizeString(round.titleId),
  title: normalizeString(round.title, "Untitled"),
  aliases: normalizeArray(round.aliases).map((entry) => normalizeString(entry)).filter(Boolean),
  sourceUrl: normalizeString(round.sourceUrl),
  moonTitleUrl: normalizeString(round.moonTitleUrl),
  libraryTypeSlug: normalizeTypeSlug(round.libraryTypeSlug || round.mediaType),
  summary: normalizeString(round.summary),
  prompt: normalizeString(round.prompt),
  status: ["open", "won", "timeout", "cancelled"].includes(normalizeString(round.status)) ? normalizeString(round.status) : "open",
  startedAt: normalizeString(round.startedAt, nowIso()),
  expiresAt: normalizeString(round.expiresAt),
  endedAt: normalizeString(round.endedAt),
  winnerDiscordUserId: normalizeString(round.winnerDiscordUserId),
  winnerUsername: normalizeString(round.winnerUsername),
  acceptedAnswer: normalizeString(round.acceptedAnswer),
  hintsPosted: normalizeArray(round.hintsPosted).map((entry) => normalizeInteger(entry, 0)).filter((entry) => entry > 0),
  mode: ["summary", "cover", "choice"].includes(round.mode) ? round.mode : "summary",
  choices: normalizeArray(round.choices),
  participants: round.status === "open" ? normalizeObject(round.participants, {}) : {},
  correctChoice: normalizeString(round.correctChoice),
  artwork: normalizeObject(round.artwork, null),
  delivery: normalizeObject(round.delivery, {}),
  alertRoleId: normalizeString(round.alertRoleId),
  channelId: normalizeString(round.channelId),
  score: normalizeObject(round.score, null),
  createdBy: normalizeString(round.createdBy, "scriptarr")
});

const normalizeGuess = (guess = {}) => ({
  id: normalizeString(guess.id),
  roundId: normalizeString(guess.roundId),
  discordUserId: normalizeString(guess.discordUserId),
  username: normalizeString(guess.username, "Discord user"),
  content: normalizeString(guess.content).slice(0, 500),
  normalized: normalizeString(guess.normalized),
  correct: guess.correct === true,
  close: guess.close === true,
  matchedBy: normalizeString(guess.matchedBy),
  aiNote: normalizeString(guess.aiNote),
  createdAt: normalizeString(guess.createdAt, nowIso())
});

const normalizeScoreEvent = (event = {}) => ({
  id: normalizeString(event.id),
  mode: normalizeString(event.mode),
  roundId: normalizeString(event.roundId),
  discordUserId: normalizeString(event.discordUserId),
  username: normalizeString(event.username, "Discord user"),
  xp: normalizeInteger(event.xp, 0),
  baseXp: normalizeInteger(event.baseXp, 0),
  speedBonus: normalizeInteger(event.speedBonus, 0),
  streakBonus: normalizeInteger(event.streakBonus, 0),
  streak: normalizeInteger(event.streak, 1),
  createdAt: normalizeString(event.createdAt, nowIso())
});

const normalizeState = (value = {}) => {
  const state = normalizeObject(value, {}) || {};
  return {
    version: 2,
    revision: normalizeInteger(state.revision),
    modeTotals: normalizeObject(state.modeTotals, {}),
    totals: triviaTotals(state),
    roundSequence: normalizeInteger(state.roundSequence, normalizeArray(state.rounds).length),
    deliveries: normalizeObject(state.deliveries, {}),
    activeRoundId: normalizeString(state.activeRoundId),
    nextRoundAfter: normalizeString(state.nextRoundAfter),
    rounds: normalizeArray(state.rounds).map(normalizeRound).filter((round) => round.id).slice(-MAX_ROUNDS),
    guesses: normalizeArray(state.guesses).map(normalizeGuess).filter((guess) => guess.id).slice(-MAX_GUESSES),
    scoreEvents: normalizeArray(state.scoreEvents).map(normalizeScoreEvent).filter((event) => event.id).slice(-MAX_SCORE_EVENTS),
    leaderboardAcks: normalizeArray(state.leaderboardAcks).map((entry) => normalizeString(entry)).filter(Boolean).slice(-MAX_ACKS)
  };
};

const readState = async (vaultClient) =>
  normalizeState((await vaultClient.getSetting(TRIVIA_STATE_KEY))?.value || defaultState());

const writeState = async (vaultClient, state) => {
  const result = await vaultClient.commitPortalState(TRIVIA_STATE_KEY, state.revision || 0, normalizeState(state));
  if (!result?.committed) throw Object.assign(new Error("Trivia state changed; recompute."), {status: 409});
  return result;
};

const activeRoundFromState = (state) => {
  const active = normalizeString(state.activeRoundId)
    ? state.rounds.find((round) => round.id === state.activeRoundId)
    : null;
  if (!active || active.status !== "open") {
    return null;
  }
  if (parseDateMs(active.expiresAt) && Date.now() >= parseDateMs(active.expiresAt)) {
    return null;
  }
  return active;
};

const titleTerms = (title = {}) => [
  normalizeString(title.title),
  ...normalizeArray(title.aliases).map((entry) => normalizeString(entry))
].filter((entry) => entry.length >= 2);

const sanitizeSummary = (title = {}) => {
  let summary = normalizeString(title.summary).replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ");
  for (const term of titleTerms(title).sort((left, right) => right.length - left.length)) {
    summary = summary.replace(new RegExp(escapeRegExp(term), "giu"), "____");
  }
  return summary.trim();
};

const isLikelyAdultTitle = (title = {}) => {
  if ([title.nsfw, title.adultContent, title.mature].some(value => value === true || value === "true")) return true;
  const text = [
    normalizeString(title.nsfw),
    normalizeString(title.adultContent),
    normalizeString(title.mature),
    ...normalizeArray(title.tags)
  ].join(" ").toLowerCase();
  return /(?:\b(?:nsfw|adult|mature|hentai|smut|erotica|ecchi)\b|18\s*\+)/.test(text);
};

const toTriviaTitle = (config, title = {}) => {
  const typeSlug = normalizeTypeSlug(title.libraryTypeSlug || title.mediaType);
  const titleId = normalizeString(title.id);
  return {
    titleId,
    title: normalizeString(title.title, "Untitled"),
    aliases: normalizeArray(title.aliases).map((entry) => normalizeString(entry)).filter(Boolean),
    sourceUrl: normalizeString(title.sourceUrl),
    moonTitleUrl: titleId && config.publicBaseUrl
      ? `${normalizeString(config.publicBaseUrl).replace(/\/+$/, "")}/title/${encodeURIComponent(typeSlug)}/${encodeURIComponent(titleId)}`
      : "",
    libraryTypeSlug: typeSlug,
    summary: normalizeString(title.summary),
    prompt: sanitizeSummary(title)
  };
};

const eligibleTriviaTitles = (config, titles = []) => normalizeArray(titles)
  .filter((title) => normalizeString(title.id) && normalizeString(title.title))
  .filter((title) => !isLikelyAdultTitle(title))
  .filter(title => Number(title.ingestedChapterCount) > 0 || normalizeArray(title.chapters).some(c => c.ingestStatus === "ready" && c.available !== false))
  .map((title) => toTriviaTitle(config, title))
  .filter((title) => title.prompt.length >= 80 && slug(title.prompt).split(" ").length >= 12);

const pickTitle = (titles, state) => {
  const recentIds = new Set([...state.rounds].slice(-20).map((round) => round.titleId));
  const fresh = titles.filter((title) => !recentIds.has(title.titleId));
  const pool = fresh.length ? fresh : titles;
  return pool[Math.floor(Math.random() * pool.length)] || null;
};

const roundPublicPayload = (round = {}) => {
  const source = normalizeObject(round, {}) || {};
  if (!normalizeString(source.id)) {
    return null;
  }
  return {
    id: normalizeString(source.id),
    status: normalizeString(source.status),
    titleId: source.status === "open" ? "" : normalizeString(source.titleId),
    mode: source.mode || "summary",
    choices: normalizeArray(source.choices).map(({key, label}) => ({key, label})),
    artwork: source.artwork ? {hash: source.artwork.hash, recipe: source.artwork.recipe} : null,
    delivery: source.delivery || {},
    channelId: source.channelId || "",
    score: source.status === "open" ? null : source.score,
    title: source.status === "open" ? "" : normalizeString(source.title),
    prompt: normalizeString(source.prompt),
    libraryTypeSlug: normalizeString(source.libraryTypeSlug),
    moonTitleUrl: source.status === "open" ? "" : normalizeString(source.moonTitleUrl),
    startedAt: normalizeString(source.startedAt),
    expiresAt: normalizeString(source.expiresAt),
    endedAt: normalizeString(source.endedAt),
    winnerDiscordUserId: normalizeString(source.winnerDiscordUserId),
    winnerUsername: normalizeString(source.winnerUsername),
    hintText: source.status === "open" && normalizeArray(source.hintsPosted).length
      ? `${source.libraryTypeSlug} · ${normalizeString(source.title).split(/\s+/).length} words · ${source.title.length} characters${normalizeArray(source.hintsPosted).length > 1 ? ` · begins with “${[...source.title][0]}”` : ""}` : "",
    hintsPosted: normalizeArray(source.hintsPosted)
  };
};

const roundAdminPayload = (round = {}, {includeActiveAnswer = false} = {}) => {
  const source = normalizeObject(round, {}) || {};
  const base = roundPublicPayload(source);
  if (!base) {
    return null;
  }
  const canShowAnswer = source.status !== "open" || includeActiveAnswer;
  return {
    ...base,
    title: canShowAnswer ? normalizeString(source.title) : "",
    answer: canShowAnswer ? normalizeString(source.title) : "",
    aliases: canShowAnswer ? normalizeArray(source.aliases).map((entry) => normalizeString(entry)).filter(Boolean) : [],
    sourceUrl: canShowAnswer ? normalizeString(source.sourceUrl) : "",
    moonTitleUrl: canShowAnswer ? normalizeString(source.moonTitleUrl) : "",
    acceptedAnswer: canShowAnswer ? normalizeString(source.acceptedAnswer) : "",
    canRevealAnswer: includeActiveAnswer === true,
    answerHidden: source.status === "open" && includeActiveAnswer !== true
  };
};

const latestRoundFromState = (state) =>
  [...normalizeArray(state.rounds)].reverse().find((round) => normalizeString(round.id)) || null;

const guessesForRound = (state, roundId, {includeContent = true, limit = 12} = {}) =>
  normalizeArray(state.guesses)
    .filter((guess) => guess.roundId === roundId)
    .slice(-Math.max(1, limit))
    .reverse()
    .map((guess) => ({
      id: guess.id,
      roundId: guess.roundId,
      discordUserId: guess.discordUserId,
      username: guess.username,
      content: includeContent ? guess.content : "",
      normalized: includeContent ? guess.normalized : "",
      correct: guess.correct,
      close: guess.close,
      matchedBy: guess.matchedBy,
      aiNote: includeContent ? guess.aiNote : "",
      createdAt: guess.createdAt,
      redacted: includeContent !== true
    }));

const levenshtein = (left, right) => {
  if (left === right) {
    return 0;
  }
  if (!left.length) {
    return right.length;
  }
  if (!right.length) {
    return left.length;
  }
  const previous = Array.from({length: right.length + 1}, (_value, index) => index);
  const current = new Array(right.length + 1);
  for (let i = 0; i < left.length; i += 1) {
    current[0] = i + 1;
    for (let j = 0; j < right.length; j += 1) {
      current[j + 1] = Math.min(
        current[j] + 1,
        previous[j + 1] + 1,
        previous[j] + (left[i] === right[j] ? 0 : 1)
      );
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[right.length];
};

const editionSignature = value => (slug(value).match(/\b(?:novel|webtoon|remake|remaster|edition|\d+)\b/g) || []).sort().join("|");

const matchGuess = (round, content) => {
  const raw = normalizeString(content);
  const guessText = normalizeGuessText(raw);
  const normalizedGuess = slug(guessText);
  const urls = [round.sourceUrl, round.moonTitleUrl].map((entry) => normalizeString(entry).toLowerCase()).filter(Boolean);
  if (urls.some((url) => raw.toLowerCase().includes(url))) {
    return {correct: true, close: false, matchedBy: "url", normalizedGuess};
  }
  if (!normalizedGuess || normalizedGuess.length < 2) {
    return {correct: false, close: false, matchedBy: "", normalizedGuess};
  }

  const edition = editionSignature(round.title);
  const answers = titleTerms(round).map((entry) => slug(entry)).filter(Boolean).filter(answer => editionSignature(answer) === edition);
  if (editionSignature(normalizedGuess) !== edition) return {correct: false, close: false, matchedBy: "", normalizedGuess};
  if (answers.includes(normalizedGuess)) {
    return {correct: true, close: false, matchedBy: "exact", normalizedGuess};
  }
  if (answers.some((answer) => answer.length >= 5 && normalizedGuess === `the ${answer}`)) {
    return {correct: true, close: false, matchedBy: "contains", normalizedGuess};
  }

  let bestDistance = Number.MAX_SAFE_INTEGER;
  let bestLength = 0;
  for (const answer of answers) {
    if (answer.length < 4 || normalizedGuess.length < 4) {
      continue;
    }
    const distance = levenshtein(normalizedGuess, answer);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestLength = Math.max(answer.length, normalizedGuess.length);
    }
  }
  const ratio = bestLength ? bestDistance / bestLength : 1;
  const correct = bestLength >= 6 && bestDistance <= 2 && ratio <= 0.18;
  const close = !correct && bestLength >= 6 && ratio <= 0.34;
  return {correct, close, matchedBy: correct ? "fuzzy" : close ? "close" : "", normalizedGuess};
};

const parseAiMatchDecision = (payload) => {
  const text = normalizeString(payload?.text || payload?.reply);
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text.replace(/^```json/i, "").replace(/```$/i, "").trim());
    if (parsed && typeof parsed === "object") {
      return {
        matched: parsed.matched === true,
        confidence: Number(parsed.confidence || 0),
        reason: normalizeString(parsed.reason)
      };
    }
  } catch {
    return null;
  }
  return null;
};

const userStreakBefore = (state, discordUserId) => {
  let streak = 0;
  for (const event of [...state.scoreEvents].reverse()) {
    if (event.discordUserId === discordUserId) {
      streak += 1;
      continue;
    }
    if (event.roundId) {
      break;
    }
  }
  return streak;
};

const scoreForWin = ({state, round, settings, discordUserId, wonAt = new Date()}) => {
  const baseXp = normalizeInteger(settings.baseXp, 10);
  const roundDurationMs = Math.max(1, parseDateMs(round.expiresAt) - parseDateMs(round.startedAt));
  const elapsedMs = Math.max(0, wonAt.getTime() - parseDateMs(round.startedAt));
  const remainingRatio = Math.max(0, 1 - (elapsedMs / roundDurationMs));
  const speedBonus = Math.round(normalizeInteger(settings.speedBonusMax, 5) * remainingRatio);
  const streak = userStreakBefore(state, discordUserId) + 1;
  const streakBonus = Math.min(
    normalizeInteger(settings.streakBonusMax, 10),
    Math.max(0, streak - 1) * normalizeInteger(settings.streakBonusPerWin, 2)
  );
  return {
    baseXp,
    speedBonus,
    streakBonus,
    streak,
    xp: baseXp + speedBonus + streakBonus
  };
};

const windowStartFor = (windowName, at = new Date()) => {
  const start = new Date(at);
  if (windowName === "monthly") {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    return start;
  }
  if (windowName === "weekly") {
    const day = start.getDay();
    start.setDate(start.getDate() - day);
    start.setHours(0, 0, 0, 0);
    return start;
  }
  if (windowName === "all") {
    return new Date(0);
  }
  start.setHours(0, 0, 0, 0);
  return start;
};

/** Rank a persisted period without resetting scores. */
export const buildLeaderboard = (state, windowName = "daily", limit = 10) => {
  const normalizedWindow = ["daily", "weekly", "monthly", "all"].includes(windowName) ? windowName : "daily";
  const key = triviaPeriods()[normalizedWindow];
  const bucket = triviaTotals(state)[normalizedWindow];
  const rowsByUser = new Map(bucket?.key === key ? Object.entries(bucket.users || {}) : []);
  return {
    window: normalizedWindow,
    generatedAt: nowIso(),
    rows: Array.from(rowsByUser.values())
      .sort((left, right) => right.xp - left.xp || right.wins - left.wins || left.username.localeCompare(right.username))
      .slice(0, Math.max(1, limit))
      .map((row, index) => ({...row, rank: index + 1}))
  };
};

const nextRoundAfter = (settings = {}) => {
  const min = normalizeInteger(settings.cooldownMinMinutes, 30);
  const max = Math.max(min, normalizeInteger(settings.cooldownMaxMinutes, 180));
  const offsetMinutes = min + Math.floor(Math.random() * ((max - min) + 1));
  return new Date(Date.now() + offsetMinutes * 60 * 1000).toISOString();
};

/**
 * Create the Sage trivia service facade.
 *
 * @param {{
 *   config: Record<string, unknown>,
 *   vaultClient: {getSetting: Function, setSetting: Function},
 *   serviceJson: Function,
 *   readPortalDiscordSettings: () => Promise<Record<string, unknown>>
 * }} options
 * @returns {Record<string, Function>}
 */
export const createPortalTriviaService = ({config, vaultClient, serviceJson, readPortalDiscordSettings}) => {
  let libraryCache = null, libraryExpiresAt = 0;
  const fetchLibrary = async () => {
    const titles = new Map(), seen = new Set(); let cursor = "";
    for (let page = 0; page < 10000; page++) {
      const result = await serviceJson(config.ravenBaseUrl, `/v1/library?view=card&pageSize=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, {timeoutMs: 10000});
      if (!result.ok) throw new Error(result.payload?.error || "Library unavailable.");
      for (const title of normalizeArray(result.payload?.titles)) titles.set(title.id, title);
      const pagination = result.payload?.pageInfo || result.payload?.pagination || result.payload || {};
      const next = normalizeString(pagination.nextCursor);
      if (!next && !pagination.hasMore) {
        const cards = [...titles.values()];
        if (!vaultClient.getRavenTitleSummary) return cards;
        const complete = [];
        for (let offset = 0; offset < cards.length; offset += 4) {
          const rows = await Promise.all(cards.slice(offset, offset + 4).map(async card => {
            if (Number(card.ingestedChapterCount) <= 0) return null;
            const full = await vaultClient.getRavenTitleSummary(card.id, {}, {timeoutMs: 5000});
            return full?.title ? {...card, ...full.title, ingestedChapterCount: full.primaryChapter?.id ? Math.max(1, Number(card.ingestedChapterCount) || 0) : 0} : null;
          }));
          complete.push(...rows.filter(Boolean));
        }
        return complete;
      }
      if (!next || seen.has(next)) throw new Error("Incomplete trivia catalogue pagination.");
      seen.add(next); cursor = next;
    }
    throw new Error("Trivia catalogue exceeded its pagination bound.");
  };

  const loadLibrary = () => {
    if (!libraryCache || Date.now() >= libraryExpiresAt) {
      libraryExpiresAt = Date.now() + 300000;
      libraryCache = fetchLibrary().catch(error => {libraryCache = null; throw error;});
    }
    return libraryCache;
  };

  const maybeAiMatchGuess = async ({settings, round, content, match}) => {
    if (match.correct || !match.close || settings.aiMatchingEnabled === false) {
      return match;
    }
    try {
      const result = await serviceJson(config.oracleBaseUrl, "/api/assist", {
        method: "POST",
        body: {
          task: "match-title",
          prompt: content,
          context: {
            title: round.title,
            aliases: round.aliases,
            sourceUrl: round.sourceUrl,
            moonTitleUrl: round.moonTitleUrl
          }
        },
        timeoutMs: ORACLE_MATCH_TIMEOUT_MS
      });
      const decision = parseAiMatchDecision(result.payload || result);
      if (decision?.matched && decision.confidence >= 0.78) {
        return {
          ...match,
          correct: true,
          close: false,
          matchedBy: "ai",
          aiNote: decision.reason
        };
      }
      return {
        ...match,
        aiNote: decision?.reason || normalizeString(result.payload?.text)
      };
    } catch {
      return match;
    }
  };

  const service = {
    async getState() {
      const [state, settings] = await Promise.all([
        readState(vaultClient),
        readPortalDiscordSettings()
      ]);
      return {
        settings: settings.trivia,
        activeRound: roundPublicPayload(activeRoundFromState(state)),
        nextRoundAfter: state.nextRoundAfter,
        leaderboard: buildLeaderboard(state, "daily"),
        leaderboardDeliveries: Object.entries(state.deliveries).filter(([, value]) => value.kind === "leaderboard" && !value.acknowledged)
          .slice(0, 50).map(([key, value]) => ({...value, key})),
        rounds: state.rounds.map(roundPublicPayload).reverse().slice(0, 20)
      };
    },

    async getAdminState({includeActiveAnswer = false} = {}) {
      const [state, settings] = await Promise.all([
        readState(vaultClient),
        readPortalDiscordSettings()
      ]);
      const activeRound = activeRoundFromState(state);
      const latestRound = activeRound || latestRoundFromState(state);
      const canShowGuessContent = !latestRound || latestRound.status !== "open" || includeActiveAnswer;
      return {
        settings: settings.trivia,
        activeRound: roundAdminPayload(activeRound, {includeActiveAnswer}),
        latestRound: roundAdminPayload(latestRound, {includeActiveAnswer}),
        recentGuesses: latestRound?.id
          ? guessesForRound(state, latestRound.id, {includeContent: canShowGuessContent})
          : [],
        nextRoundAfter: state.nextRoundAfter,
        leaderboard: buildLeaderboard(state, "daily"),
        rounds: state.rounds.map((round) => roundAdminPayload(round, {includeActiveAnswer})).reverse().slice(0, 20),
        canRevealActiveAnswer: includeActiveAnswer === true,
        generatedAt: nowIso()
      };
    },

    async startRound({requestedBy = "scriptarr-portal", force = false, mode = ""} = {}) {
      const settings = (await readPortalDiscordSettings()).trivia || {};
      if (!settings.channelId) {
        return {ok: false, status: 409, error: "Trivia channel id is required."};
      }
      if (!settings.enabled && !force) {
        return {ok: false, status: 409, error: "Trivia is disabled."};
      }

      const state = await readState(vaultClient);
      const existing = activeRoundFromState(state);
      if (existing) {
        return {
          ok: true,
          reused: true,
          channelId: settings.channelId,
          round: roundPublicPayload(existing)
        };
      }

      const titles = eligibleTriviaTitles(config, await loadLibrary());
      if (!titles.length) {
        return {ok: false, status: 409, error: "No trivia-ready titles with usable summaries were found."};
      }
      if (!force && parseDateMs(state.nextRoundAfter) > Date.now()) return {ok: false, status: 409, error: "The next round is still cooling down."};
      const selected = pickTitle(titles, state);
      const modes = normalizeArray(settings.modes).filter(m => ["summary", "cover", "choice"].includes(m));
      const selectedMode = mode || (modes.length ? modes[state.roundSequence % modes.length] : "summary");
      if (!["summary", "cover", "choice"].includes(selectedMode)) return {ok: false, status: 400, error: "Invalid trivia mode."};
      const excluded = new Set(titleTerms(selected).map(slug));
      const distractors = titles.filter(t => t.titleId !== selected.titleId && !titleTerms(t).some(term => excluded.has(slug(term))));
      const unique = [];
      for (const candidate of distractors.sort(() => Math.random() - .5)) {
        const terms = titleTerms(candidate).map(slug);
        if (terms.some(term => excluded.has(term))) continue;
        unique.push(candidate); terms.forEach(term => excluded.add(term));
        if (unique.length === 3) break;
      }
      const choices = [selected, ...unique].sort(() => Math.random() - .5).map((t, index) => ({key: String(index), label: t.title, titleId: t.titleId}));
      const startedAt = new Date();
      const expiresAt = new Date(startedAt.getTime() + normalizeInteger(settings.roundDurationMinutes, 20) * 60 * 1000);
      const guild = await communityState(vaultClient);
      const game = selectedMode === "choice" && choices.length !== 4 ? "summary" : selectedMode;
      const round = normalizeRound({
        ...selected,
        mode: game,
        channelId: guild.enabled ? guild.policy.channels[game] : settings.channelId,
        alertRoleId: guild.enabled ? guild.policy.roles[game] : settings.alertRoleId,
        choices: selectedMode === "choice" && choices.length === 4 ? choices : [],
        correctChoice: choices.find(c => c.titleId === selected.titleId)?.key,
        id: `trivia_${startedAt.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        status: "open",
        startedAt: startedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
        createdBy: requestedBy
      });
      const nextState = normalizeState({
        ...state,
        activeRoundId: round.id,
        roundSequence: state.roundSequence + 1,
        rounds: [...state.rounds.map(r => r.status === "open" ? {...r, status: "cancelled", endedAt: startedAt.toISOString()} : r), round]
      });
      await writeState(vaultClient, nextState);
      return {
        ok: true,
        channelId: settings.channelId,
        round: roundPublicPayload(round),
        prompt: `Scriptarr trivia: guess the title from this summary.\n\n${round.prompt}\n\nFirst correct answer wins. This round ends <t:${Math.floor(expiresAt.getTime() / 1000)}:R>.`
      };
    },

    async stopRound({requestedBy = "scriptarr"} = {}) {
      const state = await readState(vaultClient);
      const active = activeRoundFromState(state);
      if (!active) {
        return {ok: true, stopped: false};
      }
      const ended = normalizeRound({
        ...active,
        status: "cancelled",
        endedAt: nowIso(),
        createdBy: requestedBy || active.createdBy
      });
      await writeState(vaultClient, {
        ...state,
        activeRoundId: "",
        rounds: state.rounds.map((round) => round.id === ended.id ? ended : round)
      });
      return {ok: true, stopped: true, round: roundPublicPayload(ended), answer: ended.title};
    },

    async recordGuess({roundId, discordUserId, username, content, messageId = "", choice = ""} = {}) {
      const state = await readState(vaultClient);
      const active = activeRoundFromState(state);
      if (!active || active.id !== roundId) {
        return {ok: true, correct: false, ignored: true, reason: "No active trivia round."};
      }
      const normalizedMessageId = normalizeString(messageId);
      if (normalizedMessageId) {
        const existingGuess = state.guesses.find((guess) =>
          guess.roundId === active.id && guess.id === normalizedMessageId
        );
        if (existingGuess) {
          return {
            ok: true,
            duplicate: true,
            correct: existingGuess.correct,
            close: existingGuess.close,
            guess: existingGuess
          };
        }
      }
      const previous = (Object.hasOwn(active.participants, discordUserId) ? active.participants[discordUserId] : null)
        || [...state.guesses].reverse().find(g => g.roundId === active.id && g.discordUserId === discordUserId);
      if (previous?.id && previous.id === messageId) return {ok: true, duplicate: true, correct: false};
      if (active.mode === "choice" && previous) return {ok: true, ignored: true, reason: "You already chose an answer for this round."};
      if (previous && Date.now() - parseDateMs(previous.createdAt) < 5000) return {ok: true, ignored: true, reason: "Wait five seconds between guesses."};
      if (active.mode === "choice" && !active.choices.some(c => c.key === choice)) return {ok: true, ignored: true, reason: "Use the answer buttons."};
      const settings = (await readPortalDiscordSettings()).trivia || {};
      const match = active.mode === "choice" ? {correct: choice === active.correctChoice, close: false, matchedBy: "choice", normalizedGuess: choice} : await maybeAiMatchGuess({
        settings,
        round: active,
        content,
        match: matchGuess(active, content)
      });
      if (Date.now() >= parseDateMs(active.expiresAt)) return {ok: true, ignored: true, correct: false, reason: "This round has ended."};
      const createdAt = new Date();
      const guess = normalizeGuess({
        id: messageId || `guess_${createdAt.getTime().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        roundId: active.id,
        discordUserId,
        username,
        content,
        normalized: match.normalizedGuess,
        correct: match.correct,
        close: match.close,
        matchedBy: match.matchedBy,
        aiNote: match.aiNote,
        createdAt: createdAt.toISOString()
      });

      if (!match.correct) {
        await writeState(vaultClient, {
          ...state,
          guesses: [...state.guesses, guess],
          rounds: state.rounds.map(r => r.id === active.id ? {...r, participants: {...active.participants, [discordUserId]: {id: guess.id, createdAt: guess.createdAt}}} : r)
        });
        return {ok: true, correct: false, close: match.close};
      }

      const score = scoreForWin({state, round: active, settings, discordUserId, wonAt: createdAt});
      const ended = normalizeRound({
        ...active,
        status: "won",
        endedAt: createdAt.toISOString(),
        winnerDiscordUserId: discordUserId,
        winnerUsername: username,
        score: score,
        acceptedAnswer: content
      });
      const scoreEvent = normalizeScoreEvent({
        id: `score_${ended.id}_${discordUserId}`,
        roundId: ended.id,
        mode: ended.mode,
        discordUserId,
        username,
        ...score,
        createdAt: createdAt.toISOString()
      });
      const nextState = normalizeState({
        ...state,
        activeRoundId: "",
        rounds: state.rounds.map((round) => round.id === ended.id ? ended : round),
        guesses: [...state.guesses, guess],
        modeTotals: {...state.modeTotals,[ended.mode]:addTriviaScore(state.modeTotals[ended.mode],scoreEvent)},
        totals: addTriviaScore(state.totals, scoreEvent),
        scoreEvents: [...state.scoreEvents, scoreEvent],
        nextRoundAfter: nextRoundAfter(settings)
      });
      await writeState(vaultClient, nextState);
      return {
        ok: true,
        correct: true,
        answer: ended.title,
        round: roundPublicPayload(ended),
        guess,
        score: scoreEvent,
        scoreEvent,
        leaderboard: buildLeaderboard(nextState, "daily")
      };
    },

    async timeoutRound(roundId) {
      const state = await readState(vaultClient);
      const active = state.rounds.find(r => r.id === state.activeRoundId && r.status === "open");
      if (!active || active.id !== roundId || parseDateMs(active.expiresAt) > Date.now()) {
        return {ok: true, timedOut: false};
      }
      const ended = normalizeRound({
        ...active,
        status: "timeout",
        endedAt: nowIso()
      });
      const settings = (await readPortalDiscordSettings()).trivia || {};
      await writeState(vaultClient, {
        ...state,
        activeRoundId: "",
        nextRoundAfter: nextRoundAfter(settings),
        rounds: state.rounds.map((round) => round.id === ended.id ? ended : round)
      });
      return {ok: true, timedOut: true, answer: ended.title, round: roundPublicPayload(ended)};
    },

    async postHint(roundId, hintMinute) {
      const state = await readState(vaultClient);
      const active = activeRoundFromState(state);
      const minute = normalizeInteger(hintMinute, 0);
      const settings = (await readPortalDiscordSettings()).trivia || {};
      if (settings.hintsEnabled === false || !normalizeArray(settings.hintMinutes || [1, 2]).includes(minute)) return {ok: true, posted: false};
      if (!active || active.id !== roundId || !minute || active.hintsPosted.includes(minute) || Date.now() < parseDateMs(active.startedAt) + minute * 60000) {
        return {ok: true, posted: false};
      }
      const hint = {
        minute,
        text: `Hint: this is a ${active.libraryTypeSlug} title with ${active.title.length} characters in its main name.`,
        postedAt: nowIso()
      };
      const nextRound = normalizeRound({
        ...active,
        hintsPosted: [...active.hintsPosted, minute]
      });
      await writeState(vaultClient, {
        ...state,
        rounds: state.rounds.map((round) => round.id === nextRound.id ? nextRound : round)
      });
      return {ok: true, posted: true, hint, round: roundPublicPayload(nextRound)};
    },

    async artworkTitle(roundId) {
      const state = await readState(vaultClient);
      return state.rounds.find(r => r.id === roundId)?.titleId || "";
    },
    async updateRound(roundId, patch = {}) {
      const state = await readState(vaultClient), round = state.rounds.find(r => r.id === roundId);
      if (!round) return {ok: false, status: 404};
      if (patch.artwork && round.artwork && patch.artwork.hash !== round.artwork.hash) throw new Error("Published trivia artwork changed.");
      if (round.delivery?.messageId && patch.delivery?.messageId && round.delivery.messageId !== patch.delivery.messageId) throw new Error("Conflicting round message receipt.");
      const next = normalizeRound({...round,
        ...(patch.cancel && round.status === "open" ? {status: "cancelled", endedAt: nowIso()} : {}),
        ...(patch.mode === "summary" && !round.delivery?.messageId ? {mode: "summary"} : {}),
        ...(patch.artwork ? {artwork: patch.artwork} : {}),
        delivery: {...round.delivery, ...patch.delivery}});
      await writeState(vaultClient, {...state, activeRoundId: patch.cancel && state.activeRoundId === roundId ? "" : state.activeRoundId, rounds: state.rounds.map(r => r.id === roundId ? next : r)});
      return {ok: true, round: roundPublicPayload(next)};
    },
    async delivery(key, patch = {}) {
      const state = await readState(vaultClient), current = state.deliveries[key] || {};
      const next = {...current, ...patch,
        attemptedAt: current.attemptedAt || patch.attemptedAt || "",
        acknowledged: current.acknowledged || patch.acknowledged === true};
      if (next.kind === "leaderboard") next.leaderboard = current.leaderboard || buildLeaderboard(state, next.windowName);
      if (current.payload) next.payload = current.payload;
      if (patch.acknowledged && !next.messageId) throw Object.assign(new Error("Record the accepted leaderboard message first."), {status: 409});
      if (current.messageId && patch.messageId && current.messageId !== patch.messageId) throw new Error("Delivery receipt conflict.");
      await writeState(vaultClient, {...state, deliveries: {...state.deliveries, [key]: next}});
      return next;
    },

    async leaderboard(windowName = "daily", limit = 10) {
      return buildLeaderboard(await readState(vaultClient), windowName, limit);
    },

    async acknowledgeLeaderboard(postId) {
      const state = await readState(vaultClient);
      const normalized = normalizeString(postId);
      if (normalized && !state.leaderboardAcks.includes(normalized)) {
        await writeState(vaultClient, {
          ...state,
          leaderboardAcks: [...state.leaderboardAcks, normalized]
        });
      }
      return {ok: true, postId: normalized};
    }
  };

  for (const name of ["startRound", "stopRound", "recordGuess", "timeoutRound", "postHint", "acknowledgeLeaderboard", "updateRound", "delivery"]) {
    const action = service[name];
    if (!action) continue;
    service[name] = async (...args) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        try { return await action(...args); }
        catch (error) { if (error.status !== 409 || attempt === 7) throw error; }
      }
    };
  }
  return service;
};

export default {
  createPortalTriviaService
};
