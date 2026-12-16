import {discordConversationPolicy, discordModerationPolicy} from "@scriptarr/access";
import {APPA_COMMAND_NAMES, PORTAL_COMMAND_NAMES} from "../config.mjs";

const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};

const normalizeOptionalString = (value) => {
  const normalized = normalizeString(value);
  return normalized || null;
};
const normalizeTypeSlug = (value, fallback = "") => {
  const normalized = normalizeString(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || fallback;
};
const normalizeChannelMap = (value = {}, fallback = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const fallbackSource = fallback && typeof fallback === "object" && !Array.isArray(fallback) ? fallback : {};
  const entries = [];
  for (const [key, channelId] of Object.entries({...fallbackSource, ...source})) {
    const typeSlug = normalizeTypeSlug(key);
    const normalizedChannelId = normalizeOptionalString(channelId);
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
const normalizeInteger = (value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  if (!Number.isInteger(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
};

const normalizeCommandSetting = (value = {}, fallback = {}) => ({
  enabled: value?.enabled ?? fallback?.enabled ?? true,
  roleId: normalizeOptionalString(value?.roleId ?? fallback.roleId)
});

const defaultTriviaSettings = Object.freeze({
  enabled: false,
  channelId: null,
  leaderboardChannelId: null,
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

const defaultNoonaChatSettings = Object.freeze({
  enabled: false,
  allowedChannelIds: [],
  memoryEnabled: true,
  publicReplies: true,
  proposalMode: "conservative"
});

const defaultAppaSettings = Object.freeze({
  enabled: false,
  adminMentionChannelIds: [],
  reviewEnabled: true,
  correctionMode: "serious",
  commands: Object.fromEntries(APPA_COMMAND_NAMES.map((commandName) => [
    commandName,
    {
      enabled: true,
      roleId: null
    }
  ]))
});

const normalizeTriviaSettings = (value = {}, fallback = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const defaults = {
    ...defaultTriviaSettings,
    ...(fallback && typeof fallback === "object" && !Array.isArray(fallback) ? fallback : {}),
    leaderboardSchedules: {
      ...defaultTriviaSettings.leaderboardSchedules,
      ...(fallback?.leaderboardSchedules && typeof fallback.leaderboardSchedules === "object" ? fallback.leaderboardSchedules : {})
    }
  };
  const cooldownMin = normalizeInteger(source.cooldownMinMinutes, defaults.cooldownMinMinutes, 1, 1440);
  const cooldownMax = Math.max(cooldownMin, normalizeInteger(source.cooldownMaxMinutes, defaults.cooldownMaxMinutes, cooldownMin, 1440));
  const schedules = source.leaderboardSchedules && typeof source.leaderboardSchedules === "object" ? source.leaderboardSchedules : {};
  return {
    enabled: normalizeBoolean(source.enabled, defaults.enabled),
    channelId: normalizeOptionalString(source.channelId ?? defaults.channelId),
    leaderboardChannelId: normalizeOptionalString(source.leaderboardChannelId ?? defaults.leaderboardChannelId),
    modes: [...new Set((Array.isArray(source.modes) ? source.modes : ["summary", "cover", "choice"]).filter(m => ["summary", "cover", "choice"].includes(m)))],
    alertRoleId: normalizeString(source.alertRoleId),
    adminRoleId: normalizeString(source.adminRoleId),
    roundDurationMinutes: normalizeInteger(source.roundDurationMinutes, defaults.roundDurationMinutes, 1, 240),
    cooldownMinMinutes: cooldownMin,
    cooldownMaxMinutes: cooldownMax,
    baseXp: normalizeInteger(source.baseXp, defaults.baseXp, 1, 10000),
    speedBonusMax: normalizeInteger(source.speedBonusMax, defaults.speedBonusMax, 0, 10000),
    streakBonusPerWin: normalizeInteger(source.streakBonusPerWin, defaults.streakBonusPerWin, 0, 10000),
    streakBonusMax: normalizeInteger(source.streakBonusMax, defaults.streakBonusMax, 0, 10000),
    hintsEnabled: normalizeBoolean(source.hintsEnabled, defaults.hintsEnabled),
    hintMinutes: (Array.isArray(source.hintMinutes) ? source.hintMinutes : defaults.hintMinutes)
      .map((entry) => normalizeInteger(entry, 0, 1, 240))
      .filter(Boolean)
      .slice(0, 4),
    aiMatchingEnabled: normalizeBoolean(source.aiMatchingEnabled, defaults.aiMatchingEnabled),
    leaderboardAfterRound: normalizeBoolean(source.leaderboardAfterRound, defaults.leaderboardAfterRound),
    leaderboardSchedules: {
      daily: normalizeBoolean(schedules.daily, defaults.leaderboardSchedules.daily),
      weekly: normalizeBoolean(schedules.weekly, defaults.leaderboardSchedules.weekly),
      monthly: normalizeBoolean(schedules.monthly, defaults.leaderboardSchedules.monthly),
      hour: normalizeInteger(schedules.hour, defaults.leaderboardSchedules.hour, 0, 23)
    }
  };
};

const normalizeNoonaChatSettings = (value = {}, fallback = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const defaults = {
    ...defaultNoonaChatSettings,
    ...(fallback && typeof fallback === "object" && !Array.isArray(fallback) ? fallback : {})
  };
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

const normalizeAppaSettings = (value = {}, fallback = {}) => {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const defaults = {
    ...defaultAppaSettings,
    ...(fallback && typeof fallback === "object" && !Array.isArray(fallback) ? fallback : {}),
    commands: {
      ...defaultAppaSettings.commands,
      ...(fallback?.commands && typeof fallback.commands === "object" && !Array.isArray(fallback.commands) ? fallback.commands : {})
    }
  };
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
    commands: Object.fromEntries(APPA_COMMAND_NAMES.map((commandName) => [
      commandName,
      normalizeCommandSetting(source?.commands?.[commandName], defaults?.commands?.[commandName])
    ]))
  };
};

export const normalizePortalDiscordSettings = (value = {}, defaults = {}) => {
  const nextCommands = {};
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const normalizedDefaults = defaults && typeof defaults === "object" && !Array.isArray(defaults) ? defaults : {};

  for (const commandName of PORTAL_COMMAND_NAMES) {
    nextCommands[commandName] = normalizeCommandSetting(
      source?.commands?.[commandName],
      normalizedDefaults?.commands?.[commandName]
    );
  }

  return {
    guildId: normalizeOptionalString(source?.guildId ?? normalizedDefaults?.guildId),
    superuserId: normalizeOptionalString(source?.superuserId ?? normalizedDefaults?.superuserId),
    onboarding: {
      autoReaderRoleEnabled: normalizeBoolean(source?.onboarding?.autoReaderRoleEnabled, false),
      readerRoleId: normalizeOptionalString(source?.onboarding?.readerRoleId),
      readerRoleEnabledAt: normalizeOptionalString(source?.onboarding?.readerRoleEnabledAt),
      channelId: normalizeOptionalString(source?.onboarding?.channelId ?? normalizedDefaults?.onboarding?.channelId),
      template: normalizeString(
        source?.onboarding?.template,
        normalizedDefaults?.onboarding?.template || "Welcome to {siteName}, {username}."
      )
    },
    notifications: {
      releaseChannelId: normalizeOptionalString(source?.notifications?.releaseChannelId ?? normalizedDefaults?.notifications?.releaseChannelId),
      announcementStaffChannelId: normalizeOptionalString(source?.notifications?.announcementStaffChannelId),
      updateChannelId: normalizeOptionalString(source?.notifications?.updateChannelId ?? normalizedDefaults?.notifications?.updateChannelId),
      releaseChannelIdsByLibraryType: normalizeChannelMap(
        source?.notifications?.releaseChannelIdsByLibraryType,
        normalizedDefaults?.notifications?.releaseChannelIdsByLibraryType
      ),
      readerActionsEnabled: normalizeBoolean(source?.notifications?.readerActionsEnabled, false),
      notificationRoleChannelId: normalizeOptionalString(source?.notifications?.notificationRoleChannelId),
      notificationRoleMessageId: normalizeOptionalString(source?.notifications?.notificationRoleMessageId),
      notificationRoleIdsByLibraryType: normalizeChannelMap(source?.notifications?.notificationRoleIdsByLibraryType),
      notificationRolesEnabledAt: normalizeOptionalString(source?.notifications?.notificationRolesEnabledAt)
    },
    trivia: normalizeTriviaSettings(source?.trivia, normalizedDefaults?.trivia),
    noonaChat: normalizeNoonaChatSettings(source?.noonaChat, normalizedDefaults?.noonaChat),
    appa: normalizeAppaSettings(source?.appa, normalizedDefaults?.appa),
    commands: nextCommands
  };
};

export const buildCommandInventory = (settings, catalog = []) =>
  catalog.map((command) => ({
    name: command.name,
    description: command.description,
    enabled: settings?.commands?.[command.name]?.enabled !== false,
    roleId: settings?.commands?.[command.name]?.roleId || null
  }));
