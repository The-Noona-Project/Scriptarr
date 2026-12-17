/**
 * @file Scriptarr Sage module: services/sage/lib/portalDiscordSettings.mjs.
 */
import {inviteUrl} from "./readerAccessHelp.mjs";
import {communityState} from "./community.mjs";
import {discordConversationPolicy, discordModerationPolicy} from "@scriptarr/access";

export const PORTAL_DISCORD_KEY = "portal.discord";

export const knownPortalDiscordCommands = Object.freeze([
  {id: "help", name: "help", description: "Reader help and notification controls.", mode: "slash", splitOwner: "noona", roleManaged: false},
  {id: "ding", name: "ding", description: "Simple bot health reply.", mode: "slash", splitOwner: "appa"},
  {id: "status", name: "status", description: "Read-only Scriptarr status summary.", mode: "slash", splitOwner: "appa"},
  {id: "chat", name: "chat", description: "Legacy single-bot Noona chat slash command.", mode: "slash", splitOwner: "legacy"},
  {id: "search", name: "search", description: "Search the current Scriptarr library.", mode: "slash", splitOwner: "noona"},
  {id: "request", name: "request", description: "Create a moderated Scriptarr request from Discord.", mode: "slash", splitOwner: "noona"},
  {id: "subscribe", name: "subscribe", description: "Follow a title for release notifications.", mode: "slash", splitOwner: "noona"},
  {id: "trivia", name: "trivia", description: "Play and manage Scriptarr title trivia.", mode: "slash", splitOwner: "both"},
  {id: "discord", name: "discord", description: "Appa-owned Discord channel diagnostics.", mode: "slash", splitOwner: "appa"},
  {id: "ingest", name: "ingest", description: "Appa-owned library reader-page ingest preview and run command.", mode: "slash", splitOwner: "appa"},
  {id: "downloadall", name: "downloadall", description: "Owner-only DM-only WeebCentral downloadall run command.", mode: "dm", splitOwner: "appa", ownerOnly: true, roleManaged: false}
]);

export const knownAppaDiscordCommands = Object.freeze([
  {id: "ding", name: "ding", description: "Simple Appa health reply.", mode: "slash"},
  {id: "status", name: "status", description: "Read-only Scriptarr status summary.", mode: "slash"},
  {id: "trivia", name: "trivia", description: "Admin trivia start and stop controls.", mode: "slash"},
  {id: "discord", name: "discord", description: "Inspect allowed channels and send Appa diagnostic test posts.", mode: "slash"},
  {id: "ingest", name: "ingest", description: "Preview and start library reader-page ingest runs.", mode: "slash"},
  {id: "downloadall", name: "downloadall", description: "Owner-only DM-only WeebCentral downloadall run command.", mode: "dm"}
]);

const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};

const normalizeObject = (value, fallback = null) => value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
const normalizeBoolean = (value, fallback = false) => {
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) {
      return true;
    }
    if (["0", "false", "no", "off"].includes(normalized)) {
      return false;
    }
  }
  return fallback;
};

const normalizeTypeSlug = (value, fallback = "") => {
  const normalized = normalizeString(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || fallback;
};

const normalizeChannelMap = (value = {}) => {
  const source = normalizeObject(value, {}) || {};
  const entries = [];
  for (const [key, channelId] of Object.entries(source)) {
    const typeSlug = normalizeTypeSlug(key);
    const normalizedChannelId = normalizeString(channelId);
    if (!typeSlug || !normalizedChannelId) {
      continue;
    }
    entries.push([typeSlug, normalizedChannelId]);
    if (entries.length >= 25) {
      break;
    }
  }
  return Object.fromEntries(entries);
};

const normalizeInteger = (value, fallback, {min = 0, max = Number.MAX_SAFE_INTEGER} = {}) => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
};

/**
 * Build default Discord trivia settings.
 *
 * @returns {Record<string, unknown>}
 */
export const defaultPortalTriviaSettings = () => ({
  enabled: false,
  channelId: "",
  leaderboardChannelId: "",
  modes: ["summary", "cover", "choice"],
  alertRoleId: "",
  adminRoleId: "",
  roundDurationMinutes: 3,
  cooldownMinMinutes: 30,
  cooldownMaxMinutes: 60,
  baseXp: 10,
  speedBonusMax: 5,
  streakBonusPerWin: 2,
  streakBonusMax: 10,
  hintsEnabled: true,
  hintMinutes: [1, 2],
  aiMatchingEnabled: true,
  leaderboardAfterRound: false,
  leaderboardSchedules: {
    daily: true,
    weekly: true,
    monthly: true,
    hour: 20
  }
});

