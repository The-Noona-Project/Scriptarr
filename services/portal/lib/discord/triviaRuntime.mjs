import {createTriviaCards} from "./triviaCards.mjs";
import {createHash} from "node:crypto";
import {normalizeString, truncate} from "./utils.mjs";

const CHECK_REACTION = "\u2705";
const WRONG_REACTION = "\u274C";
const EYES_REACTION = "\u{1F440}";
const ACTIVE_ROUND_CACHE_MS = 3000;
const IN_FLIGHT_MESSAGE_TTL_MS = 60000;
const TRIVIA_STATE_TIMEOUT_MS = 2500;
const TRIVIA_GUESS_TIMEOUT_MS = 9000;
const MAX_TIMER_DELAY_MS = 2_147_000_000;
const DEFAULT_TRIVIA_COOLDOWN_MINUTES = 30;

const checkedDelivery = result => {if (!result?.ok) throw new Error("Trivia delivery state unavailable."); return result.payload;};

const normalizeArray = (value) => Array.isArray(value) ? value : [];

const minutesToMs = (value, fallback) => {
  const parsed = Number.parseInt(String(value ?? fallback), 10);
  return Math.max(1, Number.isFinite(parsed) ? parsed : fallback) * 60 * 1000;
};

const normalizeObject = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : null;

const parseDateMs = (value) => {
  const parsed = Date.parse(normalizeString(value));
  return Number.isFinite(parsed) ? parsed : 0;
};

const delayUntil = (value, fallbackMs = 1000) => {
  const parsed = parseDateMs(value);
  if (!parsed) {
    return fallbackMs;
  }
  return Math.max(1000, parsed - Date.now());
};

const roundHintDelayMs = (round = {}, hintMinute) => {
  const startedAt = parseDateMs(round.startedAt);
  if (!startedAt) {
    return minutesToMs(hintMinute, 7);
  }
  return Math.max(1000, (startedAt + minutesToMs(hintMinute, 7)) - Date.now());
};

