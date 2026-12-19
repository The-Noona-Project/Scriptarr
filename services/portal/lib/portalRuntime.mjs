import {createRequestReviews} from "./discord/requestReviews.mjs";
import {createCommunity} from "./discord/community.mjs";
import {handleNewsInteraction} from "./discord/communityNews.mjs";
import {createModerationRuntime} from "./discord/moderationRuntime.mjs";
import {handleNoonaCard} from "./discord/noonaCards.mjs";
import {createOnboardingRuntime} from "./discord/onboardingRuntime.mjs";
import {randomUUID} from "node:crypto";
import {createDiscordClient} from "./discord/client.mjs";
import {createReaderActions} from "./discord/readerActions.mjs";
import {reconcileNotificationRoles} from "./discord/notificationRoles.mjs";
import {resolveDiscordBotIdentity} from "./discord/botIdentity.mjs";
import {buildCommandInventory, filterCommandMap} from "./discord/commandCatalog.mjs";
import {createPortalCommands} from "./discord/commands/index.mjs";
import {createAppaMentionHandler} from "./discord/appaMentionChat.mjs";
import {createAiResponseQueue, isAiResponseQueueCancelError} from "./discord/aiResponseQueue.mjs";
import {createDirectMessageHandler} from "./discord/directMessageRouter.mjs";
import {createOperationalChatHandler, handleOperationsButton} from "./discord/operationalChat.mjs";
import {normalizeBrandName} from "./discord/branding.mjs";
import {createCompanion} from "./discord/companion.mjs";
import {createNoonaMentionHandler} from "./discord/noonaMentionChat.mjs";
import {createRoleManager} from "./discord/roleManager.mjs";
import {normalizePortalDiscordSettings} from "./discord/settings.mjs";
import {createTriviaRuntime} from "./discord/triviaRuntime.mjs";
import {normalizeString} from "./discord/utils.mjs";
import {buildReleaseChannelPayload, buildUpdateChannelPayload, createFollowNotifier} from "./followNotifier.mjs";

const renderTemplate = (template, values) => Object.entries(values).reduce(
  (current, [key, value]) => current.replaceAll(`{${key}}`, normalizeString(value)),
  normalizeString(template)
);