/**
 * Build default Noona public mention-chat settings.
 *
 * @returns {Record<string, unknown>}
 */
export const defaultPortalNoonaChatSettings = () => ({
  enabled: false,
  allowedChannelIds: [],
  memoryEnabled: true,
  publicReplies: true,
  proposalMode: "conservative"
});

/**
 * Build default Appa admin/reviewer settings.
 *
 * @returns {Record<string, unknown>}
 */
export const defaultPortalAppaSettings = () => ({
  enabled: false,
  adminMentionChannelIds: [],
  reviewEnabled: true,
  correctionMode: "serious",
  commands: Object.fromEntries(knownAppaDiscordCommands.map((command) => [
    command.id,
    {
      enabled: true,
      roleId: ""
    }
  ]))
});

/**
 * Normalize persisted Discord trivia settings for Portal.
 *
 * @param {Record<string, unknown>} value
 * @returns {ReturnType<typeof defaultPortalTriviaSettings>}
 */
export const normalizePortalTriviaSettings = (value = {}) => {
  const defaults = defaultPortalTriviaSettings();
  const source = normalizeObject(value, {}) || {};
  const cooldownMin = normalizeInteger(source.cooldownMinMinutes, defaults.cooldownMinMinutes, {min: 1, max: 1440});
  const cooldownMax = Math.max(
    cooldownMin,
    normalizeInteger(source.cooldownMaxMinutes, defaults.cooldownMaxMinutes, {min: cooldownMin, max: 1440})
  );
  const schedules = normalizeObject(source.leaderboardSchedules, {}) || {};
  const hintMinutes = Array.isArray(source.hintMinutes)
    ? source.hintMinutes
      .map((entry) => normalizeInteger(entry, 0, {min: 1, max: 240}))
      .filter(Boolean)
      .slice(0, 4)
    : defaults.hintMinutes;
  return {
    enabled: normalizeBoolean(source.enabled, defaults.enabled),
    channelId: normalizeString(source.channelId),
    leaderboardChannelId: normalizeString(source.leaderboardChannelId),
    modes: [...new Set((Array.isArray(source.modes) ? source.modes : ["summary", "cover", "choice"]).filter(m => ["summary", "cover", "choice"].includes(m)))],
    alertRoleId: normalizeString(source.alertRoleId),
    adminRoleId: normalizeString(source.adminRoleId),
    roundDurationMinutes: normalizeInteger(source.roundDurationMinutes, defaults.roundDurationMinutes, {min: 1, max: 240}),
    cooldownMinMinutes: cooldownMin,
    cooldownMaxMinutes: cooldownMax,
    baseXp: normalizeInteger(source.baseXp, defaults.baseXp, {min: 1, max: 10000}),
    speedBonusMax: normalizeInteger(source.speedBonusMax, defaults.speedBonusMax, {min: 0, max: 10000}),
    streakBonusPerWin: normalizeInteger(source.streakBonusPerWin, defaults.streakBonusPerWin, {min: 0, max: 10000}),
    streakBonusMax: normalizeInteger(source.streakBonusMax, defaults.streakBonusMax, {min: 0, max: 10000}),
    hintsEnabled: normalizeBoolean(source.hintsEnabled, defaults.hintsEnabled),
    hintMinutes,
    aiMatchingEnabled: normalizeBoolean(source.aiMatchingEnabled, defaults.aiMatchingEnabled),
    leaderboardAfterRound: normalizeBoolean(source.leaderboardAfterRound, defaults.leaderboardAfterRound),
    leaderboardSchedules: {
      daily: normalizeBoolean(schedules.daily, defaults.leaderboardSchedules.daily),
      weekly: normalizeBoolean(schedules.weekly, defaults.leaderboardSchedules.weekly),
      monthly: normalizeBoolean(schedules.monthly, defaults.leaderboardSchedules.monthly),
      hour: normalizeInteger(schedules.hour, defaults.leaderboardSchedules.hour, {min: 0, max: 23})
    }
  };
};

/**
 * Normalize Noona mention-chat settings from the shared Discord settings row.
 *
 * @param {unknown} value
 * @returns {ReturnType<typeof defaultPortalNoonaChatSettings>}
 */