const withTimeout = (promise, timeoutMs, label) => {
  let timeout = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timeout = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms.`)), timeoutMs);
    })
  ]).finally(() => {
    if (timeout) {
      clearTimeout(timeout);
    }
  });
};

const withAbortDeadline = (invoke, timeoutMs, label) => {
  const controller = new AbortController();
  return withTimeout(Promise.resolve().then(() => invoke(controller.signal)), timeoutMs, label)
    .finally(() => {
      controller.abort();
    });
};

const nextScheduledAt = (kind, hour = 20) => {
  const targetHour = Math.max(0, Math.min(23, Number(hour) || 20));
  const next = new Date(Math.ceil((Date.now() + 1000) / 3600000) * 3600000);
  const formatter = new Intl.DateTimeFormat("en-US", {timeZone: "America/Los_Angeles", hour: "2-digit", hourCycle: "h23", weekday: "short", day: "2-digit"});
  for (let i = 0; i < 800; i++, next.setTime(next.getTime() + 3600000)) {
    const parts = Object.fromEntries(formatter.formatToParts(next).map(p => [p.type, p.value]));
    if (Number(parts.hour) === targetHour && (kind !== "weekly" || parts.weekday === "Sun") && (kind !== "monthly" || parts.day === "01")) return next;
  }
  throw new Error("Unable to resolve leaderboard schedule.");
};

const resolveUserName = (message) =>
  normalizeString(
    message?.member?.displayName
    || message?.author?.globalName
    || message?.author?.username,
    "reader"
  );

const renderRoundPrompt = (round = {}) => [
  "**Noona Trivia**",
  "Guess the title from this sanitized summary. Aliases, title links, and tiny spelling mistakes count.",
  "",
  truncate(round.prompt || round.clue || "No clue is available for this round.", 1400)
].join("\n");

const renderHint = (round = {}, hint = {}) => [
  "**Noona Trivia Hint**",
  normalizeString(hint.text, "No extra hint is available yet."),
  round.readerUrl ? `Read link after reveal: ${round.readerUrl}` : ""
].filter(Boolean).join("\n");

const renderWin = (result = {}) => {
  const round = result.round || {};
  const guess = result.guess || {};
  const score = result.scoreEvent || {};
  return [
    `Correct, <@${guess.discordUserId}>!`,
    `Answer: **${round.title}**`,
    `XP earned: ${Number(score.xp || 0)}`,
    round.readerUrl ? `Read: ${round.readerUrl}` : ""
  ].filter(Boolean).join("\n");
};

const renderTimeout = (result = {}) => {
  const round = result.round || {};
  return [
    "Trivia round timed out.",
    `Answer: **${round.title || "Unknown"}**`,
    round.readerUrl ? `Read: ${round.readerUrl}` : ""
  ].filter(Boolean).join("\n");
};

export const renderLeaderboard = (leaderboard = {}) => {
  const rows = normalizeArray(leaderboard.rows);
  const title = normalizeString(leaderboard.window, "all");
  if (!rows.length) {
    return `Noona Trivia leaderboard (${title}): no scores yet.`;
  }
  const lines = rows.slice(0, 10).map((row, index) =>
    `${index + 1}. ${normalizeString(row.username, row.discordUserId)} - ${Number(row.xp || 0)} XP (${Number(row.wins || 0)} wins)`
  );
  return [`Noona Trivia leaderboard (${title})`, ...lines].join("\n");
};

export const createTriviaRuntime = ({
  sage,
  discord,
  getSettings,
  logger,
  onRuntimeEvent
}) => {
  const syncCard = createTriviaCards({sage, discord, logger, getSettings});
  let reconciliationTimer;
  let reconcileFlight;
  let nextIdleAt = 0;
  let timers = [];
  let stopped = false;
  let scheduleGeneration = 0;
  let activeRoundCache = {round: null, expiresAt: 0};
  const inFlightMessages = new Map();

  const clearTimers = () => {
    for (const timer of timers) {
      clearTimeout(timer);
    }
    timers = [];
    scheduleGeneration += 1;
  };

  const clearActiveRoundCache = () => {
    activeRoundCache = {round: null, expiresAt: 0};
  };

  const rememberActiveRound = (round = null) => {
    activeRoundCache = {
      round: round?.id ? round : null,
      expiresAt: Date.now() + ACTIVE_ROUND_CACHE_MS
    };
  };

  const resolveActiveRound = async () => {
    if (activeRoundCache.round?.id && activeRoundCache.expiresAt > Date.now()) {
      return activeRoundCache.round;
    }
    const startedAt = Date.now();
    const state = await withAbortDeadline(
      (signal) => sage.getTriviaState({signal, timeoutMs: TRIVIA_STATE_TIMEOUT_MS}),
      TRIVIA_STATE_TIMEOUT_MS,
      "Trivia state"
    );
    const round = state.ok ? state.payload?.activeRound : null;
    rememberActiveRound(round);
    logger?.info?.("Trivia active round state loaded.", {
      roundId: round?.id || "",
      latencyMs: Date.now() - startedAt
    });
    return round?.id ? round : null;
  };

  const pruneInFlightMessages = () => {
    const now = Date.now();
    for (const [messageId, expiresAt] of inFlightMessages.entries()) {
      if (expiresAt <= now) {
        inFlightMessages.delete(messageId);
      }
    }
  };

  const reserveMessage = (messageId) => {
    const normalized = normalizeString(messageId);
    if (!normalized) {
      return true;
    }
    pruneInFlightMessages();
    if (inFlightMessages.has(normalized)) {
      return false;
    }
    inFlightMessages.set(normalized, Date.now() + IN_FLIGHT_MESSAGE_TTL_MS);
    return true;
  };

  const releaseMessage = (messageId) => {
    const normalized = normalizeString(messageId);
    if (normalized) {
      inFlightMessages.delete(normalized);
    }
  };

  const reactSafely = async (message, reaction, label) => {
    try {
      await message.react?.(reaction);
      logger?.info?.("Trivia reaction sent.", {
        messageId: normalizeString(message?.id),
        reaction: label
      });
      return true;
    } catch (error) {
      logger?.warn?.("Trivia reaction failed.", {
        messageId: normalizeString(message?.id),
        reaction: label,
        error
      });
      return false;
    }
  };

  const currentSettings = () => getSettings?.()?.trivia || {};
  const actionSettings = (override = null) => {
    const base = currentSettings();
    const source = normalizeObject(override?.trivia) || normalizeObject(override) || null;
    if (!source) {
      return base;
    }
    return {
      ...base,
      ...source,
      leaderboardSchedules: {
        ...(base.leaderboardSchedules || {}),
        ...(source.leaderboardSchedules || {})
      }
    };
  };
  const triviaEnabled = (settingsOverride = null) => {
    const settings = settingsOverride || currentSettings();
    return Boolean(settings.enabled && settings.channelId);
  };

  const isCurrentGeneration = (generation) => !stopped && generation === scheduleGeneration;

  const schedule = (callback, delayMs, generation = scheduleGeneration) => {
    const dueAt = Date.now() + Math.max(1000, Number(delayMs) || 0);
    let timer = null;
    const arm = (ms) => {
      timer = setTimeout(() => {
        timers = timers.filter((entry) => entry !== timer);
        if (!isCurrentGeneration(generation)) {
          return;
        }
        const remaining = dueAt - Date.now();
        if (remaining > 1000) {
          arm(Math.min(remaining, MAX_TIMER_DELAY_MS));
          return;
        }
        void Promise.resolve().then(() => callback(generation)).catch(error => logger?.warn?.("Trivia scheduled operation deferred to recovery.", {error}));
      }, Math.min(Math.max(1000, ms), MAX_TIMER_DELAY_MS));
      timers.push(timer);
    };
    arm(Math.min(Math.max(1000, Number(delayMs) || 0), MAX_TIMER_DELAY_MS));
    return timer;
  };

  const postLeaderboard = async (windowName = "all", channelId = "", options = {}) => {
    const startedAt = Date.now();
    const settings = options.settings || currentSettings();
    const targetChannelId = normalizeString(channelId || settings.leaderboardChannelId || settings.channelId);
    if (!targetChannelId) {
      throw new Error("A trivia leaderboard channel id is required.");
    }
    const postId = options.deliveryKey || `manual:${windowName}:${Date.now()}`;
    let receipt = checkedDelivery(await sage.triviaDelivery(postId, {kind: "leaderboard", windowName, channelId: targetChannelId}));
    const leaderboard = receipt.leaderboard ? {ok: true, payload: receipt.leaderboard} : await withAbortDeadline(
      (signal) => sage.getTriviaLeaderboard(windowName, 10, {signal}),
      10000,
      "Trivia leaderboard"
    );
    if (!leaderboard.ok) {
      throw new Error(leaderboard.payload?.error || "Noona could not load trivia leaderboard data.");
    }
    const payload = receipt.payload || {content: renderLeaderboard(leaderboard.payload), embeds: [{footer: {text: postId}, description: "Noona trivia scores"}], allowedMentions: {parse: []}};
    if (!receipt.messageId) {
      const nonce = createHash("sha256").update(postId).digest("hex").slice(0, 25);
      let message;
      if (receipt.attemptedAt) {
        message = await discord.reconcileChannelMessage(targetChannelId, {nonce, attemptedAt: receipt.attemptedAt, payload, marker: postId});
        if (!message && Date.now() - Date.parse(receipt.attemptedAt) >= 120000) throw new Error("Leaderboard delivery needs reconciliation.");
      } else receipt = checkedDelivery(await sage.triviaDelivery(postId, {attemptedAt: new Date().toISOString(), channelId: targetChannelId, payload}));
      message ||= await discord.sendChannelMessage(targetChannelId, {...payload, nonce, enforceNonce: true});
      receipt = checkedDelivery(await sage.triviaDelivery(postId, {messageId: message.id, channelId: targetChannelId}));
    }
    checkedDelivery(await sage.acknowledgeTriviaLeaderboard(postId));
    checkedDelivery(await sage.triviaDelivery(postId, {acknowledged: true}));
    logger?.info?.("Trivia leaderboard posted.", {
      windowName,
      channelId: targetChannelId,
      latencyMs: Date.now() - startedAt
    });
    return {channelId: targetChannelId, leaderboard: leaderboard.payload, postId};
  };

  const scheduleRoundFollowups = (round = {}, settingsOverride = null, generation = scheduleGeneration) => {
    const settings = settingsOverride || currentSettings();
    if (!triviaEnabled(settings) || !round?.id) {
      return;
    }
    const postedHints = new Set(normalizeArray(round.hintsPosted).map((entry) => Number.parseInt(String(entry), 10)).filter(Number.isFinite));
    if (settings.hintsEnabled !== false) {
      for (const hintMinute of normalizeArray(settings.hintMinutes)) {
        const normalizedMinute = Number.parseInt(String(hintMinute), 10);
        if (!Number.isFinite(normalizedMinute) || postedHints.has(normalizedMinute)) {
          continue;
        }
        schedule(async (scheduledGeneration) => {
          if (!isCurrentGeneration(scheduledGeneration)) {
            return;
          }
          const result = await withAbortDeadline(
            (signal) => sage.postTriviaHint(round.id, hintMinute, {signal}),
            10000,
            "Trivia hint"
          );
          if (!isCurrentGeneration(scheduledGeneration)) {
            return;
          }
          if (result.ok && result.payload?.hint?.postedAt) {
            await syncCard(result.payload.round, settings);
          }
        }, roundHintDelayMs(round, hintMinute), generation);
      }
    }
    schedule(async (scheduledGeneration) => {
      if (!isCurrentGeneration(scheduledGeneration)) {
        return;
      }
      const result = await withAbortDeadline(
        (signal) => sage.timeoutTriviaRound(round.id, {signal}),
        10000,
        "Trivia timeout"
      );
      if (!isCurrentGeneration(scheduledGeneration)) {
        return;
      }
      if (result.ok && result.payload?.ok !== false) {
        clearActiveRoundCache();
        if (result.payload?.timedOut && result.payload.round) await syncCard(result.payload.round, settings);
        if (settings.leaderboardAfterRound !== false) {
          await postLeaderboard("all").catch((error) => {
            logger?.warn?.("Trivia leaderboard post after timeout failed.", {error});
          });
        }
        await reconcileTriviaClock(settings);
      }
    }, round.expiresAt ? delayUntil(round.expiresAt, minutesToMs(settings.roundDurationMinutes, 20)) : minutesToMs(settings.roundDurationMinutes, 20), generation);
  };

  const scheduleLeaderboardPosts = (settingsOverride = null, generation = scheduleGeneration) => {
    const settings = settingsOverride || currentSettings();
    if (!triviaEnabled(settings)) {
      return;
    }
    const schedules = settings.leaderboardSchedules || {};
    const scheduleWindow = (windowName) => {
      if (schedules[windowName] === false) {
        return;
      }
      const at = nextScheduledAt(windowName, schedules.hour);
      schedule(async (scheduledGeneration) => {
        if (!isCurrentGeneration(scheduledGeneration)) {
          return;
        }
        await postLeaderboard(windowName, "", {deliveryKey: `scheduled:${windowName}:${at.toISOString()}`}).catch((error) => {
          logger?.warn?.("Scheduled trivia leaderboard post failed.", {windowName, error});
        });
        if (isCurrentGeneration(scheduledGeneration)) {
          scheduleWindow(windowName);
        }
      }, at.getTime() - Date.now(), generation);
    };
    for (const windowName of ["daily", "weekly", "monthly"]) {
      scheduleWindow(windowName);
    }
  };

  const startRoundNow = async ({requestedBy = "scriptarr-portal", force = false, mode = "", settings: settingsOverride = null} = {}) => {
    const settings = actionSettings(settingsOverride);
    if (!settings.enabled || !settings.channelId) {
      throw new Error("Trivia is disabled or missing a trivia channel id.");
    }
    const result = await withAbortDeadline(
      (signal) => sage.startTriviaRound({requestedBy, force, mode}, {signal, timeoutMs: 40000}),
      40000,
      "Trivia round start"
    );
    if (!result.ok || result.payload?.ok === false) {
      throw new Error(result.payload?.error || "Noona could not start a trivia round.");
    }
    if (result.payload?.reused) {
      await syncCard(result.payload.round, settings);
      rememberActiveRound(result.payload.round);
      await reconcileTriviaClock(settings);
      return result.payload;
    }
    clearTimers();
    const generation = scheduleGeneration;
    await syncCard(result.payload.round, settings);
    rememberActiveRound(result.payload.round);
    scheduleLeaderboardPosts(settings, generation);
    scheduleRoundFollowups(result.payload.round, settings, generation);
    onRuntimeEvent?.({
      type: "trivia-round-started",
      at: new Date().toISOString(),
      roundId: result.payload.round?.id
    });
    return result.payload;
  };

  const stopRound = async ({requestedBy = "scriptarr-portal"} = {}) => {
    const result = await withAbortDeadline(
      (signal) => sage.stopTriviaRound({requestedBy}, {signal}),
      10000,
      "Trivia round stop"
    );
    if (!result.ok || result.payload?.ok === false) {
      throw new Error(result.payload?.error || "Noona could not stop the active trivia round.");
    }
    clearTimers();
    clearActiveRoundCache();
    if (result.payload?.stopped && currentSettings().channelId) {
      await syncCard(result.payload.round, currentSettings()).catch(error => logger?.warn?.("Trivia stop card edit deferred.", {error}));
    }
    return result.payload;
  };

  const loadTriviaState = async () => {
    const result = await withAbortDeadline(
      (signal) => sage.getTriviaState({signal, timeoutMs: TRIVIA_STATE_TIMEOUT_MS}),
      TRIVIA_STATE_TIMEOUT_MS,
      "Trivia state"
    );
    return result.ok ? result.payload || {} : {};
  };

  const scheduleNextRound = (settingsOverride = null, state = {}, generation = scheduleGeneration) => {
    const settings = settingsOverride || currentSettings();
    if (!isCurrentGeneration(generation) || !triviaEnabled(settings)) {
      return;
    }
    const delayMs = normalizeString(state.nextRoundAfter)
      ? delayUntil(state.nextRoundAfter, minutesToMs(settings.cooldownMinMinutes, DEFAULT_TRIVIA_COOLDOWN_MINUTES))
      : Math.max(1000, (nextIdleAt ||= Date.now() + minutesToMs(settings.cooldownMinMinutes, DEFAULT_TRIVIA_COOLDOWN_MINUTES)) - Date.now());
    schedule(async (scheduledGeneration) => {
      if (!isCurrentGeneration(scheduledGeneration) || !triviaEnabled(settings)) {
        return;
      }
      try {
        await startRoundNow({requestedBy: "scriptarr-portal", force: false, settings});
      } catch (error) {
        logger?.warn?.("Scheduled trivia round did not start.", {error});
        if (isCurrentGeneration(scheduledGeneration)) {
          await reconcileTriviaClock(settings);
        }
      }
    }, delayMs, generation);
  };

  const reconcileTriviaClock = async (settingsOverride = null) => {
    const settings = actionSettings(settingsOverride);
    clearTimers();
    clearActiveRoundCache();
    const generation = scheduleGeneration;
    if (stopped || !triviaEnabled(settings)) {
      return;
    }
    let state = {};
    try {
      state = await loadTriviaState();
    } catch (error) {
      logger?.warn?.("Trivia clock reconciliation failed.", {error});
    }
    if (!isCurrentGeneration(generation)) {
      return;
    }
    for (const delivery of normalizeArray(state.leaderboardDeliveries)) {
      await postLeaderboard(delivery.windowName, delivery.channelId, {deliveryKey: delivery.key, settings})
        .catch(error => logger?.warn?.("Leaderboard delivery still needs recovery.", {postId: delivery.key, error}));
    }
    for (const round of normalizeArray(state.rounds)) {
      if (round.status === "open" && Date.parse(round.expiresAt) <= Date.now()) {
        const timedOut = await sage.timeoutTriviaRound(round.id);
        if (timedOut.ok && timedOut.payload?.timedOut) await syncCard(timedOut.payload.round, settings);
      } else if (round.channelId) await syncCard(round, settings);
    }
    scheduleLeaderboardPosts(settings, generation);
    if (state.activeRound?.id) {
      rememberActiveRound(state.activeRound);
      scheduleRoundFollowups(state.activeRound, settings, generation);
      return;
    }
    rememberActiveRound(null);
    scheduleNextRound(settings, state, generation);
  };

  const handleGuildMessage = async (message) => {
    const settings = currentSettings();
    if (!settings.enabled || !settings.channelId) {
      return;
    }
    if (getSettings()?.guildId && message.guildId !== getSettings().guildId) return;
    if (![settings.channelId,...(settings.gameChannels||[])].includes(normalizeString(message?.channelId))) {
      return;
    }
    if (message?.author?.bot) {
      return;
    }
    if (!reserveMessage(message?.id)) {
      logger?.info?.("Duplicate trivia message ignored.", {messageId: normalizeString(message?.id)});
      return;
    }
    try {
      const round = await resolveActiveRound();
      if (!round?.id || (round.channelId && round.channelId!==message.channelId)) {
        releaseMessage(message?.id);
        return;
      }
      logger?.info?.("Trivia guess accepted for judging.", {
        messageId: normalizeString(message?.id),
        roundId: round.id,
        authorId: normalizeString(message?.author?.id)
      });
      await reactSafely(message, EYES_REACTION, "eyes");
      const startedAt = Date.now();
      const guess = await withAbortDeadline(
        (signal) => sage.submitTriviaGuess(round.id, {
          discordUserId: message?.author?.id,
          username: resolveUserName(message),
          content: message?.content,
          messageId: message?.id
        }, {signal, timeoutMs: TRIVIA_GUESS_TIMEOUT_MS}),
        TRIVIA_GUESS_TIMEOUT_MS,
        "Trivia guess"
      );
      logger?.info?.("Trivia guess judged.", {
        messageId: normalizeString(message?.id),
        roundId: round.id,
        correct: guess.payload?.correct === true,
        close: guess.payload?.close === true,
        duplicate: guess.payload?.duplicate === true,
        matchedBy: normalizeString(guess.payload?.guess?.matchedBy),
        latencyMs: Date.now() - startedAt
      });
      if (!guess.ok || guess.payload?.ok === false || guess.payload?.ignored) {
        releaseMessage(message?.id);
        return;
      }
      if (guess.payload.correct) {
        await reactSafely(message, CHECK_REACTION, "correct");
        if (!guess.payload.duplicate) await syncCard(guess.payload.round, settings);
        clearTimers();
        clearActiveRoundCache();
        if (settings.leaderboardAfterRound !== false) {
          await postLeaderboard("all").catch((error) => {
            logger?.warn?.("Trivia leaderboard post after win failed.", {error});
          });
        }
        await scheduleAll();
        return;
      }
      await reactSafely(message, WRONG_REACTION, "wrong");
    } catch (error) {
      logger?.warn?.("Trivia guess handling failed.", {
        messageId: normalizeString(message?.id),
        error
      });
      releaseMessage(message?.id);
    }
  };

  const handleComponent = async interaction => {
    if (!interaction.customId?.startsWith("trivia-choice:")) return false;
    await interaction.deferReply?.({flags: 64});
    const [, roundId, choice] = interaction.customId.split(":");
    const settings = currentSettings();
    if (interaction.user?.bot || interaction.guildId !== getSettings().guildId || ![settings.channelId,...(settings.gameChannels||[])].includes(interaction.channelId) || interaction.message?.author?.id !== discord.client?.user?.id) throw new Error("This trivia control is unavailable.");
    const state = await loadTriviaState(), round = state.activeRound;
    if(round?.channelId && round.channelId!==interaction.channelId) throw new Error("Open the current game channel.");
    if (round?.id !== roundId || round.delivery?.messageId !== interaction.message.id) {await interaction.editReply({content: "This round has ended."}); return true;}
    const result = await sage.submitTriviaGuess(roundId, {discordUserId: interaction.user.id, username: interaction.user.globalName || interaction.user.username, content: "", choice, messageId: interaction.id});
    if (!result.ok) throw new Error("Unable to record your choice.");
    await interaction.editReply({content: result.payload.ignored ? result.payload.reason : result.payload.correct ? "Correct! You won this round." : "Choice recorded. Try the next round!"});
    if (result.payload.correct && !result.payload.duplicate) {await syncCard(result.payload.round, settings); await reconcileTriviaClock();}
    return true;
  };

  const start = async () => {
    stopped = false;
    await reconcileTriviaClock();
    clearInterval(reconciliationTimer);
    reconciliationTimer = setInterval(() => {
      if (reconcileFlight) return;
      reconcileFlight = reconcileTriviaClock().catch(error => logger?.warn?.("Trivia recovery deferred.", {error})).finally(() => {reconcileFlight = null;});
    }, 30000);
    reconciliationTimer.unref?.();
  };

  const stop = () => {
    stopped = true;
    clearInterval(reconciliationTimer);
    clearTimers();
    clearActiveRoundCache();
  };

  const refreshSettings = async () => {
    if (!stopped) {
      await reconcileTriviaClock();
    }
  };

  const scheduleAll = async () => {
    await reconcileTriviaClock();
  };

  return {
    start,
    stop,
    refreshSettings,
    handleGuildMessage,
    handleComponent,
    startRoundNow,
    stopRound,
    postLeaderboard
  };
};

export default createTriviaRuntime;