const normalizeTypeSlug = (value, fallback = "manga") => {
  const normalized = normalizeString(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || fallback;
};

const formatTypeLabel = (value) => normalizeTypeSlug(value)
  .replace(/-/g, " ")
  .replace(/\b\w/g, (letter) => letter.toUpperCase());

const describeError = (error) => error instanceof Error ? error.message : String(error ?? "");
const DOWNLOADALL_APPROVE_REACTION = "✅";
const DOWNLOADALL_DENY_REACTION = "❌";

const NOONA_SPLIT_COMMANDS = Object.freeze(["help", "search", "request", "subscribe", "trivia"]);
const APPA_SPLIT_COMMANDS = Object.freeze(["ding", "status", "trivia", "discord", "ingest", "downloadall"]);
const NOONA_SMOKE_CHANNEL_ID = "1352387716259778570";
const NOONA_SMOKE_TTL_MS = 90000;

const collectErrorText = (error) => {
  const fragments = [];
  let current = error;
  while (current) {
    if (current instanceof Error) {
      fragments.push(current.message);
      current = current.cause;
      continue;
    }
    if (typeof current === "object") {
      if (current?.message) {
        fragments.push(String(current.message));
      }
      if (current?.reason) {
        fragments.push(String(current.reason));
      }
      current = current?.cause;
      continue;
    }
    fragments.push(String(current));
    break;
  }
  return fragments.filter(Boolean).join(" | ");
};

const isGuildMemberIntentFailure = (error) => /4014|disallowed intent|privileged intent|guild[_ ]members|server members/i.test(collectErrorText(error).toLowerCase());

const classifyDiscordStartupFailure = (value) => {
  const text = normalizeString(value).toLowerCase();
  if (/command registration|command sync|slash command|application command/i.test(text)) {
    return "command-sync-failed";
  }
  if (/4014|disallowed intent|privileged intent|message content|guild messages|direct messages/i.test(text)) {
    return "intent-failure";
  }
  if (/token|unauthorized|invalid|401|login/i.test(text)) {
    return "login-failure";
  }
  return text ? "startup-failure" : "";
};

const describeSettledFailure = (settled, label) => {
  if (settled.status === "rejected") {
    return `${label}: ${describeError(settled.reason)}`;
  }
  if (settled.value?.ok === false) {
    const payload = settled.value.payload || {};
    return `${label}: ${normalizeString(payload.error || payload.message, `HTTP ${settled.value.status || "error"}`)}`;
  }
  return "";
};

const messageMentionsBotUser = (message, botUserId) => {
  const id = normalizeString(botUserId);
  if (!id) {
    return false;
  }
  const users = message?.mentions?.users;
  if (typeof users?.has === "function" && users.has(id)) {
    return true;
  }
  if (typeof message?.mentions?.has === "function") {
    try {
      if (message.mentions.has(id)) {
        return true;
      }
    } catch {
      // Discord.js test shims may only implement mentions.users.
    }
  }
  return new RegExp(`<@!?${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`).test(normalizeString(message?.content));
};

const resolveConnectionState = (state) => {
  if (state.connected) {
    return "connected";
  }
  if (state.mode === "degraded") {
    return "degraded";
  }
  if (state.authConfigured) {
    return "disconnected";
  }
  return "missing";
};

const DEFAULT_SETTINGS_RECOVERY_MAX_ATTEMPTS = 6;
const DEFAULT_SETTINGS_RECOVERY_INITIAL_DELAY_MS = 5000;
const DEFAULT_SETTINGS_RECOVERY_MAX_DELAY_MS = 60000;

const resolvePositiveInteger = (value, fallback) => {
  const normalized = Number(value);
  return Number.isInteger(normalized) && normalized > 0 ? normalized : fallback;
};

const createCapabilities = (state, settings) => {
  const authConfigured = Boolean(state.authConfigured);
  const connected = Boolean(state.connected);
  const onboardingConfigured = Boolean(settings.onboarding?.channelId);
  const triviaConfigured = Boolean(settings.trivia?.enabled && settings.trivia?.channelId);
  const noonaChatConfigured = Boolean(settings.noonaChat?.enabled);
  const updatePostsConfigured = Boolean(settings.notifications?.updateChannelId);
  const appaDegradedReason = normalizeString(state.appa?.degradedReason);
  const appaConfigured = Boolean(settings.appa?.enabled) || Boolean(appaDegradedReason && appaDegradedReason !== "disabled-in-settings");
  const appaConnected = Boolean(state.appa?.connected);
  const appaAuthConfigured = Boolean(state.appa?.authConfigured);
  const appaSyncError = normalizeString(state.appa?.syncError);

  const commandSync = !authConfigured
    ? {
      status: "missing",
      detail: "Configure the Discord bot token and client id to register slash commands."
    }
    : state.syncError
      ? {
        status: "degraded",
        detail: state.syncError
      }
      : connected && !state.settingsLoaded && state.settingsError
        ? {
          status: "degraded",
          detail: `Portal is connected, but brokered Discord settings are unavailable: ${state.settingsError}`
        }
      : connected && settings.guildId
        ? {
          status: "available",
          detail: `Portal is connected and synced against guild ${settings.guildId}.`
        }
        : connected
          ? {
            status: "pending",
            detail: "Portal is connected, but slash commands will stay unsynced until a guild id is saved."
          }
          : {
            status: state.mode === "starting" ? "pending" : "disconnected",
            detail: state.error || "Portal is not connected to Discord."
          };

  const directMessages = !authConfigured
    ? {
      status: "missing",
      detail: "Configure the Discord bot token and client id to enable direct messages."
    }
    : connected
      ? {
        status: "available",
        detail: "Portal can receive direct messages, including the owner-only DM-only WeebCentral /downloadall command."
      }
      : {
        status: state.mode === "starting" ? "pending" : "disconnected",
        detail: state.error || "Portal is not connected to Discord."
      };

  const onboarding = !onboardingConfigured
    ? {
      status: "disabled",
      detail: "Set an onboarding channel id to enable guild-join welcome posts."
    }
    : !authConfigured
      ? {
        status: "missing",
        detail: "Configure the Discord bot token and client id before enabling onboarding posts."
      }
      : connected && state.guildMemberEventsEnabled
        ? {
          status: "available",
          detail: "Portal can post the saved onboarding message when a guild member joins."
        }
        : connected
          ? {
            status: "degraded",
            detail: state.warning || "Portal connected without the Server Members intent, so automatic guild-join onboarding is unavailable."
          }
          : {
            status: state.mode === "starting" ? "pending" : "disconnected",
            detail: state.error || "Portal is not connected to Discord."
          };

  const trivia = !triviaConfigured
    ? {
      status: settings.trivia?.enabled ? "pending" : "disabled",
      detail: settings.trivia?.enabled
        ? "Set a trivia channel id to let Noona post trivia rounds."
        : "Discord trivia is disabled."
    }
    : !authConfigured
      ? {
        status: "missing",
        detail: "Configure the Discord bot token and client id before enabling trivia."
      }
      : connected
        ? {
          status: "available",
          detail: `Trivia rounds can post in channel ${settings.trivia.channelId}.`
        }
        : {
          status: state.mode === "starting" ? "pending" : "disconnected",
          detail: state.error || "Portal is not connected to Discord."
        };

  const noonaChat = !noonaChatConfigured
    ? {
      status: "disabled",
      detail: "Noona mention chat is disabled."
    }
    : !authConfigured
      ? {
        status: "missing",
        detail: "Configure the Discord bot token and client id before enabling Noona mention chat."
      }
    : connected
      ? {
        status: "available",
        detail: settings.noonaChat?.allowedChannelIds?.length
          ? `Noona can answer public mentions in ${settings.noonaChat.allowedChannelIds.length} configured channel(s). Message Content intent must also be enabled in Discord.`
          : "Noona can answer public mentions in any configured guild channel. Message Content intent must also be enabled in Discord."
      }
      : {
        status: state.mode === "starting" ? "pending" : "disconnected",
          detail: state.error || "Portal is not connected to Discord."
        };

  return {
    commandSync,
    directMessages,
    onboarding,
    trivia,
    noonaChat,
    appa: !appaConfigured
      ? {
        status: "disabled",
        detail: "Appa admin bot is disabled, so Noona keeps the admin command fallback."
      }
      : appaDegradedReason === "settings-unavailable"
        ? {
          status: "degraded",
          detail: state.appa?.detail || "Portal could not fetch brokered Discord settings."
        }
        : !appaAuthConfigured
        ? {
          status: "missing",
          detail: "Configure the Appa Discord token and client id before enabling the split admin bot."
        }
        : appaSyncError || appaDegradedReason === "command-sync-failed"
          ? {
            status: "degraded",
            detail: appaSyncError || state.appa?.detail || "Appa command sync failed."
          }
          : appaConnected
          ? {
            status: "available",
            detail: "Appa is connected for admin slash commands, admin mentions, downloadall DMs, and Noona review corrections."
          }
          : {
            status: state.appa?.mode === "starting" ? "pending" : "degraded",
            detail: state.appa?.detail || state.appa?.error || "Appa is not connected to Discord."
          },
    updatePosts: !updatePostsConfigured
      ? {
        status: "disabled",
        detail: "Set an update channel id to let Noona post GitHub update summaries."
      }
      : connected
        ? {
          status: "available",
          detail: `Noona can post update summaries in channel ${settings.notifications.updateChannelId}.`
        }
        : {
          status: state.mode === "starting" ? "pending" : "disconnected",
          detail: state.error || "Portal is not connected to Discord."
        }
  };
};

export const createPortalRuntime = ({
  config,
  sage,
  logger,
  clientFactory
}) => {
  let settings = normalizePortalDiscordSettings({}, config.discordDefaults);
  let discord = null;
  let appaDiscord = null;
  let followNotifier = null;
  let onboardingRuntime;
  let guildMemberIntentDenied = false;
  const companion=createCompanion({sage,getClient:()=>discord?.client,getSettings:()=>settings});
  const reviews=createRequestReviews({sage,getClient:()=>discord?.client,logger,publicBaseUrl:config.publicBaseUrl});
  const community=createCommunity({sage,getClient:()=>discord?.client,logger,publicBaseUrl:config.publicBaseUrl});
  let triviaRuntime = null;
  const noonaAiQueue = createAiResponseQueue();
  const appaAiQueue = createAiResponseQueue();
  let startPromise = null;
  let stopPromise = null;
  let lifecycleGeneration = 0;
  const trackedDiscordClients = new Set();
  const legacyBotIdentity = resolveDiscordBotIdentity(config.discordBotPersona);
  const noonaBotIdentity = resolveDiscordBotIdentity("noona");
  const appaBotIdentity = resolveDiscordBotIdentity("appa");
  const settingsRecoveryMaxAttempts = resolvePositiveInteger(
    config.settingsRecoveryMaxAttempts,
    DEFAULT_SETTINGS_RECOVERY_MAX_ATTEMPTS
  );
  const settingsRecoveryInitialDelayMs = resolvePositiveInteger(
    config.settingsRecoveryInitialDelayMs,
    DEFAULT_SETTINGS_RECOVERY_INITIAL_DELAY_MS
  );
  const settingsRecoveryMaxDelayMs = resolvePositiveInteger(
    config.settingsRecoveryMaxDelayMs,
    DEFAULT_SETTINGS_RECOVERY_MAX_DELAY_MS
  );
  let settingsRecoveryTimer = null;
  let state = {
    mode: config.discordToken && config.discordClientId ? "idle" : "disabled",
    connected: false,
    authConfigured: Boolean(config.discordToken && config.discordClientId),
    settingsLoaded: false,
    settingsError: null,
    settingsRecoveryAttempts: 0,
    settingsRecoveryMaxAttempts,
    settingsRecoveryNextAt: null,
    settingsRecoveryExhausted: false,
    splitEnabled: false,
    appa: {
      mode: config.appaDiscordToken && config.appaDiscordClientId ? "idle" : "disabled",
      connected: false,
      authConfigured: Boolean(config.appaDiscordToken && config.appaDiscordClientId),
      envConfigured: Boolean(config.appaDiscordToken && config.appaDiscordClientId),
      tokenConfigured: Boolean(config.appaDiscordToken),
      clientIdConfigured: Boolean(config.appaDiscordClientId),
      settingsEnabled: false,
      degradedReason: null,
      enabled: false,
      registeredGuildId: "",
      registeredCount: 0,
      registeredGlobalCount: 0,
      registeredGuildCount: 0,
      error: null,
      syncError: null,
      requestedIntents: [],
      requestedPartials: [],
      lastMentionAt: null,
      lastMentionChannelId: null,
      lastMentionUserId: null,
      lastMentionError: null,
      lastMentionGateRejectedAt: null,
      lastMentionGateRejectedReason: null,
      lastMentionGateRejectedChannelId: null,
      lastMentionGateRejectedUserId: null,
      lastReviewAt: null,
      lastReviewVerdict: null,
      lastReviewSeverity: null,
      lastCorrectionAt: null,
      lastCorrectionError: null,
      lastBotAvatarSyncAt: null,
      lastBotAvatarSyncStatus: null,
      lastBotAvatarSyncError: null,
      lastMentionDegradedAt: null,
      lastMentionDegradedReason: null,
      lastMentionDeliveryIssueAt: null,
      lastMentionDeliveryIssue: null
    },
    guildId: settings.guildId,
    registeredGuildId: "",
    error: null,
    syncError: null,
    warning: null,
    lastSyncAt: null,
    registeredCount: 0,
    registeredGlobalCount: 0,
    registeredGuildCount: 0,
    guildMemberEventsEnabled: false,
    requestedIntents: [],
    requestedPartials: [],
    lastDirectMessageReceivedAt: null,
    operationalDelivery: {},
    lastDownloadAllHandledAt: null,
    lastDownloadAllError: null,
    lastDownloadAllSource: null,
    botIdentity: legacyBotIdentity.id,
    lastBotAvatarSyncAt: null,
    lastBotAvatarSyncStatus: null,
    lastBotAvatarSyncError: null,
    lastNoonaMentionAt: null,
    lastNoonaMentionChannelId: null,
    lastNoonaMentionUserId: null,
    lastNoonaMentionError: null,
    lastNoonaMentionDegradedAt: null,
    lastNoonaMentionDegradedReason: null,
    lastNoonaMentionDeliveryIssueAt: null,
    lastNoonaMentionDeliveryIssue: null,
    lastNoonaSmokePostAt: null,
    lastNoonaSmokePostChannelId: null,
    lastNoonaSmokePostMessageId: null,
    lastNoonaSmokeConsumedAt: null
  };
  let brandName = "Scriptarr";
  const noonaSmokeNonces = new Map();
  const moderationRuntime = createModerationRuntime({sage, getSettings: () => settings, getDiscord: () => appaDiscord, logger});

  const trackDiscordClient = (client) => {
    if (client && typeof client.destroy === "function") {
      trackedDiscordClients.add(client);
    }
    return client;
  };

  const cleanupRuntimePieces = async ({cancelQueues = false} = {}) => {
    if (cancelQueues) {
      noonaAiQueue.cancelAll?.("Portal runtime stopped.");
      appaAiQueue.cancelAll?.("Portal runtime stopped.");
    }
    moderationRuntime.stop();
    await followNotifier?.stop?.();
    followNotifier = null;
    onboardingRuntime?.stop();
    companion.stop();
    reviews.stop();
    community.stop();
    triviaRuntime?.stop?.();
    triviaRuntime = null;
    for (const client of trackedDiscordClients) {
      try {
        client?.destroy?.();
      } catch (error) {
        logger?.warn?.("Portal Discord client cleanup failed.", {error});
      }
    }
    trackedDiscordClients.clear();
    appaDiscord = null;
    discord = null;
  };

  const isCurrentLifecycle = (generation) => generation === lifecycleGeneration;

  const createCommands = (triviaSubcommandScope = "all") => createPortalCommands({
    sage,
    publicBaseUrl: config.publicBaseUrl,
    getBrandName: () => brandName,
    getSettings: () => settings,
    logger,
    onRuntimeEvent: (event) => recordRuntimeEvent(event),
    onTriviaStart: (payload) => triviaRuntime?.startRoundNow(payload),
    onTriviaStop: (payload) => triviaRuntime?.stopRound(payload),
    onTriviaLeaderboard: (windowName) => triviaRuntime?.postLeaderboard(windowName),
    triviaSubcommandScope,
    aiQueue: noonaAiQueue
  });
  const commands = createCommands("all");
  const noonaCommands = filterCommandMap(createCommands("reader"), NOONA_SPLIT_COMMANDS);
  const appaCommands = filterCommandMap(createCommands("admin"), APPA_SPLIT_COMMANDS);
  community.register(commands);
  community.register(appaCommands);

  const roleManager = createRoleManager({
    getSettings: () => settings
  });
  const appaRoleManager = createRoleManager({
    staffOnly: true,
    getSettings: () => settings,
    getCommandSettings: (currentSettings, commandName) => currentSettings?.appa?.commands?.[commandName] || {}
  });

  const isAppaSplitEnabled = () =>
    settings.appa?.enabled === true && Boolean(config.appaDiscordToken && config.appaDiscordClientId);

  const appaSettings = () => ({
    ...settings,
    commands: settings.appa?.commands || {}
  });

  const buildAppaDiagnostics = (sourceState = state) => {
    const settingsEnabled = settings.appa?.enabled === true;
    const tokenConfigured = Boolean(config.appaDiscordToken);
    const clientIdConfigured = Boolean(config.appaDiscordClientId);
    const envConfigured = tokenConfigured && clientIdConfigured;
    const splitWanted = settingsEnabled && envConfigured;
    const startupReason = classifyDiscordStartupFailure(sourceState.appa?.error || "");
    const syncError = normalizeString(sourceState.appa?.syncError);
    const degradedReason = syncError
      ? "command-sync-failed"
      : sourceState.appa?.connected
        ? null
        : !sourceState.settingsLoaded && sourceState.settingsError
        ? "settings-unavailable"
        : !settingsEnabled
          ? "disabled-in-settings"
          : !envConfigured
            ? "missing-env"
            : syncError
              ? "command-sync-failed"
              : startupReason || (splitWanted ? "not-started" : null);
    return {
      settingsEnabled,
      envConfigured,
      tokenConfigured,
      clientIdConfigured,
      splitWanted,
      mentionGateRejectedReason: normalizeString(sourceState.appa?.lastMentionGateRejectedReason),
      degradedReason,
      detail: degradedReason === "command-sync-failed"
        ? syncError || sourceState.appa?.error || "Appa command sync failed."
        : sourceState.appa?.connected
          ? "Appa is connected."
        : degradedReason === "settings-unavailable"
          ? sourceState.settingsError
          : degradedReason === "disabled-in-settings"
            ? "Appa is disabled in the brokered Discord settings."
            : degradedReason === "missing-env"
              ? "Appa requires SCRIPTARR_APPA_DISCORD_TOKEN and SCRIPTARR_APPA_DISCORD_CLIENT_ID."
              : sourceState.appa?.error || ""
    };
  };

  const pruneNoonaSmokeNonces = (now = Date.now()) => {
    for (const [nonce, entry] of noonaSmokeNonces.entries()) {
      if (!entry?.expiresAtMs || entry.expiresAtMs <= now) {
        noonaSmokeNonces.delete(nonce);
      }
    }
  };

  const consumeNoonaSmokeNonce = (message) => {
    pruneNoonaSmokeNonces();
    const appaBotUserId = normalizeString(appaDiscord?.client?.user?.id);
    if (!appaBotUserId || normalizeString(message?.author?.id) !== appaBotUserId) {
      return false;
    }
    const channelId = normalizeString(message?.channelId || message?.channel?.id);
    if (channelId !== NOONA_SMOKE_CHANNEL_ID) {
      return false;
    }
    const nonce = normalizeString(/\[smoke:([a-f0-9-]{16,})\]/i.exec(normalizeString(message?.content))?.[1]);
    const entry = nonce ? noonaSmokeNonces.get(nonce) : null;
    if (!entry || entry.channelId !== channelId || entry.expiresAtMs <= Date.now()) {
      noonaSmokeNonces.delete(nonce);
      return false;
    }
    noonaSmokeNonces.delete(nonce);
    state = {
      ...state,
      lastNoonaSmokeConsumedAt: new Date().toISOString()
    };
    return true;
  };

  const prepareNoonaMentionPrompt = ({prompt}) =>
    normalizeString(prompt).replace(/\[smoke:[^\]]+\]/gi, "").replace(/\s+/g, " ").trim();

  const handleNoonaReviewCandidate = async (candidate = {}) => {
    if (!isAppaSplitEnabled() || settings.appa?.reviewEnabled === false || settings.appa?.correctionMode === "off" || !appaDiscord) {
      return null;
    }
    const {message: _message, ...reviewPayload} = candidate;
    let result = null;
    try {
      result = await appaAiQueue.run(({signal}) => sage.reviewNoonaReply?.({
        ...reviewPayload,
        reviewEnabled: settings.appa.reviewEnabled,
        correctionMode: settings.appa.correctionMode
      }, {signal}));
    } catch (error) {
      if (isAiResponseQueueCancelError(error)) {
        return;
      }
      throw error;
    }
    const payload = result?.payload || {};
    const decision = payload.decision || {};
    const correctionDiscord = settings.appa?.adminRoleIds?.length ? discord : appaDiscord;
    let corrected = false;
    let correctionError = "";
    if (correctionDiscord && result?.ok && payload.shouldCorrect && normalizeString(payload.correctionText || decision.correctionText)) {
      try {
        const privateReport = settings.appa?.adminRoleIds?.length ? settings.appa?.moderation?.reportChannelId : "";
        const correctionMessage = await correctionDiscord.sendChannelMessage(candidate.channelId, {
          content: (settings.appa?.adminRoleIds?.length ? "Correction: " : "") + normalizeString(payload.correctionText || decision.correctionText),
          allowedMentions: {parse: [], repliedUser: false},
          ...(candidate.replyMessageId || candidate.messageId ? {
            reply: {
              messageReference: candidate.replyMessageId || candidate.messageId,
              failIfNotExists: false
            }
          } : {})
        });
        if (privateReport) await appaDiscord.sendChannelMessage(privateReport, {content: `Noona corrected a reply: https://discord.com/channels/${candidate.guildId}/${candidate.channelId}/${correctionMessage.id}`, allowedMentions: {parse: []}}).catch(() => null);
        await sage.recordNoonaReviewDelivery?.({
          guildId: candidate.guildId,
          channelId: candidate.channelId,
          messageId: candidate.messageId,
          replyMessageId: candidate.replyMessageId,
          correctionMessageId: normalizeString(correctionMessage?.id),
          delivered: true
        }).catch(() => null);
        corrected = true;
      } catch (error) {
        correctionError = describeError(error);
        await sage.recordNoonaReviewDelivery?.({
          guildId: candidate.guildId,
          channelId: candidate.channelId,
          messageId: candidate.messageId,
          replyMessageId: candidate.replyMessageId,
          delivered: false,
          error: correctionError
        }).catch(() => null);
        logger?.warn?.("Portal Appa correction post failed.", {error});
      }
    }
    recordRuntimeEvent({
      type: "appa-review",
      at: new Date().toISOString(),
      verdict: normalizeString(decision.verdict, payload.verdict),
      severity: normalizeString(decision.severity, payload.severity),
      corrected,
      error: correctionError || normalizeString(payload.error)
    });
    return {
      ok: result?.ok === true,
      payload,
      decision,
      corrected,
      correctionError
    };
  };

  const isNoonaLedAppaFollowupAllowed = ({message, guildId, channelId} = {}) => {
    if (!isAppaSplitEnabled() || !appaDiscord || settings.appa?.enabled !== true) {
      return false;
    }
    const configuredGuildId = normalizeString(settings.guildId);
    if (configuredGuildId && normalizeString(guildId) !== configuredGuildId) {
      return false;
    }
    const allowedChannelIds = Array.isArray(settings.appa?.adminMentionChannelIds)
      ? settings.appa.adminMentionChannelIds.map((entry) => normalizeString(entry)).filter(Boolean)
      : [];
    if (allowedChannelIds.length && !allowedChannelIds.includes(normalizeString(channelId))) {
      return false;
    }
    const access = appaRoleManager.checkAccess({
      guildId,
      guild: message?.guild,
      user: message?.author,
      member: message?.member
    }, "status", {});
    return access.allowed === true;
  };

  const createAppaRelayMessage = (candidate = {}) => {
    const message = candidate.message || {};
    const channelId = normalizeString(candidate.channelId || message.channelId || message.channel?.id);
    const appaBotUserId = normalizeString(appaDiscord?.client?.user?.id);
    const content = `<@${appaBotUserId}> ${normalizeString(candidate.prompt)}`.trim();
    const relayPayload = (payload = {}) => ({
      ...(payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {content: normalizeString(payload)}),
      ...(message.id ? {
        reply: {
          messageReference: normalizeString(message.id),
          failIfNotExists: false
        }
      } : {})
    });
    return {
      ...message,
      client: appaDiscord?.client,
      content,
      mentions: {
        users: new Set(appaBotUserId ? [appaBotUserId] : []),
        has: (id) => normalizeString(id) === appaBotUserId
      },
      channel: {
        ...(message.channel || {}),
        id: channelId,
        sendTyping: async () => {},
        send: async (payload) => appaDiscord.sendChannelMessage(channelId, payload)
      },
      reply: async (payload) => appaDiscord.sendChannelMessage(channelId, relayPayload(payload)),
      __noonaLedAppa: {
        prompt: normalizeString(candidate.prompt),
        noonaOk: candidate.noonaOk === true,
        noonaErrorReason: normalizeString(candidate.noonaErrorReason),
        noonaReply: normalizeString(candidate.reply),
        noonaReplyMessageId: normalizeString(candidate.replyMessageId)
      }
    };
  };

  const handleNoonaLedAppaFollowup = async (candidate = {}) => {
    if (!isNoonaLedAppaFollowupAllowed(candidate)) {
      recordRuntimeEvent({
        type: "appa-chat-rejected",
        at: new Date().toISOString(),
        reason: "noona-led-gate-denied",
        authorId: normalizeString(candidate.user?.discordUserId || candidate.message?.author?.id),
        channelId: normalizeString(candidate.channelId)
      });
      return false;
    }
    const appaFollowupHandler = createAppaMentionHandler({
      getSettings: appaSettings,
      getBotUserId: () => normalizeString(appaDiscord?.client?.user?.id),
      sage,
      roleManager: appaRoleManager,
      logger,
      onRuntimeEvent: recordRuntimeEvent,
      getPeerBotUserIds: () => [normalizeString(discord?.client?.user?.id)].filter(Boolean),
      allowPeerBotMentions: true,
      replyOnAccessDenied: false,
      preparePrompt: ({message}) => normalizeString(message?.__noonaLedAppa?.prompt),
      buildExtraPayload: ({message}) => ({
        source: "discord-noona-appa-dual-mention",
        noona: {
          ok: message?.__noonaLedAppa?.noonaOk === true,
          errorReason: normalizeString(message?.__noonaLedAppa?.noonaErrorReason),
          reply: normalizeString(message?.__noonaLedAppa?.noonaReply).slice(0, 1200),
          replyMessageId: normalizeString(message?.__noonaLedAppa?.noonaReplyMessageId)
        }
      }),
      aiQueue: appaAiQueue
    });
    return appaFollowupHandler(createAppaRelayMessage(candidate));
  };

  const recordRuntimeEvent = (event = {}) => {
    if (!event?.type) {
      return;
    }

    if (event.type === "operations-delivery") {
      const key = event.persona + (event.dm ? "DM" : "Guild");
      state = {...state, operationalDelivery: {...state.operationalDelivery,
        [key]: {at: new Date().toISOString(), status: event.status}}};
      return;
    }

    if (event.type === "dm-message-received") {
      state = {
        ...state,
        lastDirectMessageReceivedAt: event.at || new Date().toISOString()
      };
      return;
    }

    if (event.type === "downloadall-handled") {
      state = {
        ...state,
        lastDownloadAllHandledAt: event.at || new Date().toISOString(),
        lastDownloadAllSource: normalizeString(event.source),
        ...(event.status === "started" ? {} : {lastDownloadAllError: null})
      };
      return;
    }

    if (event.type === "downloadall-error") {
      state = {
        ...state,
        lastDownloadAllHandledAt: event.at || new Date().toISOString(),
        lastDownloadAllSource: normalizeString(event.source),
        lastDownloadAllError: normalizeString(event.message)
      };
      return;
    }

    if (event.type === "downloadall-reaction") {
      state = {
        ...state,
        lastDownloadAllHandledAt: event.at || new Date().toISOString(),
        lastDownloadAllSource: "reaction",
        lastDownloadAllError: null
      };
      return;
    }

    if (event.type === "trivia-round-started") {
      state = {
        ...state,
        lastTriviaRoundStartedAt: event.at || new Date().toISOString(),
        lastTriviaRoundId: normalizeString(event.roundId)
      };
      return;
    }

    if (event.type === "avatar-sync") {
      if (event.clientIdentity === "appa") {
        state = {
          ...state,
          appa: {
            ...state.appa,
            lastBotAvatarSyncAt: event.at || new Date().toISOString(),
            lastBotAvatarSyncStatus: normalizeString(event.status),
            lastBotAvatarSyncError: event.status === "failed" ? normalizeString(event.reason) : null
          }
        };
        return;
      }
      state = {
        ...state,
        botIdentity: normalizeString(event.identity, legacyBotIdentity.id),
        lastBotAvatarSyncAt: event.at || new Date().toISOString(),
        lastBotAvatarSyncStatus: normalizeString(event.status),
        lastBotAvatarSyncError: event.status === "failed" ? normalizeString(event.reason) : null
      };
      return;
    }

    if (event.type === "appa-chat-handled") {
      state = {
        ...state,
        appa: {
          ...state.appa,
          lastMentionAt: event.at || new Date().toISOString(),
          lastMentionChannelId: normalizeString(event.channelId),
          lastMentionUserId: normalizeString(event.authorId),
          lastMentionError: null,
          lastMentionDegradedAt: event.degraded ? event.at || new Date().toISOString() : state.appa.lastMentionDegradedAt,
          lastMentionDegradedReason: event.degraded ? normalizeString(event.degradedReason, "oracle.degraded") : null
        }
      };
      return;
    }

    if (event.type === "appa-chat-delivery-degraded") {
      state = {
        ...state,
        appa: {
          ...state.appa,
          lastMentionDeliveryIssueAt: event.at || new Date().toISOString(),
          lastMentionDeliveryIssue: normalizeString(event.reason, "delivery-degraded")
        }
      };
      return;
    }

    if (event.type === "appa-chat-error") {
      state = {
        ...state,
        appa: {
          ...state.appa,
          lastMentionAt: event.at || new Date().toISOString(),
          lastMentionChannelId: normalizeString(event.channelId),
          lastMentionUserId: normalizeString(event.authorId),
          lastMentionError: normalizeString(event.message)
        }
      };
      return;
    }

    if (event.type === "appa-chat-rejected") {
      state = {
        ...state,
        appa: {
          ...state.appa,
          lastMentionGateRejectedAt: event.at || new Date().toISOString(),
          lastMentionGateRejectedReason: normalizeString(event.reason, "mention-gate-rejection"),
          lastMentionGateRejectedChannelId: normalizeString(event.channelId),
          lastMentionGateRejectedUserId: normalizeString(event.authorId)
        }
      };
      return;
    }

    if (event.type === "appa-review") {
      state = {
        ...state,
        appa: {
          ...state.appa,
          lastReviewAt: event.at || new Date().toISOString(),
          lastReviewVerdict: normalizeString(event.verdict),
          lastReviewSeverity: normalizeString(event.severity),
          lastCorrectionAt: event.corrected ? event.at || new Date().toISOString() : state.appa.lastCorrectionAt,
          lastCorrectionError: event.error ? normalizeString(event.error) : null
        }
      };
      return;
    }

    if (event.type === "noona-chat-handled" || event.type === "noona-chat-rate-limited") {
      state = {
        ...state,
        lastNoonaMentionAt: event.at || new Date().toISOString(),
        lastNoonaMentionChannelId: normalizeString(event.channelId),
        lastNoonaMentionUserId: normalizeString(event.authorId),
        lastNoonaMentionError: null,
        lastNoonaMentionDegradedAt: event.degraded ? event.at || new Date().toISOString() : state.lastNoonaMentionDegradedAt,
        lastNoonaMentionDegradedReason: event.degraded ? normalizeString(event.degradedReason, "oracle.degraded") : null
      };
      return;
    }

    if (event.type === "noona-chat-delivery-degraded") {
      state = {
        ...state,
        lastNoonaMentionDeliveryIssueAt: event.at || new Date().toISOString(),
        lastNoonaMentionDeliveryIssue: normalizeString(event.reason, "delivery-degraded")
      };
      return;
    }

    if (event.type === "noona-chat-error") {
      state = {
        ...state,
        lastNoonaMentionAt: event.at || new Date().toISOString(),
        lastNoonaMentionChannelId: normalizeString(event.channelId),
        lastNoonaMentionUserId: normalizeString(event.authorId),
        lastNoonaMentionError: normalizeString(event.message)
      };
      return;
    }

    if (event.type === "disconnect" || event.type === "login-error") {
      if (event.clientIdentity === "appa") {
        state = {
          ...state,
          appa: {
            ...state.appa,
            connected: false,
            mode: "degraded",
            error: normalizeString(event.message || describeError(event.error)),
            syncError: null
          }
        };
        return;
      }
      state = {
        ...state,
        connected: false,
        mode: "degraded",
        error: normalizeString(event.message || describeError(event.error)),
        syncError: null
      };
      return;
    }

    if (event.type === "command-sync-error") {
      if (event.clientIdentity === "appa") {
        state = {
          ...state,
          appa: {
            ...state.appa,
            syncError: normalizeString(event.message || describeError(event.error))
          }
        };
        return;
      }
      state = {
        ...state,
        syncError: normalizeString(event.message || describeError(event.error))
      };
      return;
    }

    if (event.type === "client-error" || event.type === "shard-error") {
      const message = normalizeString(event.message || describeError(event.error));
      if (event.clientIdentity === "appa") {
        state = {
          ...state,
          appa: state.appa.connected
            ? {
              ...state.appa,
              warning: message || state.appa.warning
            }
            : {
              ...state.appa,
              mode: "degraded",
              error: message || state.appa.error
            }
        };
        return;
      }
      state = state.connected
        ? {
          ...state,
          warning: message || state.warning
        }
        : {
          ...state,
          mode: "degraded",
          error: message || state.error
        };
    }
  };

  const clearSettingsRecovery = ({resetAttempts = true} = {}) => {
    if (settingsRecoveryTimer) {
      clearTimeout(settingsRecoveryTimer);
      settingsRecoveryTimer = null;
    }
    state = {
      ...state,
      ...(resetAttempts ? {settingsRecoveryAttempts: 0} : {}),
      settingsRecoveryMaxAttempts,
      settingsRecoveryNextAt: null,
      settingsRecoveryExhausted: false
    };
  };

  const scheduleSettingsRecovery = (reason = "settings-unavailable") => {
    if (!state.authConfigured || state.settingsLoaded || settingsRecoveryTimer) {
      return;
    }
    if (state.settingsRecoveryAttempts >= settingsRecoveryMaxAttempts) {
      state = {
        ...state,
        settingsRecoveryMaxAttempts,
        settingsRecoveryNextAt: null,
        settingsRecoveryExhausted: true
      };
      logger?.warn?.("Portal Discord settings recovery exhausted.", {
        reason,
        attempts: state.settingsRecoveryAttempts,
        maxAttempts: settingsRecoveryMaxAttempts,
        settingsError: state.settingsError
      });
      return;
    }

    const nextAttempt = state.settingsRecoveryAttempts + 1;
    const delayMs = Math.min(
      settingsRecoveryMaxDelayMs,
      settingsRecoveryInitialDelayMs * (2 ** state.settingsRecoveryAttempts)
    );
    const nextAt = new Date(Date.now() + delayMs).toISOString();
    state = {
      ...state,
      settingsRecoveryMaxAttempts,
      settingsRecoveryNextAt: nextAt,
      settingsRecoveryExhausted: false
    };
    logger?.warn?.("Portal Discord settings unavailable; scheduled recovery.", {
      reason,
      attempt: nextAttempt,
      maxAttempts: settingsRecoveryMaxAttempts,
      nextAt,
      settingsError: state.settingsError
    });
    settingsRecoveryTimer = setTimeout(() => {
      settingsRecoveryTimer = null;
      state = {
        ...state,
        settingsRecoveryAttempts: state.settingsRecoveryAttempts + 1,
        settingsRecoveryMaxAttempts,
        settingsRecoveryNextAt: null
      };
      void refreshSettings({source: "settings-recovery"}).catch((error) => {
        logger?.warn?.("Portal Discord settings recovery attempt failed.", {
          attempt: state.settingsRecoveryAttempts,
          maxAttempts: settingsRecoveryMaxAttempts,
          error
        });
        scheduleSettingsRecovery("settings-recovery-failed");
      });
    }, delayMs);
    settingsRecoveryTimer.unref?.();
  };

  const runSettingsPhase = async (phase, operation) => {
    const startedAt = Date.now();
    try {
      const result = await operation();
      logger?.info?.("Portal Discord settings phase completed.", {
        phase,
        durationMs: Date.now() - startedAt,
        ok: result?.ok !== false,
        status: result?.status || null
      });
      return result;
    } catch (error) {
      logger?.warn?.("Portal Discord settings phase failed.", {
        phase,
        durationMs: Date.now() - startedAt,
        error
      });
      throw error;
    }
  };

  const refreshSettings = async (_options = {}) => {
    const [settingsResponse, brandingResponse] = await Promise.allSettled([
      runSettingsPhase("discord-settings", () => sage.getDiscordSettings()),
      runSettingsPhase("branding", () => (
        typeof sage.getBranding === "function" ? sage.getBranding() : Promise.resolve({ok: false, payload: null})
      ))
    ]);
    const settingsError = describeSettledFailure(settingsResponse, "Discord settings");
    if (settingsResponse.status === "fulfilled" && settingsResponse.value.ok) {
      settings = normalizePortalDiscordSettings(settingsResponse.value.payload, config.discordDefaults);
    }
    if (brandingResponse.status === "fulfilled" && brandingResponse.value.ok) {
      brandName = normalizeBrandName(brandingResponse.value.payload?.siteName);
    }
    state = {
      ...state,
      guildId: settings.guildId,
      settingsLoaded: !settingsError,
      settingsError: settingsError || null,
      appa: {
        ...state.appa,
        enabled: settings.appa?.enabled === true,
        settingsEnabled: settings.appa?.enabled === true,
        envConfigured: Boolean(config.appaDiscordToken && config.appaDiscordClientId),
        tokenConfigured: Boolean(config.appaDiscordToken),
        clientIdConfigured: Boolean(config.appaDiscordClientId)
      }
    };
    if (settingsError) {
      scheduleSettingsRecovery("settings-refresh-failed");
    } else {
      clearSettingsRecovery();
    }
    if (discord && state.connected) {
      const wantsSplit = isAppaSplitEnabled();
      const hasSplit = Boolean(state.splitEnabled && appaDiscord && state.appa?.connected);
      const needsMemberEvents = !settingsError
        && Boolean(settings.onboarding.channelId || settings.onboarding.autoReaderRoleEnabled)
        && !state.guildMemberEventsEnabled && !guildMemberIntentDenied;
      if (wantsSplit !== hasSplit || needsMemberEvents) {
        logger?.info?.("Portal Discord capabilities changed; restarting clients.", {
          wantsSplit,
          hasSplit,
          needsMemberEvents
        });
        await stop();
        await start();
        return settings;
      }
      try {
        const sync = await discord.registerCommands();
        let appaSync = null;
        let appaSyncError = "";
        if (appaDiscord && state.appa?.connected) {
          try {
            appaSync = await appaDiscord.registerCommands();
          } catch (error) {
            appaSyncError = describeError(error);
          }
        }
        await triviaRuntime?.refreshSettings?.();
        state = {
          ...state,
          lastSyncAt: new Date().toISOString(),
          registeredCount: sync.registered,
          registeredGlobalCount: sync.registeredGlobal || 0,
          registeredGuildCount: sync.registeredGuild || 0,
          registeredGuildId: sync.guildId || settings.guildId || "",
          syncError: null,
          splitEnabled: isAppaSplitEnabled(),
          appa: {
            ...state.appa,
            enabled: settings.appa?.enabled === true,
            settingsEnabled: settings.appa?.enabled === true,
            ...(appaSync ? {
              mode: "ready",
              connected: true,
              registeredCount: appaSync.registered,
              registeredGlobalCount: appaSync.registeredGlobal || 0,
              registeredGuildCount: appaSync.registeredGuild || 0,
              registeredGuildId: appaSync.guildId || settings.guildId || "",
              syncError: null
            } : appaSyncError ? {
              syncError: appaSyncError
            } : {})
          }
        };
      } catch (error) {
        state = {
          ...state,
          syncError: describeError(error),
          registeredGuildId: settings.guildId || ""
        };
      }
    }
    return settings;
  };

  const startDiscordClient = async ({enableGuildMemberEvents, splitOverride = null, generation}) => {
    let nextDiscord;
    const readerActions = createReaderActions({sage, getSettings: () => settings, getDiscord: () => nextDiscord, roleManager, publicBaseUrl: config.publicBaseUrl});
    const splitEnabled = splitOverride == null ? isAppaSplitEnabled() : Boolean(splitOverride);
    const operations = {companion, getSettings: () => settings, sage, persona: "Noona", onRuntimeEvent: recordRuntimeEvent};
    const operationalDm = createOperationalChatHandler({...operations, directMessagesOnly: true});
    const legacyDm = splitEnabled ? null : createDirectMessageHandler({getSettings: () => settings, sage, logger, onRuntimeEvent: recordRuntimeEvent});
    const noonaMentionHandler = createNoonaMentionHandler({
      companion,
      getSettings: () => settings,
      getBotUserId: () => normalizeString(nextDiscord?.client?.user?.id),
      sage,
      roleManager,
      logger,
      onRuntimeEvent: recordRuntimeEvent,
      onReviewCandidate: handleNoonaReviewCandidate,
      onPeerMentionFollowup: handleNoonaLedAppaFollowup,
      getPeerBotUserIds: () => [normalizeString(appaDiscord?.client?.user?.id)].filter(Boolean),
      isPeerMentionAllowed: isNoonaLedAppaFollowupAllowed,
      allowBotAuthoredMessage: consumeNoonaSmokeNonce,
      preparePrompt: prepareNoonaMentionPrompt,
      publicBaseUrl: config.publicBaseUrl,
      aiQueue: noonaAiQueue
    });
    nextDiscord = trackDiscordClient(await createDiscordClient({
      token: config.discordToken,
      clientId: config.discordClientId,
      commandMap: splitEnabled ? noonaCommands : commands,
      componentHandler: async interaction => await companion.handle(interaction,(splitEnabled?noonaCommands:commands).get("request"),roleManager) || await reviews.handle(interaction,(splitEnabled?noonaCommands:commands).get("request"),roleManager) || await community.handle(interaction) || await handleOperationsButton(interaction, operations)
        || await handleNewsInteraction(interaction, operations)
        || await handleNoonaCard({interaction, discord: nextDiscord, settings, sage, publicBaseUrl: config.publicBaseUrl})
        || await triviaRuntime?.handleComponent?.(interaction) || await readerActions.component(interaction),
      reactionRemoveHandler: (reaction, user) => readerActions.reaction(reaction, user, true),
      roleManager,
      getSettings: () => settings,
      directMessageHandler: async message => await legacyDm?.(message) || await operationalDm(message) || await companion.dm(message),
      guildMessageUpdateHandler: message => moderationRuntime.screen(message),
      guildMessageHandler: async (message) => {
        if (community.isRequests(message.channelId)) return moderationRuntime.screen(message);
        if (await noonaMentionHandler(message, {operationsOnly: true})) return;
        try {const assessment = await moderationRuntime.screen(message);
          if (!assessment.allowed && settings.appa?.moderation?.mode === "enforce") return;
        } catch {if (settings.appa?.moderation?.enabled && settings.appa?.moderation?.mode === "enforce") return;}
        const handledByNoona = await noonaMentionHandler(message);
        const mentionsPortalBot = [nextDiscord?.client?.user?.id, appaDiscord?.client?.user?.id]
          .some((botUserId) => messageMentionsBotUser(message, botUserId));
        if (!handledByNoona && !mentionsPortalBot) {
          await triviaRuntime?.handleGuildMessage?.(message);
        }
      },
      reactionHandler: async (reaction, user) => {
        if (await readerActions.reaction(reaction, user)) return;
        if (splitEnabled) return;
        const emoji = normalizeString(reaction?.emoji?.name || reaction?.emoji || "");
        if (![DOWNLOADALL_APPROVE_REACTION, DOWNLOADALL_DENY_REACTION].includes(emoji)) {
          return;
        }
        const userId = normalizeString(user?.id);
        if (!userId || user?.bot || userId !== normalizeString(settings.superuserId)) {
          return;
        }
        const messageId = normalizeString(reaction?.message?.id || reaction?.messageId);
        if (!messageId) {
          return;
        }
        const result = await sage.decideDownloadAllPrompt({
          messageId,
          userId,
          emoji
        });
        const payload = result?.payload || {};
        if (payload.message) {
          await nextDiscord.sendDirectMessage(userId, {content: payload.message});
        }
        recordRuntimeEvent({
          type: "downloadall-reaction",
          requestedBy: userId,
          status: payload.status || (result?.ok ? "handled" : "failed"),
          message: payload.message || payload.error || ""
        });
      },
      guildMemberAddHandler: enableGuildMemberEvents ? member => onboardingRuntime?.member(member) : null,
      guildMemberUpdateHandler: enableGuildMemberEvents ? (member, screeningCompleted) => onboardingRuntime?.member(member, true, screeningCompleted) : null,
      enableGuildMemberEvents,
      botIdentity: splitEnabled ? noonaBotIdentity : legacyBotIdentity,
      avatarMode: config.discordAvatarMode,
      onRuntimeEvent: (event) => recordRuntimeEvent({...event, clientIdentity: "noona"}),
      logger,
      clientFactory
    }));
    discord = nextDiscord;
    if (!isCurrentLifecycle(generation)) {
      nextDiscord.destroy?.();
      trackedDiscordClients.delete(nextDiscord);
      throw new Error("Portal runtime start was superseded.");
    }

    const sync = await nextDiscord.login();
    await community.start();
    reviews.start();
    companion.start();
    onboardingRuntime?.stop();
    onboardingRuntime = createOnboardingRuntime({discord: nextDiscord, sage, getSettings: () => settings, publicBaseUrl: config.publicBaseUrl, getBrandName: () => brandName, logger});
    if (enableGuildMemberEvents) await onboardingRuntime.start();
    return {nextDiscord, sync};
  };

  const startAppaClient = async (generation) => {
    let nextAppa;
    const operations = {getSettings: () => settings, sage, persona: "Appa", onRuntimeEvent: recordRuntimeEvent};
    const operationalDm = createOperationalChatHandler({...operations, directMessagesOnly: true});
    const legacyDm = createDirectMessageHandler({getSettings: appaSettings, sage, logger, onRuntimeEvent: recordRuntimeEvent});
    const appaMentionHandler = createAppaMentionHandler({
      getSettings: () => settings,
      getBotUserId: () => normalizeString(nextAppa?.client?.user?.id),
      sage,
      roleManager: appaRoleManager,
      logger,
      onRuntimeEvent: recordRuntimeEvent,
      getPeerBotUserIds: () => [normalizeString(discord?.client?.user?.id)].filter(Boolean),
      aiQueue: appaAiQueue
    });
    nextAppa = trackDiscordClient(await createDiscordClient({
      token: config.appaDiscordToken,
      clientId: config.appaDiscordClientId,
      commandMap: appaCommands,
      componentHandler: async interaction => await handleOperationsButton(interaction, operations) || await moderationRuntime.component(interaction),
      roleManager: appaRoleManager,
      getSettings: appaSettings,
      directMessageHandler: async message => await legacyDm(message) || await operationalDm(message),
      guildMessageHandler: message=>community.isRequests(message.channelId)?undefined:appaMentionHandler(message),
      reactionHandler: async (reaction, user) => {
        const emoji = normalizeString(reaction?.emoji?.name || reaction?.emoji || "");
        if (![DOWNLOADALL_APPROVE_REACTION, DOWNLOADALL_DENY_REACTION].includes(emoji)) {
          return;
        }
        const userId = normalizeString(user?.id);
        if (!userId || user?.bot || userId !== normalizeString(settings.superuserId)) {
          return;
        }
        const messageId = normalizeString(reaction?.message?.id || reaction?.messageId);
        if (!messageId) {
          return;
        }
        const result = await sage.decideDownloadAllPrompt({
          messageId,
          userId,
          emoji
        });
        const payload = result?.payload || {};
        if (payload.message) {
          await nextAppa.sendDirectMessage(userId, {content: payload.message});
        }
        recordRuntimeEvent({
          type: "downloadall-reaction",
          requestedBy: userId,
          status: payload.status || (result?.ok ? "handled" : "failed"),
          message: payload.message || payload.error || ""
        });
      },
      enableGuildMemberEvents: false,
      botIdentity: appaBotIdentity,
      avatarMode: config.discordAvatarMode,
      onRuntimeEvent: (event) => recordRuntimeEvent({...event, clientIdentity: "appa"}),
      logger,
      clientFactory
    }));
    appaDiscord = nextAppa;
    if (!isCurrentLifecycle(generation)) {
      nextAppa.destroy?.();
      trackedDiscordClients.delete(nextAppa);
      throw new Error("Portal runtime start was superseded.");
    }
    const sync = await nextAppa.login();
    moderationRuntime.start();
    return {nextAppa, sync};
  };

  const startInternal = async (generation) => {
    guildMemberIntentDenied = false;
    if (state.connected && discord) {
      return state;
    }

    await cleanupRuntimePieces();

    if (!config.discordToken || !config.discordClientId) {
      state = {
        ...state,
        mode: "disabled",
        connected: false,
        error: null,
        syncError: null,
        warning: null,
        guildMemberEventsEnabled: false
      };
      return state;
    }

    state = {
      ...state,
      mode: "starting",
      splitEnabled: false,
      error: null,
      syncError: null,
      warning: null,
      registeredCount: 0,
      registeredGlobalCount: 0,
      registeredGuildCount: 0,
      registeredGuildId: ""
    };
    await refreshSettings().catch(() => settings);
    if (!isCurrentLifecycle(generation)) {
      return state;
    }

    const wantsGuildMemberEvents = Boolean(settings.onboarding.channelId || settings.onboarding.autoReaderRoleEnabled);
    const attempts = wantsGuildMemberEvents
      ? [
        {enableGuildMemberEvents: true, warning: null},
        {
          enableGuildMemberEvents: false,
          warning: "Portal connected without the Server Members intent, so automatic guild-join onboarding is unavailable."
        }
      ]
      : [{enableGuildMemberEvents: false, warning: null}];

    for (const attempt of attempts) {
      try {
        let splitEnabled = isAppaSplitEnabled();
        let started = await startDiscordClient({...attempt, splitOverride: splitEnabled, generation});
        if (!isCurrentLifecycle(generation)) {
          return state;
        }
        discord = started.nextDiscord;
        let appaStarted = null;
        let appaStartError = "";
        if (splitEnabled) {
          try {
            appaStarted = await startAppaClient(generation);
            if (!isCurrentLifecycle(generation)) {
              return state;
            }
            appaDiscord = appaStarted.nextAppa;
          } catch (error) {
            if (!isCurrentLifecycle(generation)) {
              return state;
            }
            appaStartError = describeError(error);
            error?.portalClient?.destroy?.();
            appaDiscord = null;
            logger?.warn?.("Portal Appa Discord runtime degraded while Noona stayed online.", {error});
            state = {
              ...state,
              appa: {
                ...state.appa,
                enabled: true,
                mode: "degraded",
                connected: false,
                error: appaStartError,
                syncError: null
              }
            };
            discord?.destroy?.();
            discord = null;
            splitEnabled = false;
            started = await startDiscordClient({...attempt, splitOverride: false, generation});
            if (!isCurrentLifecycle(generation)) {
              return state;
            }
            discord = started.nextDiscord;
          }
        }
        followNotifier = createFollowNotifier({
          getSettings: () => settings,
          sage,
          discord,
          adminDiscord: appaDiscord || null,
          logger,
          publicBaseUrl: config.publicBaseUrl,
          getBrandName: () => brandName,
          requestCommand: (splitEnabled ? noonaCommands : commands).get("request")
        });
        followNotifier.start();
        triviaRuntime = createTriviaRuntime({
          sage,
          discord,
          getSettings: () => community.games(settings),
          logger,
          onRuntimeEvent: recordRuntimeEvent
        });
        await triviaRuntime.start();
        if (!isCurrentLifecycle(generation)) {
          return state;
        }
        state = {
          ...state,
          mode: "ready",
          connected: true,
          error: null,
          syncError: null,
          warning: attempt.warning,
          lastSyncAt: new Date().toISOString(),
          registeredCount: started.sync.registered,
          registeredGlobalCount: started.sync.registeredGlobal || 0,
          registeredGuildCount: started.sync.registeredGuild || 0,
          registeredGuildId: started.sync.guildId || settings.guildId || "",
          guildMemberEventsEnabled: attempt.enableGuildMemberEvents,
          requestedIntents: Array.isArray(started.nextDiscord.requestedIntents) ? [...started.nextDiscord.requestedIntents] : [],
          requestedPartials: Array.isArray(started.nextDiscord.requestedPartials) ? [...started.nextDiscord.requestedPartials] : [],
          splitEnabled,
          appa: {
            ...state.appa,
            enabled: settings.appa?.enabled === true,
            settingsEnabled: settings.appa?.enabled === true,
            mode: appaStartError
              ? "degraded"
              : !splitEnabled
              ? (config.appaDiscordToken && config.appaDiscordClientId ? "idle" : "disabled")
              : appaStarted
                ? "ready"
                : state.appa.mode,
            connected: Boolean(appaStarted),
            authConfigured: Boolean(config.appaDiscordToken && config.appaDiscordClientId),
            envConfigured: Boolean(config.appaDiscordToken && config.appaDiscordClientId),
            tokenConfigured: Boolean(config.appaDiscordToken),
            clientIdConfigured: Boolean(config.appaDiscordClientId),
            registeredCount: appaStarted?.sync?.registered || 0,
            registeredGlobalCount: appaStarted?.sync?.registeredGlobal || 0,
            registeredGuildCount: appaStarted?.sync?.registeredGuild || 0,
            registeredGuildId: appaStarted?.sync?.guildId || (splitEnabled ? settings.guildId || "" : ""),
            requestedIntents: Array.isArray(appaStarted?.nextAppa?.requestedIntents) ? [...appaStarted.nextAppa.requestedIntents] : [],
            requestedPartials: Array.isArray(appaStarted?.nextAppa?.requestedPartials) ? [...appaStarted.nextAppa.requestedPartials] : [],
            error: appaStarted ? null : appaStartError || state.appa.error,
            syncError: appaStarted ? null : state.appa.syncError
          }
        };
        return state;
      } catch (error) {
        if (!isCurrentLifecycle(generation)) {
          return state;
        }
        await cleanupRuntimePieces();

        if (attempt.enableGuildMemberEvents && isGuildMemberIntentFailure(error)) {
          guildMemberIntentDenied = true;
          logger?.warn?.("Portal Discord runtime could not enable guild member events. Retrying in minimal Discord mode.", {
            error
          });
          state = {
            ...state,
            warning: "Portal connected without the Server Members intent, so automatic guild-join onboarding is unavailable."
          };
          continue;
        }

        state = {
          ...state,
          mode: "degraded",
          connected: false,
          error: error instanceof Error ? error.message : String(error),
          syncError: null,
          registeredGuildId: settings.guildId || "",
          guildMemberEventsEnabled: false
        };
        logger?.warn?.("Portal Discord runtime degraded into API-only mode.", {error});
        return state;
      }
    }

    return state;
  };

  const stop = async () => {
    if (stopPromise) {
      return stopPromise;
    }
    lifecycleGeneration += 1;
    stopPromise = (async () => {
      clearSettingsRecovery();
      await cleanupRuntimePieces({cancelQueues: true});
      state = {
        ...state,
        connected: false,
        guildMemberEventsEnabled: false,
        mode: state.authConfigured ? "idle" : "disabled",
        splitEnabled: false,
        appa: {
          ...state.appa,
          connected: false,
          mode: state.appa.authConfigured ? "idle" : "disabled"
        }
      };
    })();
    try {
      return await stopPromise;
    } finally {
      stopPromise = null;
    }
  };

  const start = async () => {
    if (startPromise) {
      return startPromise;
    }
    if (stopPromise) {
      await stopPromise;
    }
    const generation = lifecycleGeneration + 1;
    lifecycleGeneration = generation;
    const currentStart = startInternal(generation);
    startPromise = currentStart;
    try {
      return await currentStart;
    } finally {
      if (startPromise === currentStart) {
        startPromise = null;
      }
    }
  };

  const renderOnboarding = (payload = {}) => renderTemplate(
    normalizeString(payload.template || payload.settings?.onboarding?.template, settings.onboarding.template),
    {
      siteName: normalizeBrandName(payload.siteName || payload.branding?.siteName, brandName),
      username: payload.username || "reader",
      user_mention: payload.userMention || payload.user_mention || "",
      guild_name: payload.guildName || payload.guild_name || "",
      guild_id: payload.guildId || payload.guild_id || payload.settings?.guildId || settings.guildId || "",
      moon_url: payload.moonUrl || payload.moon_url || config.publicBaseUrl
    }
  );

  const sendOnboardingTest = async (payload = {}) => {
    const channelId = normalizeString(payload.channelId || payload.settings?.onboarding?.channelId, settings.onboarding.channelId || "");
    if (!channelId) {
      throw new Error("An onboarding channel id is required.");
    }
    if (!discord || !state.connected) {
      throw new Error("Portal Discord runtime is not connected.");
    }
    const rendered = normalizeString(payload.rendered, renderOnboarding(payload));
    await discord.sendChannelMessage(channelId, {content: rendered});
    return {
      channelId,
      rendered
    };
  };

  const sendReleaseNotificationTest = async (payload = {}) => {
    const notification = payload.notification || {};
    const typeSlug = normalizeTypeSlug(notification.libraryTypeSlug || payload.libraryTypeSlug || "manga");
    const typedChannels = payload.settings?.notifications?.releaseChannelIdsByLibraryType
      || settings.notifications?.releaseChannelIdsByLibraryType
      || {};
    const channelId = normalizeString(
      notification.channelId
      || typedChannels?.[typeSlug]
      || payload.settings?.notifications?.releaseChannelId,
      settings.notifications?.releaseChannelId || ""
    );
    if (!channelId) {
      throw new Error("A release notification channel id is required.");
    }
    if (!discord || !state.connected) {
      throw new Error("Portal Discord runtime is not connected.");
    }
    const messagePayload = buildReleaseChannelPayload({
      ...notification,
      channelId,
      libraryTypeSlug: typeSlug,
      libraryTypeLabel: normalizeString(notification.libraryTypeLabel, formatTypeLabel(typeSlug))
    }, config.publicBaseUrl);
    await discord.sendChannelMessage(channelId, messagePayload);
    return {
      channelId,
      notification: {
        ...notification,
        channelId
      }
    };
  };

  const sendUpdateNotificationTest = async (payload = {}) => {
    const notification = payload.notification || {};
    const channelId = normalizeString(
      notification.channelId
      || payload.settings?.notifications?.updateChannelId,
      settings.notifications?.updateChannelId || ""
    );
    if (!channelId) {
      throw new Error("An update notification channel id is required.");
    }
    if (!discord || !state.connected) {
      throw new Error("Portal Discord runtime is not connected.");
    }
    const messagePayload = buildUpdateChannelPayload({
      ...notification,
      channelId
    }, config.publicBaseUrl);
    await discord.sendChannelMessage(channelId, messagePayload);
    return {
      channelId,
      notification: {
        ...notification,
        channelId
      }
    };
  };

  const startTriviaRound = async (payload = {}) => {
    if (!triviaRuntime) {
      throw new Error("Portal Discord runtime is not connected.");
    }
    return triviaRuntime.startRoundNow(payload);
  };

  const stopTriviaRound = async (payload = {}) => {
    if (!triviaRuntime) {
      throw new Error("Portal Discord runtime is not connected.");
    }
    return triviaRuntime.stopRound(payload);
  };

  const postTriviaLeaderboard = async (payload = {}) => {
    if (!triviaRuntime) {
      throw new Error("Portal Discord runtime is not connected.");
    }
    const overrideSettings = payload.settings?.trivia || payload.settings || null;
    const targetChannelId = normalizeString(
      payload.channelId
      || overrideSettings?.leaderboardChannelId
      || overrideSettings?.channelId
      || settings.trivia?.leaderboardChannelId
      || settings.trivia?.channelId
    );
    if (!targetChannelId) {
      throw new Error("A trivia leaderboard channel id is required.");
    }
    const windowName = normalizeString(payload.window, "all");
    if (payload.defer === true) {
      void triviaRuntime.postLeaderboard(windowName, targetChannelId, {settings: overrideSettings || settings.trivia})
        .catch((error) => logger?.warn?.("Deferred trivia leaderboard post failed.", {windowName, error}));
      return {
        ok: true,
        accepted: true,
        queued: true,
        channelId: targetChannelId,
        window: windowName
      };
    }
    return triviaRuntime.postLeaderboard(windowName, targetChannelId, {settings: overrideSettings || settings.trivia});
  };

  const sendNoonaSmokeMessage = async (payload = {}) => {
    const channelId = normalizeString(payload.channelId, NOONA_SMOKE_CHANNEL_ID);
    if (channelId !== NOONA_SMOKE_CHANNEL_ID) {
      throw new Error("Noona smoke checks are restricted to the configured smoke channel.");
    }
    if (!discord || !state.connected) {
      throw new Error("Noona Discord runtime is not connected.");
    }
    if (!appaDiscord || !state.appa?.connected) {
      throw new Error("Appa Discord runtime is not connected.");
    }
    const noonaBotUserId = normalizeString(discord?.client?.user?.id);
    if (!noonaBotUserId) {
      throw new Error("Noona bot user id is not available yet.");
    }
    const nonce = randomUUID();
    const expiresAtMs = Date.now() + NOONA_SMOKE_TTL_MS;
    const expiresAt = new Date(expiresAtMs).toISOString();
    noonaSmokeNonces.set(nonce, {channelId, expiresAtMs});
    const posted = await appaDiscord.sendChannelMessage(channelId, {
      content: `<@${noonaBotUserId}> [smoke:${nonce}] are you online?`,
      allowedMentions: {users: [noonaBotUserId], repliedUser: false, parse: []}
    });
    await sage.recordAppaDiscordDiagnostic?.({
      action: "testpost",
      guildId: normalizeString(settings.guildId),
      channelId,
      requestedBy: normalizeString(payload.requestedBy, "scriptarr-portal"),
      messageId: normalizeString(posted?.id),
      messageExcerpt: "Noona AI smoke ping"
    }).catch((error) => logger?.warn?.("Portal could not persist Noona smoke diagnostic.", {error}));
    state = {
      ...state,
      lastNoonaSmokePostAt: new Date().toISOString(),
      lastNoonaSmokePostChannelId: channelId,
      lastNoonaSmokePostMessageId: normalizeString(posted?.id)
    };
    return {
      ok: true,
      channelId,
      messageId: normalizeString(posted?.id),
      expiresAt
    };
  };

  return {
    start,
    stop,
    refreshSettings,
    getState() {
      const appaDiagnostics = buildAppaDiagnostics(state);
      const diagnosticState = {
        ...state,
        appa: {
          ...state.appa,
          ...appaDiagnostics
        }
      };
      const connectionState = resolveConnectionState(diagnosticState);
      const capabilities = createCapabilities(diagnosticState, settings);
      const commandInventory = buildCommandInventory({
        settings,
        registeredGuildId: diagnosticState.registeredGuildId || settings.guildId || "",
        registeredGlobalCount: diagnosticState.registeredGlobalCount || 0,
        connectionState,
        commandSyncState: capabilities.commandSync.status,
        splitEnabled: diagnosticState.splitEnabled,
        registeredAppaGuildId: diagnosticState.appa?.registeredGuildId || settings.guildId || "",
        registeredAppaGlobalCount: diagnosticState.appa?.registeredGlobalCount || 0,
        appaCommandSyncState: diagnosticState.appa?.syncError ? "degraded" : diagnosticState.appa?.connected ? "available" : "pending"
      });
      return {
        ...diagnosticState,
        settings,
        connectionState,
        capabilities,
        commands: commandInventory
      };
    },
    renderOnboarding,
    async serverEditor(body){
      if(!discord?.client||!state.connected||!settings.guildId)throw Error("Discord unavailable.");
      const {editServer}=await import("./discord/serverEditor.mjs");
      return editServer(await discord.client.guilds.fetch(settings.guildId),body);
    },
    async discordAiActor(id) {
      if (!/^\d{5,25}$/.test(id) || !discord?.client) throw new Error("Discord membership unavailable.");
      const guild = await discord.client.guilds.fetch(settings.guildId), member = await guild.members.fetch({user: id, force: true});
      return {discordUserId: id, guildId: guild.id, roleIds: [...member.roles.cache.keys()]};
    },
    async reconcileNotificationRoles() {
      if (!discord?.client || !state.connected) throw new Error("Discord is not connected.");
      const result = await reconcileNotificationRoles({client: discord.client, settings, sage});
      await refreshSettings();
      return result;
    },
    sendOnboardingTest,
    sendReleaseNotificationTest,
    sendUpdateNotificationTest,
    startTriviaRound,
    stopTriviaRound,
    postTriviaLeaderboard,
    sendNoonaSmokeMessage
  };
};

export default createPortalRuntime;
