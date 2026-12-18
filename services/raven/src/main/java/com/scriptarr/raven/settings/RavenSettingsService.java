package com.scriptarr.raven.settings;

import com.fasterxml.jackson.databind.JsonNode;
import com.scriptarr.raven.metadata.MetadataProvider;
import com.scriptarr.raven.support.ScriptarrLogger;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;

/**
 * Loads Raven settings through Sage and merges them with local defaults.
 */
@Service
public class RavenSettingsService {
    private static final String VPN_KEY = "raven.vpn";
    private static final String VPN_PASSWORD_KEY = "raven.vpn.piaPassword";
    private static final String NAMING_KEY = "raven.naming";
    private static final String PROVIDERS_KEY = "raven.metadata.providers";
    private static final String DOWNLOAD_PROVIDERS_KEY = "raven.download.providers";
    private static final String DOWNLOAD_RUNTIME_KEY = "raven.download.runtime";

    private final RavenBrokerClient brokerClient;
    private final ScriptarrLogger logger;
    private final List<MetadataProvider> providers;

    @Value("${SCRIPTARR_COMICVINE_API_KEY:}")
    private String comicVineApiKeyEnv;

    @Value("${SCRIPTARR_MAL_CLIENT_ID:}")
    private String malClientIdEnv;

    /**
     * Create the settings service.
     *
     * @param brokerClient Sage-backed broker client used for shared settings and secrets
     * @param logger shared Raven logger
     * @param providers discovered metadata providers
     */
    public RavenSettingsService(RavenBrokerClient brokerClient, ScriptarrLogger logger, List<MetadataProvider> providers) {
        this.brokerClient = brokerClient;
        this.logger = logger;
        this.providers = List.copyOf(providers);
    }

    /**
     * Load Raven VPN settings, including the secret PIA password.
     *
     * @return normalized VPN settings
     */
    public RavenVpnSettings getVpnSettings() {
        try {
            return loadVpnSettings();
        } catch (Exception error) {
            logger.warn("SETTINGS", "Failed to load Raven VPN settings.", error.getMessage());
            return new RavenVpnSettings(false, "us_california", "", "");
        }
    }

    /**
     * Load Raven VPN settings and fail when the broker request cannot be completed.
     *
     * @return normalized VPN settings
     * @throws Exception when shared settings cannot be loaded
     */
    public RavenVpnSettings requireVpnSettings() throws Exception {
        return loadVpnSettings();
    }

    /**
     * Load Raven naming settings for chapter archives and page files.
     *
     * @return normalized naming settings
     */
    public RavenNamingSettings getNamingSettings() {
        try {
            JsonNode settingsNode = Optional.ofNullable(brokerClient.getSetting(NAMING_KEY).get("value")).orElse(null);
            RavenNamingSettings defaults = RavenNamingSettings.defaults();
            if (settingsNode == null || settingsNode.isMissingNode() || settingsNode.isNull()) {
                return defaults;
            }

            RavenNamingSettings requestedDefaults = new RavenNamingSettings(
                settingsNode.path("chapterTemplate").asText(defaults.chapterTemplate()),
                settingsNode.path("pageTemplate").asText(defaults.pageTemplate()),
                settingsNode.path("pagePad").asInt(defaults.pagePad()),
                settingsNode.path("chapterPad").asInt(defaults.chapterPad()),
                settingsNode.path("volumePad").asInt(defaults.volumePad()),
                Map.of()
            ).normalized();

            return new RavenNamingSettings(
                requestedDefaults.chapterTemplate(),
                requestedDefaults.pageTemplate(),
                requestedDefaults.pagePad(),
                requestedDefaults.chapterPad(),
                requestedDefaults.volumePad(),
                loadNamingProfiles(settingsNode.path("profiles"), requestedDefaults)
            ).normalized();
        } catch (Exception error) {
            logger.warn("SETTINGS", "Failed to load Raven naming settings.", error.getMessage());
            return RavenNamingSettings.defaults();
        }
    }

    /**
     * Load live Raven download runtime tuning.
     *
     * @return normalized runtime settings
     */
    public RavenDownloadRuntimeSettings getDownloadRuntimeSettings() {
        try {
            JsonNode settingsNode = Optional.ofNullable(brokerClient.getSetting(DOWNLOAD_RUNTIME_KEY).get("value")).orElse(null);
            RavenDownloadRuntimeSettings defaults = RavenDownloadRuntimeSettings.defaults();
            if (settingsNode == null || settingsNode.isMissingNode() || settingsNode.isNull()) {
                return defaults;
            }
            return new RavenDownloadRuntimeSettings(
                settingsNode.path("activeTitleDownloads").asInt(defaults.activeTitleDownloads()),
                settingsNode.path("activeTitleDownloadsPerType").asInt(defaults.activeTitleDownloadsPerType())
            ).normalized();
        } catch (Exception error) {
            logger.warn("SETTINGS", "Failed to load Raven download runtime settings.", error.getMessage());
            throw new IllegalStateException("Authoritative download runtime settings are unavailable.", error);
        }
    }

