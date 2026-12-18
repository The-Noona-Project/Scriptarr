/**
 * @file Scriptarr Sage module: services/sage/lib/config.mjs.
 */
/**
 * Normalize a service base URL by trimming any trailing slash.
 *
 * @param {string | undefined} value
 * @param {string} fallback
 * @returns {string}
 */
const normalizeBaseUrl = (value, fallback) => String(value || fallback).replace(/\/$/, "");
const parsePositiveInteger = (value, fallback, ...aliases) => {
  for (const candidate of [value, ...aliases]) {
    const parsed = Number.parseInt(String(candidate || ""), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallback;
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

/**
 * Resolve the Scriptarr Sage runtime configuration from environment variables.
 *
 * @returns {{
 *   port: number,
 *   vaultBaseUrl: string,
 *   wardenBaseUrl: string,
 *   portalBaseUrl: string,
 *   oracleBaseUrl: string,
 *   ravenBaseUrl: string,
 *   publicBaseUrl: string,
 *   serviceToken: string,
 *   wardenServiceToken: string,
 *   portalServiceToken: string,
 *   oracleServiceToken: string,
 *   serviceTokens: Record<string, string>,
 *   superuserId: string,
 *   discordClientId: string,
 *   discordClientSecret: string,
 *   discordToken: string,
 *   appaDiscordClientId: string,
 *   appaDiscordToken: string,
 *   discordAuthTimeoutMs: number,
 *   vaultAuthTimeoutMs: number,
 *   authEventTimeoutMs: number,
 *   autoProvisionDiscordUsers: boolean
 * }}
 */
export const resolveSageConfig = () => {
  const serviceTokens = {
    "scriptarr-sage": process.env.SCRIPTARR_SAGE_SERVICE_TOKEN || "sage-dev-token",
    "scriptarr-moon": process.env.SCRIPTARR_MOON_SERVICE_TOKEN || "moon-dev-token",
    ...parseServiceTokens(process.env.SCRIPTARR_SERVICE_TOKENS)
  };

  return {
    port: Number.parseInt(process.env.SCRIPTARR_SAGE_PORT || "3004", 10),
    workerTlsPort: Number(process.env.SCRIPTARR_SAGE_WORKER_TLS_PORT || "0"),
    aiWorkers: {primary: process.env.SCRIPTARR_AI_PRIMARY_TOKEN, desktop: process.env.SCRIPTARR_AI_DESKTOP_TOKEN,
      publicGpu:process.env.SCRIPTARR_AI_PUBLIC_TOKEN, host: process.env.SCRIPTARR_AI_DESKTOP_HOST},
    workerTlsHost: process.env.SCRIPTARR_SAGE_WORKER_TLS_HOST || "0.0.0.0",
    workerTlsCertFile: process.env.SCRIPTARR_SAGE_WORKER_TLS_CERT_FILE || "",
    workerTlsKeyFile: process.env.SCRIPTARR_SAGE_WORKER_TLS_KEY_FILE || "",
    conversionWorkerIdentities: JSON.parse(process.env.SCRIPTARR_RAVEN_WORKER_IDENTITIES || "{}"),
    conversionTelemetryIdentities: JSON.parse(process.env.SCRIPTARR_HOST_METRICS_IDENTITIES || "{}"),
    managedConversionCapacity: process.env.SCRIPTARR_RAVEN_WEBP_MANAGED_CAPACITY === "true",
    vaultBaseUrl: normalizeBaseUrl(process.env.SCRIPTARR_VAULT_BASE_URL, "http://127.0.0.1:3005"),
    wardenBaseUrl: normalizeBaseUrl(process.env.SCRIPTARR_WARDEN_BASE_URL, "http://127.0.0.1:4001"),
    portalBaseUrl: normalizeBaseUrl(process.env.SCRIPTARR_PORTAL_BASE_URL, "http://127.0.0.1:3003"),
    oracleBaseUrl: normalizeBaseUrl(process.env.SCRIPTARR_ORACLE_BASE_URL, "http://127.0.0.1:3001"),
    ravenBaseUrl: normalizeBaseUrl(process.env.SCRIPTARR_RAVEN_BASE_URL, "http://127.0.0.1:8080"),
    publicBaseUrl: normalizeBaseUrl(process.env.SCRIPTARR_PUBLIC_BASE_URL, "http://localhost:3000"),
    serviceToken: process.env.SCRIPTARR_SERVICE_TOKEN || serviceTokens["scriptarr-sage"] || "sage-dev-token",
    wardenServiceToken: process.env.SCRIPTARR_WARDEN_SERVICE_TOKEN || serviceTokens["scriptarr-warden"] || "warden-dev-token",
    portalServiceToken: process.env.SCRIPTARR_PORTAL_SERVICE_TOKEN || serviceTokens["scriptarr-portal"] || "portal-dev-token",
    oracleServiceToken: process.env.SCRIPTARR_ORACLE_SERVICE_TOKEN || serviceTokens["scriptarr-oracle"] || "oracle-dev-token",
    serviceTokens,
    superuserId: process.env.SUPERUSER_ID || "",
    discordClientId: process.env.SCRIPTARR_DISCORD_CLIENT_ID || "",
    discordClientSecret: process.env.SCRIPTARR_DISCORD_CLIENT_SECRET || "",
    discordToken: process.env.SCRIPTARR_DISCORD_TOKEN || process.env.DISCORD_TOKEN || "",
    appaDiscordClientId: process.env.SCRIPTARR_APPA_DISCORD_CLIENT_ID || "",
    appaDiscordToken: process.env.SCRIPTARR_APPA_DISCORD_TOKEN || "",
    discordAuthTimeoutMs: parsePositiveInteger(
      process.env.SCRIPTARR_DISCORD_AUTH_TIMEOUT_MS,
      12000,
      process.env.SCRIPTARR_AUTH_DISCORD_TIMEOUT_MS
    ),
    vaultAuthTimeoutMs: parsePositiveInteger(
      process.env.SCRIPTARR_VAULT_AUTH_TIMEOUT_MS,
      8000,
      process.env.SCRIPTARR_AUTH_VAULT_TIMEOUT_MS
    ),
    authEventTimeoutMs: parsePositiveInteger(process.env.SCRIPTARR_AUTH_EVENT_TIMEOUT_MS, 1500),
    autoProvisionDiscordUsers: process.env.SCRIPTARR_AUTO_PROVISION_DISCORD_USERS !== "false"
  };
};