export const normalizePortalNoonaChatSettings = (value = {}) => {
  const defaults = defaultPortalNoonaChatSettings();
  const source = normalizeObject(value, {}) || {};
  const proposalMode = normalizeString(source.proposalMode, defaults.proposalMode).toLowerCase();
  return {
    ...discordConversationPolicy(source),
    enabled: normalizeBoolean(source.enabled, defaults.enabled),
    allowedChannelIds: (Array.isArray(source.allowedChannelIds) ? source.allowedChannelIds : defaults.allowedChannelIds)
      .map((entry) => normalizeString(entry))
      .filter(Boolean)
      .slice(0, 25),
    memoryEnabled: normalizeBoolean(source.memoryEnabled, defaults.memoryEnabled),
    publicReplies: true,
    proposalMode: proposalMode === "off" ? "off" : "conservative"
  };
};

/**
 * Normalize Appa admin/reviewer settings from the shared Discord settings row.
 *
 * @param {unknown} value
 * @returns {ReturnType<typeof defaultPortalAppaSettings>}
 */
export const normalizePortalAppaSettings = (value = {}) => {
  const defaults = defaultPortalAppaSettings();
  const source = normalizeObject(value, {}) || {};
  const requestedCommands = normalizeObject(source.commands, {}) || {};
  const correctionMode = normalizeString(source.correctionMode, defaults.correctionMode).toLowerCase();
  return {
    ...discordModerationPolicy(source),
    enabled: normalizeBoolean(source.enabled, defaults.enabled),
    adminMentionChannelIds: (Array.isArray(source.adminMentionChannelIds) ? source.adminMentionChannelIds : defaults.adminMentionChannelIds)
      .map((entry) => normalizeString(entry))
      .filter(Boolean)
      .slice(0, 25),
    reviewEnabled: normalizeBoolean(source.reviewEnabled, defaults.reviewEnabled),
    correctionMode: correctionMode === "off" ? "off" : "serious",
    commands: Object.fromEntries(knownAppaDiscordCommands.map((command) => {
      const requested = normalizeObject(requestedCommands[command.id], {}) || {};
      return [command.id, {
        enabled: typeof requested.enabled === "boolean" ? requested.enabled : defaults.commands[command.id].enabled,
        roleId: command.id === "downloadall" ? "" : normalizeString(requested.roleId)
      }];
    }))
  };
};

/**
 * Build the default brokered Discord settings used by Portal and Moon admin.
 *
 * @returns {{
 *   key: string,
 *   guildId: string,
 *   inviteUrl: string,
 *   superuserId: string,
 *   onboarding: {
 *     channelId: string,
 *     template: string
 *   },
 *   notifications: {
 *     releaseChannelId: string,
 *     updateChannelId: string,
 *     announcementStaffChannelId: string,
 *     releaseChannelIdsByLibraryType: Record<string, string>,
 *     readerActionsEnabled: boolean,
 *     notificationRoleChannelId: string,
 *     notificationRoleMessageId: string,
 *     notificationRoleIdsByLibraryType: Record<string, string>,
 *     notificationRolesEnabledAt: string
 *   },
 *   trivia: ReturnType<typeof defaultPortalTriviaSettings>,
 *   noonaChat: ReturnType<typeof defaultPortalNoonaChatSettings>,
 *   appa: ReturnType<typeof defaultPortalAppaSettings>,
 *   commands: Record<string, {enabled: boolean, roleId: string}>
 * }}
 */
export const defaultPortalDiscordSettings = () => ({
  key: PORTAL_DISCORD_KEY,
  guildId: "",
  inviteUrl: "",
  superuserId: "",
  onboarding: {
    autoReaderRoleEnabled: false,
    readerRoleId: "",
    readerRoleEnabledAt: "",
    channelId: "",
    template: "Welcome to {guild_name}, {user_mention}! Start reading at {moon_url}"
  },
  notifications: {
    releaseChannelId: "",
    updateChannelId: "",
    announcementStaffChannelId: "",
    releaseChannelIdsByLibraryType: {},
    readerActionsEnabled: false,
    notificationRoleChannelId: "",
    notificationRoleMessageId: "",
    notificationRoleIdsByLibraryType: {},
    notificationRolesEnabledAt: ""
  },
  trivia: defaultPortalTriviaSettings(),
  noonaChat: defaultPortalNoonaChatSettings(),
  appa: defaultPortalAppaSettings(),
  commands: Object.fromEntries(knownPortalDiscordCommands.map((command) => [
    command.id,
    {
      enabled: true,
      roleId: ""
    }
  ]))
});

/**
 * Normalize persisted or inbound Portal Discord settings into the stable
 * broker contract used by Sage, Vault, Moon, and Portal.
 *
 * @param {unknown} value
 * @returns {ReturnType<typeof defaultPortalDiscordSettings>}
 */