    /**
     * Load the metadata provider settings that Moon admin should display.
     *
     * @return provider settings sorted by priority
     */
    public List<Map<String, Object>> getMetadataProviderSettings() {
        Map<String, JsonNode> configuredById = new HashMap<>();
        try {
            JsonNode settingsNode = Optional.ofNullable(brokerClient.getSetting(PROVIDERS_KEY).get("value")).orElse(null);
            if (settingsNode != null && settingsNode.path("providers").isArray()) {
                for (JsonNode providerNode : settingsNode.path("providers")) {
                    configuredById.put(normalize(providerNode.path("id").asText(""), ""), providerNode);
                }
            }
        } catch (Exception error) {
            logger.warn("SETTINGS", "Failed to load Raven metadata provider settings.", error.getMessage());
        }

        List<Map<String, Object>> normalized = new ArrayList<>();
        for (MetadataProvider provider : providers) {
            JsonNode configured = configuredById.get(provider.id());
            int defaultPriority = switch (provider.id()) {
                case "mangadex" -> 10;
                case "anilist" -> 20;
                case "animeplanet" -> 25;
                case "mangaupdates" -> 30;
                case "mal" -> 40;
                case "comicvine" -> 50;
                default -> 100;
            };
            boolean enabledByDefault = switch (provider.id()) {
                case "mangadex", "animeplanet" -> true;
                default -> false;
            };
            boolean enabled = configured != null ? configured.path("enabled").asBoolean(enabledByDefault) : enabledByDefault;
            int priority = configured != null && configured.path("priority").canConvertToInt()
                ? configured.path("priority").asInt(defaultPriority)
                : defaultPriority;
            if ("comicvine".equals(provider.id()) && getComicVineApiKey().isBlank()) {
                enabled = false;
            }
            if ("mal".equals(provider.id()) && getMalClientId().isBlank()) {
                enabled = false;
            }
            normalized.add(new HashMap<>(Map.of(
                "id", provider.id(),
                "name", provider.name(),
                "scopes", provider.scopes(),
                "enabled", enabled,
                "priority", priority
            )));
        }
        normalized.sort(Comparator.comparingInt(entry -> (Integer) entry.get("priority")));
        return List.copyOf(normalized);
    }

    /**
     * Load the download provider settings that Moon admin should display.
     *
     * @return provider settings sorted by priority
     */
    public List<Map<String, Object>> getDownloadProviderSettings() {
        Map<String, JsonNode> configuredById = new HashMap<>();
        try {
            JsonNode settingsNode = Optional.ofNullable(brokerClient.getSetting(DOWNLOAD_PROVIDERS_KEY).get("value")).orElse(null);
            if (settingsNode != null && settingsNode.path("providers").isArray()) {
                for (JsonNode providerNode : settingsNode.path("providers")) {
                    configuredById.put(normalize(providerNode.path("id").asText(""), ""), providerNode);
                }
            }
        } catch (Exception error) {
            logger.warn("SETTINGS", "Failed to load Raven download provider settings.", error.getMessage());
        }

        List<Map<String, Object>> normalized = new ArrayList<>();
        normalized.add(normalizeDownloadProvider("weebcentral", "WeebCentral", List.of("manga", "webtoon", "comic"), true, 10, configuredById.get("weebcentral")));
        normalized.add(normalizeDownloadProvider("mangadex", "MangaDex", List.of("manga", "webtoon"), true, 20, configuredById.get("mangadex")));
        normalized.add(normalizeDownloadProvider("mangapill", "MangaPill", List.of("manga"), false, 30, configuredById.get("mangapill")));
        normalized.add(normalizeDownloadProvider("mangaread", "MangaRead", List.of("manga","webtoon","comic"), false, 40, configuredById.get("mangaread")));
        normalized.add(normalizeDownloadProvider("manhuaplus", "ManhuaPlus", List.of("webtoon","comic"), false, 50, configuredById.get("manhuaplus")));
        normalized.add(normalizeDownloadProvider("webtoons", "WEBTOON", List.of("webtoon","comic"), false, 60, configuredById.get("webtoons")));
        normalized.sort(
            Comparator
                .comparingInt((Map<String, Object> entry) -> (Integer) entry.get("priority"))
                .thenComparing((Map<String, Object> entry) -> String.valueOf(entry.get("name")))
        );
        return List.copyOf(normalized);
    }

