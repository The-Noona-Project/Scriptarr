const normalizeUrl = (value, fallback = "") => {
  const normalized = String(value || fallback).trim();
  if (!normalized) {
    return "";
  }
  return normalized.replace(/\/$/, "");
};

const parseServiceTokens = (value) => {
  if (!value) {
    return {};
  }
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
};

const normalizeString = (value, fallback = "") => {
  const normalized = String(value ?? fallback).trim();
  return normalized || fallback;
};

const normalizeOptionalString = (value) => {
  const normalized = String(value ?? "").trim();
  return normalized || null;
};

const parsePositiveInteger = (value, fallback) => {
  const normalized = Number(value);
  return Number.isInteger(normalized) && normalized > 0 ? normalized : fallback;
};

const normalizeCommandEnvKey = (commandName) =>
  String(commandName || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "_");

export const PORTAL_COMMAND_NAMES = Object.freeze([
  "help",
  "ding",
  "status",
  "chat",
  "search",
  "request",
  "subscribe",
  "trivia",
  "discord",
  "ingest",
  "downloadall"
]);

export const APPA_COMMAND_NAMES = Object.freeze([
  "ding",
  "status",
  "trivia",
  "discord",
  "ingest",
  "downloadall"
]);

const resolveCommandDefaults = (env) =>
  Object.fromEntries(PORTAL_COMMAND_NAMES.map((name) => [
    name,
    {
      enabled: true,
      roleId: normalizeOptionalString(env[`REQUIRED_ROLE_${normalizeCommandEnvKey(name)}`])
    }
  ]));

export const resolvePortalConfig = (env = process.env) => ({
  port: Number.parseInt(env.SCRIPTARR_PORTAL_PORT || "3003", 10),
  sageBaseUrl: normalizeUrl(env.SCRIPTARR_SAGE_BASE_URL, "http://127.0.0.1:3004"),
  serviceToken: env.SCRIPTARR_SERVICE_TOKEN || env.SCRIPTARR_PORTAL_SERVICE_TOKEN || "portal-dev-token",
  serviceTokens: parseServiceTokens(env.SCRIPTARR_SERVICE_TOKENS),
  requireServiceAuth: env.SCRIPTARR_REQUIRE_SERVICE_AUTH === "true",
  publicBaseUrl: normalizeUrl(env.SCRIPTARR_PUBLIC_BASE_URL || env.SCRIPTARR_MOON_BASE_URL, ""),
  discordToken: normalizeString(env.SCRIPTARR_DISCORD_TOKEN || env.DISCORD_TOKEN || "", ""),
  discordClientId: normalizeString(env.SCRIPTARR_DISCORD_CLIENT_ID || "", ""),
  appaDiscordToken: normalizeString(env.SCRIPTARR_APPA_DISCORD_TOKEN || "", ""),
  appaDiscordClientId: normalizeString(env.SCRIPTARR_APPA_DISCORD_CLIENT_ID || "", ""),
  discordBotPersona: normalizeString(env.SCRIPTARR_DISCORD_BOT_PERSONA, "noona").toLowerCase(),
  discordAvatarMode: normalizeString(env.SCRIPTARR_DISCORD_AVATAR_MODE, "missing").toLowerCase(),
  discordSettingsTimeoutMs: parsePositiveInteger(env.SCRIPTARR_PORTAL_DISCORD_SETTINGS_TIMEOUT_MS, 12000),
  discordSettingsRetries: parsePositiveInteger(env.SCRIPTARR_PORTAL_DISCORD_SETTINGS_RETRIES, 3),
  discordSettingsRetryDelayMs: parsePositiveInteger(env.SCRIPTARR_PORTAL_DISCORD_SETTINGS_RETRY_DELAY_MS, 500),
  brandingTimeoutMs: parsePositiveInteger(env.SCRIPTARR_PORTAL_BRANDING_TIMEOUT_MS, 5000),
  brandingRetries: parsePositiveInteger(env.SCRIPTARR_PORTAL_BRANDING_RETRIES, 2),
  brandingRetryDelayMs: parsePositiveInteger(env.SCRIPTARR_PORTAL_BRANDING_RETRY_DELAY_MS, 250),
  settingsRecoveryMaxAttempts: parsePositiveInteger(env.SCRIPTARR_PORTAL_SETTINGS_RECOVERY_MAX_ATTEMPTS, 6),
  settingsRecoveryInitialDelayMs: parsePositiveInteger(env.SCRIPTARR_PORTAL_SETTINGS_RECOVERY_INITIAL_DELAY_MS, 5000),
  settingsRecoveryMaxDelayMs: parsePositiveInteger(env.SCRIPTARR_PORTAL_SETTINGS_RECOVERY_MAX_DELAY_MS, 60000),
  discordDefaults: {
    guildId: normalizeOptionalString(env.SCRIPTARR_DISCORD_GUILD_ID || env.REQUIRED_GUILD_ID),
    superuserId: normalizeOptionalString(env.SCRIPTARR_DISCORD_SUPERUSER_ID || env.SUPERUSER_ID),
    onboarding: {
      channelId: normalizeOptionalString(env.SCRIPTARR_DISCORD_ONBOARDING_CHANNEL_ID),
      template: normalizeString(
        env.SCRIPTARR_ONBOARDING_TEMPLATE,
        "Welcome to {siteName}, {username}. Requests are moderated, and Noona can answer read-only status questions."
      )
    },
    notifications: {
      releaseChannelId: normalizeOptionalString(env.SCRIPTARR_DISCORD_RELEASE_CHANNEL_ID),
      updateChannelId: normalizeOptionalString(env.SCRIPTARR_DISCORD_UPDATE_CHANNEL_ID)
    },
    trivia: {
      enabled: false,
      channelId: normalizeOptionalString(env.SCRIPTARR_DISCORD_TRIVIA_CHANNEL_ID),
      leaderboardChannelId: normalizeOptionalString(env.SCRIPTARR_DISCORD_TRIVIA_LEADERBOARD_CHANNEL_ID),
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
    },
    appa: {
      enabled: false,
      adminMentionChannelIds: [],
      reviewEnabled: true,
      correctionMode: "serious",
      commands: Object.fromEntries(APPA_COMMAND_NAMES.map((name) => [
        name,
        {
          enabled: true,
          roleId: normalizeOptionalString(env[`REQUIRED_ROLE_APPA_${normalizeCommandEnvKey(name)}`])
        }
      ]))
    },
    commands: resolveCommandDefaults(env)
  }
});