export const normalizePortalDiscordSettings = (value) => {
  const defaults = defaultPortalDiscordSettings();
  const source = normalizeObject(value, {}) || {};
  const onboarding = normalizeObject(source.onboarding, {}) || {};
  const notifications = normalizeObject(source.notifications, {}) || {};
  const requestedCommands = normalizeObject(source.commands, {}) || {};

  return {
    key: PORTAL_DISCORD_KEY,
    guildId: normalizeString(source.guildId),
    inviteUrl: inviteUrl(source.inviteUrl, normalizeString(source.guildId)),
    superuserId: normalizeString(source.superuserId),
    onboarding: {
      autoReaderRoleEnabled: normalizeBoolean(onboarding.autoReaderRoleEnabled, false),
      readerRoleId: normalizeString(onboarding.readerRoleId),
      readerRoleEnabledAt: normalizeString(onboarding.readerRoleEnabledAt),
      channelId: normalizeString(onboarding.channelId),
      template: normalizeString(onboarding.template, defaults.onboarding.template).slice(0, 1200)
    },
    notifications: {
      releaseChannelId: normalizeString(notifications.releaseChannelId),
      updateChannelId: normalizeString(notifications.updateChannelId),
      announcementStaffChannelId: normalizeString(notifications.announcementStaffChannelId),
      releaseChannelIdsByLibraryType: normalizeChannelMap(notifications.releaseChannelIdsByLibraryType),
      readerActionsEnabled: normalizeBoolean(notifications.readerActionsEnabled, false),
      notificationRoleChannelId: normalizeString(notifications.notificationRoleChannelId),
      notificationRoleMessageId: normalizeString(notifications.notificationRoleMessageId),
      notificationRoleIdsByLibraryType: normalizeChannelMap(notifications.notificationRoleIdsByLibraryType),
      notificationRolesEnabledAt: normalizeString(notifications.notificationRolesEnabledAt)
    },
    trivia: normalizePortalTriviaSettings(source.trivia),
    noonaChat: normalizePortalNoonaChatSettings(source.noonaChat),
    appa: normalizePortalAppaSettings(source.appa),
    commands: Object.fromEntries(knownPortalDiscordCommands.map((command) => {
      const requested = normalizeObject(requestedCommands[command.id], {}) || {};
      return [command.id, {
        enabled: typeof requested.enabled === "boolean" ? requested.enabled : defaults.commands[command.id].enabled,
        roleId: command.id === "downloadall" ? "" : normalizeString(requested.roleId)
      }];
    }))
  };
};

/**
 * Load the normalized Portal Discord settings from Vault through Sage.
 *
 * @param {{getSetting: (key: string, options?: Record<string, unknown>) => Promise<{value?: unknown} | null>}} vaultClient
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<ReturnType<typeof defaultPortalDiscordSettings>>}
 */
export const readPortalDiscordSettings = async (vaultClient, options = {}) => {
  const setting = await vaultClient.getSetting(PORTAL_DISCORD_KEY, options);
  const settings=normalizePortalDiscordSettings(setting?.value ?? defaultPortalDiscordSettings());
  if(settings.onboarding.autoReaderRoleEnabled && (await communityState(vaultClient)).enabled) settings.onboarding.autoReaderRoleEnabled=false;
  return settings;
};

/**
 * Render the brokered onboarding template for previews and test sends.
 *
 * @param {{
 *   template?: string,
 *   username?: string,
 *   userMention?: string,
 *   siteName?: string,
 *   guildName?: string,
 *   guildId?: string,
 *   moonUrl?: string
 * }} options
 * @returns {string}
 */
export const renderPortalOnboardingTemplate = ({
  template,
  username = "reader",
  userMention = "",
  siteName = "Scriptarr",
  guildName = "Your Discord Server",
  guildId = "",
  moonUrl = "https://your-scriptarr.example"
} = {}) => {
  const resolvedTemplate = normalizeString(template, defaultPortalDiscordSettings().onboarding.template);
  const resolvedMention = normalizeString(userMention, `<@${normalizeString(username, "reader")}>`);
  let rendered = resolvedTemplate
    .replaceAll("{siteName}", normalizeString(siteName, "Scriptarr"))
    .replaceAll("{username}", normalizeString(username, "reader"))
    .replaceAll("{user_mention}", resolvedMention)
    .replaceAll("{guild_name}", normalizeString(guildName, "Your Discord Server"))
    .replaceAll("{guild_id}", normalizeString(guildId))
    .replaceAll("{moon_url}", normalizeString(moonUrl, "https://your-scriptarr.example"));

  return rendered.trim();
};