    /**
     * Check whether a specific download provider is enabled.
     *
     * @param providerId provider id to resolve
     * @return {@code true} when the provider is enabled
     */
    public boolean isDownloadProviderEnabled(String providerId) {
        return getDownloadProviderSettings().stream()
            .filter((entry) -> providerId.equalsIgnoreCase(String.valueOf(entry.get("id"))))
            .findFirst()
            .map((entry) -> Boolean.TRUE.equals(entry.get("enabled")))
            .orElse(false);
    }

    /**
     * Resolve the configured priority for a download provider.
     *
     * @param providerId provider id to inspect
     * @return configured priority or a large fallback value
     */
    public int getDownloadProviderPriority(String providerId) {
        return getDownloadProviderSettings().stream()
            .filter((entry) -> providerId.equalsIgnoreCase(String.valueOf(entry.get("id"))))
            .findFirst()
            .map((entry) -> (Integer) entry.get("priority"))
            .orElse(999);
    }

    /**
     * Check whether a specific metadata provider is enabled.
     *
     * @param providerId provider id to resolve
     * @return {@code true} when the provider is enabled
     */
    public boolean isMetadataProviderEnabled(String providerId) {
        return getMetadataProviderSettings().stream()
            .filter(entry -> providerId.equalsIgnoreCase(String.valueOf(entry.get("id"))))
            .findFirst()
            .map(entry -> Boolean.TRUE.equals(entry.get("enabled")))
            .orElse(false);
    }

    /**
     * Resolve the ComicVine API key from Raven's process environment.
     *
     * @return trimmed ComicVine API key or an empty string
     */
    public String getComicVineApiKey() {
        return comicVineApiKeyEnv == null ? "" : comicVineApiKeyEnv.trim();
    }

    /**
     * Resolve the MyAnimeList client id from Raven's process environment.
     *
     * @return trimmed MAL client id or an empty string
     */
    public String getMalClientId() {
        return malClientIdEnv == null ? "" : malClientIdEnv.trim();
    }

    private Map<String, Object> normalizeDownloadProvider(
        String id,
        String name,
        List<String> scopes,
        boolean defaultEnabled,
        int defaultPriority,
        JsonNode configured
    ) {
        boolean enabled = configured != null ? configured.path("enabled").asBoolean(defaultEnabled) : defaultEnabled;
        int priority = configured != null && configured.path("priority").canConvertToInt()
            ? configured.path("priority").asInt(defaultPriority)
            : defaultPriority;
        return new HashMap<>(Map.of(
            "id", id,
            "name", name,
            "scopes", scopes,
            "enabled", enabled,
            "priority", priority
        ));
    }

    private String normalize(String value, String fallback) {
        String normalized = value == null ? "" : value.trim();
        return normalized.isBlank() ? fallback : normalized;
    }

    private Map<String, RavenNamingProfile> loadNamingProfiles(JsonNode profilesNode, RavenNamingSettings defaults) {
        if (profilesNode == null || profilesNode.isMissingNode() || profilesNode.isNull() || !profilesNode.isObject()) {
            return defaults.profilesOrEmpty();
        }

        Map<String, RavenNamingProfile> profiles = new HashMap<>();
        profilesNode.fields().forEachRemaining((entry) -> {
            String typeSlug = normalize(entry.getKey(), "").toLowerCase(Locale.ROOT);
            if (typeSlug.isBlank()) {
                return;
            }
            JsonNode profileNode = entry.getValue();
            RavenNamingProfile fallbackProfile = defaults.profileForType(typeSlug);
            profiles.put(typeSlug, new RavenNamingProfile(
                profileNode.path("chapterTemplate").asText(fallbackProfile.chapterTemplate()),
                profileNode.path("pageTemplate").asText(fallbackProfile.pageTemplate()),
                profileNode.path("pagePad").asInt(fallbackProfile.pagePad()),
                profileNode.path("chapterPad").asInt(fallbackProfile.chapterPad()),
                profileNode.path("volumePad").asInt(fallbackProfile.volumePad())
            ));
        });
        return profiles;
    }

    private RavenVpnSettings loadVpnSettings() throws Exception {
        JsonNode settingsNode = Optional.ofNullable(brokerClient.getSetting(VPN_KEY).get("value")).orElse(null);
        JsonNode passwordNode = Optional.ofNullable(brokerClient.getSecret(VPN_PASSWORD_KEY).get("value")).orElse(null);
        boolean enabled = settingsNode != null && settingsNode.path("enabled").asBoolean(false);
        String region = settingsNode != null ? normalize(settingsNode.path("region").asText("us_california"), "us_california") : "us_california";
        String piaUsername = settingsNode != null ? normalize(settingsNode.path("piaUsername").asText(""), "") : "";
        String piaPassword = passwordNode != null ? normalize(passwordNode.asText(""), "") : "";
        return new RavenVpnSettings(enabled, region, piaUsername, piaPassword);
    }
}
