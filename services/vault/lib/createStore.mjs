import {preparePortalStateCommit, commitMysqlPortalState} from "./portalStateCommit.mjs";
import {createHash, randomUUID} from "node:crypto";

import mysql from "mysql2/promise";
import {boundedMysqlPool} from "./boundedMysqlPool.mjs";
import {deriveLegacyPermissions, seedPermissionGroups} from "@scriptarr/access";
import {createCachedStore} from "./createCachedStore.mjs";
import {ensureLegacyRavenCatalogDefaults} from "./legacyRavenCatalogCompatibility.mjs";
import {createConversionJobs, createMemoryConversionRepository} from "./conversionJobs.mjs";
import {createMysqlConversionRepository} from "./mysqlConversionRepository.mjs";
import {validateConversionChapter, writeMysqlConversionChapter} from "./conversionCatalog.mjs";
import {conversionChapterFingerprint, repairedConversionChapter, writeMysqlConversionRepair} from "./conversionRepair.mjs";
import {hasAllRavenSegments, mergeRavenSegmentFields, normalizeRavenSegments} from "./ravenIngestSegments.mjs";
import {createScopedContentReset} from "./scopedContentReset.mjs";
import {createMemoryScopedResetAdapter, createMysqlScopedResetAdapter} from "./scopedResetAdapters.mjs";
import {isContentResetJob, CONTENT_RESET_JOB_SQL, previewFullResetExtras, clearFullResetExtras} from "./fullContentReset.mjs";
import {
  buildEffectiveUserAccess,
  ensureSeedPermissionGroups,
  ensureSingleDefaultGroup,
  getDefaultGroupId,
  normalizePermissionGroup
} from "./accessControl.mjs";
import {
  buildMemoryDatabaseOverview,
  buildMysqlDatabaseOverview,
  normalizeDatabaseSettingUpdate,
  readMemoryDatabaseTable,
  readMysqlDatabaseTable
} from "./databaseExplorer.mjs";
import {DEFAULT_EVENT_RETENTION_DAYS, normalizeEventFilters, normalizeVaultEvent} from "./vaultEvents.mjs";

const nowIso = () => new Date().toISOString();
const randomToken = (prefix) => `${prefix}_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
const toMysqlDateTime = (value, fallback = null) => {
  if (!value) {
    return fallback;
  }

  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) {
    return fallback;
  }

  return date.toISOString().replace("T", " ").replace("Z", "").slice(0, 23);
};
const toIsoTimestamp = (value, fallback = null) => {
  if (!value) {
    return fallback;
  }
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
};
const parseJsonColumn = (value, fallback = null) => {
  if (value == null) {
    return fallback;
  }
  if (typeof value === "string") {
    return JSON.parse(value);
  }
  return value;
};
const cloneJsonValue = (value, fallback = null) => {
  if (value == null) {
    return fallback;
  }
  return JSON.parse(JSON.stringify(value));
};
const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};
const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeScalarString = (value, fallback = "") => {
  if (typeof value === "string") {
    const normalized = value.trim();
    return normalized || fallback;
  }
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    const normalized = String(value).trim();
    return normalized || fallback;
  }
  return fallback;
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
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_SESSION_TTL_MS = 60 * 1000;
const resolveSessionTtlMs = (
  value = process.env.SCRIPTARR_SESSION_TTL_MS || DEFAULT_SESSION_TTL_MS,
  {allowShort = false} = {}
) => {
  const parsed = Number.parseInt(String(value || DEFAULT_SESSION_TTL_MS), 10) || DEFAULT_SESSION_TTL_MS;
  return Math.max(allowShort ? 1 : MIN_SESSION_TTL_MS, parsed);
};
const SESSION_TTL_MS = resolveSessionTtlMs();
const readStateKey = (discordUserId, mediaId) => `${normalizeString(discordUserId)}::${normalizeString(mediaId)}`;
const normalizeReadStateTimestamp = (value, fallback = null) => {
  const normalized = normalizeString(value);
  if (!normalized) {
    return fallback;
  }
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
};
const isSessionExpired = (session = {}, sessionTtlMs = SESSION_TTL_MS) => {
  const createdAt = Date.parse(String(session?.createdAt || session?.created_at || ""));
  const ttlMs = resolveSessionTtlMs(sessionTtlMs, {allowShort: true});
  return Number.isFinite(createdAt) && Date.now() - createdAt > ttlMs;
};
const toTitleReadState = (value = {}) => ({
  mediaId: normalizeString(value.mediaId || value.media_id),
  discordUserId: normalizeString(value.discordUserId || value.discord_user_id),
  startedAt: normalizeReadStateTimestamp(value.startedAt || value.started_at),
  completedAt: normalizeReadStateTimestamp(value.completedAt || value.completed_at),
  updatedAt: normalizeReadStateTimestamp(value.updatedAt || value.updated_at, nowIso())
});
const toChapterReadState = (value = {}) => ({
  mediaId: normalizeString(value.mediaId || value.media_id),
  chapterId: normalizeString(value.chapterId || value.chapter_id),
  discordUserId: normalizeString(value.discordUserId || value.discord_user_id),
  readAt: normalizeReadStateTimestamp(value.readAt || value.read_at, nowIso()),
  updatedAt: normalizeReadStateTimestamp(value.updatedAt || value.updated_at, nowIso())
});
const CONTENT_RESET_SETTING_PREFIXES = Object.freeze([
  "moon.following.",
  "moon.reader.bookmarks."
]);
const API_KEY_KINDS = new Set(["system", "user"]);
const normalizeApiKeyKind = (value, fallback = "system") => {
  const normalized = normalizeString(value, fallback).toLowerCase();
  return API_KEY_KINDS.has(normalized) ? normalized : fallback;
};
const normalizeApiKeyCreatedBy = (value = {}) => {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return {
      actorType: normalizeString(value.actorType, "user"),
      actorId: normalizeString(value.actorId || value.discordUserId || value.id),
      actorLabel: normalizeString(value.actorLabel || value.username || value.name, "Scriptarr user")
    };
  }
  const actorId = normalizeString(value);
  return {
    actorType: actorId ? "user" : "service",
    actorId,
    actorLabel: actorId || "Scriptarr"
  };
};
const normalizeApiKeyGroupIds = (value = []) => Array.from(new Set(
  (Array.isArray(value) ? value : [])
    .map((entry) => normalizeString(entry).toLowerCase())
    .filter(Boolean)
)).sort();
const normalizeApiKeyRecord = (value = {}, fallback = {}) => {
  const kind = normalizeApiKeyKind(value.kind ?? value.keyKind ?? fallback.kind, "system");
  const createdAt = toIsoTimestamp(value.createdAt || value.created_at, fallback.createdAt || nowIso()) || nowIso();
  const updatedAt = toIsoTimestamp(value.updatedAt || value.updated_at, fallback.updatedAt || createdAt) || createdAt;
  return {
    id: normalizeString(value.id || value.apiKeyId || value.api_key_id || fallback.id),
    name: normalizeString(value.name || value.keyName || value.key_name, normalizeString(fallback.name, "API key")),
    kind,
    enabled: normalizeBoolean(value.enabled, fallback.enabled !== false),
    keyHash: normalizeString(value.keyHash || value.key_hash, normalizeString(fallback.keyHash)),
    keyPrefix: normalizeString(value.keyPrefix || value.key_prefix, normalizeString(fallback.keyPrefix)),
    ownerDiscordUserId: kind === "user"
      ? normalizeString(value.ownerDiscordUserId || value.owner_discord_user_id, normalizeString(fallback.ownerDiscordUserId))
      : "",
    createdBy: normalizeApiKeyCreatedBy(value.createdBy ?? value.created_by ?? fallback.createdBy),
    groupIds: kind === "system" ? normalizeApiKeyGroupIds(value.groupIds ?? value.group_ids ?? fallback.groupIds) : [],
    lastUsedAt: toIsoTimestamp(value.lastUsedAt || value.last_used_at, fallback.lastUsedAt || null),
    createdAt,
    updatedAt,
    revokedAt: toIsoTimestamp(value.revokedAt || value.revoked_at, fallback.revokedAt || null)
  };
};
const validateApiKeyCreate = (entry) => {
  if (!entry.keyHash) {
    throw createConflictError("API key hash is required.", "API_KEY_REQUIRED");
  }
  if (entry.kind === "user" && !entry.ownerDiscordUserId) {
    throw createConflictError("User API keys require an owner.", "API_KEY_REQUIRED");
  }
};
const REQUEST_STATUSES = new Set([
  "pending",
  "unavailable",
  "denied",
  "blocked",
  "queued",
  "downloading",
  "completed",
  "failed",
  "expired",
  "cancelled"
]);
const ACTIVE_REQUEST_WORK_STATUSES = new Set(["pending", "unavailable", "queued", "downloading"]);
const normalizeRequestStatus = (value, fallback = "pending") => {
  const normalized = normalizeString(value, fallback).toLowerCase();
  return REQUEST_STATUSES.has(normalized) ? normalized : fallback;
};
const normalizeAvailabilityState = (value, fallback = "unavailable") => {
  const normalized = normalizeString(value, fallback).toLowerCase();
  return normalized === "available" ? "available" : "unavailable";
};
const normalizeRequestDetails = (value = {}) => {
  const next = value && typeof value === "object" ? cloneJsonValue(value, {}) : {};
  next.query = normalizeString(next.query);
  next.selectedMetadata = next.selectedMetadata && typeof next.selectedMetadata === "object"
    ? cloneJsonValue(next.selectedMetadata, null)
    : null;
  next.selectedDownload = next.selectedDownload && typeof next.selectedDownload === "object"
    ? cloneJsonValue(next.selectedDownload, null)
    : null;
  next.availability = normalizeAvailabilityState(
    next.availability,
    next.selectedDownload ? "available" : "unavailable"
  );
  next.sourceFoundAt = normalizeString(next.sourceFoundAt);
  next.sourceFoundOptions = Array.isArray(next.sourceFoundOptions) ? cloneJsonValue(next.sourceFoundOptions, []) : [];
  next.waitlist = Array.isArray(next.waitlist) ? cloneJsonValue(next.waitlist, []) : [];
  next.jobId = normalizeString(next.jobId || next.linkedJobId);
  next.taskId = normalizeString(next.taskId || next.linkedTaskId);
  delete next.linkedJobId;
  delete next.linkedTaskId;
  delete next.requestWorkKey;
  delete next.requestWorkKind;
  delete next.requestWorkHash;
  delete next.workKey;
  delete next.workKeyKind;
  delete next.workKeyHash;
  return next;
};
const mergeRequestDetails = (currentValue, patchValue) => {
  if (!patchValue || typeof patchValue !== "object") {
    return normalizeRequestDetails(currentValue);
  }
  return normalizeRequestDetails({
    ...cloneJsonValue(currentValue, {}),
    ...cloneJsonValue(patchValue, {})
  });
};
const defaultRequestEventMessage = (eventType) => {
  switch (normalizeString(eventType).toLowerCase()) {
    case "created":
      return "Request created.";
    case "approved":
      return "Request approved.";
    case "queued":
      return "Request queued for Raven.";
    case "downloading":
      return "Raven is downloading this title.";
    case "completed":
      return "Request completed.";
    case "failed":
      return "Request failed.";
    case "unavailable":
      return "No enabled download provider matched this request yet.";
    case "denied":
      return "Request denied.";
    case "blocked":
      return "Request blocked because Scriptarr is already tracking that title.";
    case "expired":
      return "Request expired after waiting too long without a source.";
    case "cancelled":
      return "Request cancelled by the requester.";
    case "source-found":
      return "Scriptarr found a new download source for this request.";
    default:
      return "Request updated.";
  }
};
const buildRequestTimelineEntry = ({
  eventType,
  message,
  actor,
  at = nowIso()
}) => ({
  type: normalizeString(eventType, "updated"),
  message: normalizeString(message, defaultRequestEventMessage(eventType)),
  at,
  actor: normalizeString(actor)
});
const buildInitialRequestTimeline = ({requestedBy, status}) => {
  const timeline = [buildRequestTimelineEntry({
    eventType: "created",
    actor: requestedBy
  })];
  const normalizedStatus = normalizeRequestStatus(status, "pending");
  if (normalizedStatus === "unavailable") {
    timeline.push(buildRequestTimelineEntry({
      eventType: "unavailable",
      actor: requestedBy
    }));
  }
  return timeline;
};
const buildRequestWorkIdentity = (value = {}) => {
  const details = value?.details && typeof value.details === "object" ? value.details : value;
  const selectedDownload = details?.selectedDownload && typeof details.selectedDownload === "object"
    ? details.selectedDownload
    : null;
  const selectedMetadata = details?.selectedMetadata && typeof details.selectedMetadata === "object"
    ? details.selectedMetadata
    : null;
  const providerId = normalizeString(selectedDownload?.providerId).toLowerCase();
  const titleUrl = normalizeString(selectedDownload?.titleUrl);
  if (providerId && titleUrl) {
    const key = `download:${providerId}::${titleUrl}`;
    return {
      key,
      hash: createHash("sha256").update(key).digest("hex"),
      kind: "download"
    };
  }

  const metadataProviderId = normalizeString(selectedMetadata?.provider).toLowerCase();
  const providerSeriesId = normalizeScalarString(selectedMetadata?.providerSeriesId);
  if (metadataProviderId && providerSeriesId) {
    const key = `metadata:${metadataProviderId}::${providerSeriesId}`;
    return {
      key,
      hash: createHash("sha256").update(key).digest("hex"),
      kind: "metadata"
    };
  }

  return {
    key: "",
    hash: "",
    kind: ""
  };
};
const requestStatusUsesWorkLock = (status) => ACTIVE_REQUEST_WORK_STATUSES.has(normalizeRequestStatus(status, "pending"));
const applyRequestWorkIdentity = (request = {}) => {
  const workIdentity = buildRequestWorkIdentity(request);
  const details = request.details && typeof request.details === "object"
    ? cloneJsonValue(request.details, {})
    : {};
  if (workIdentity.key) {
    details.requestWorkKey = workIdentity.key;
    details.requestWorkKind = workIdentity.kind;
    details.requestWorkHash = workIdentity.hash;
  }
  return {
    ...request,
    details,
    workKey: workIdentity.key,
    workKeyHash: workIdentity.hash,
    workKeyKind: workIdentity.kind
  };
};
const buildRequestWorkConflict = (existingRequestId, workIdentity) => {
  const error = createConflictError("That title is already queued or has an active request.", "REQUEST_WORK_KEY_CONFLICT");
  error.requestId = normalizeScalarString(existingRequestId);
  error.workKey = normalizeString(workIdentity?.key);
  error.workKeyKind = normalizeString(workIdentity?.kind);
  return error;
};
const applyRequestUpdate = (existing, update = {}) => {
  const next = {
    ...existing,
    title: Object.hasOwn(update, "title") ? normalizeString(update.title, existing.title) : existing.title,
    requestType: Object.hasOwn(update, "requestType") ? normalizeString(update.requestType, existing.requestType) : existing.requestType,
    notes: Object.hasOwn(update, "notes") ? normalizeString(update.notes) : existing.notes,
    status: Object.hasOwn(update, "status")
      ? normalizeRequestStatus(update.status, existing.status || "pending")
      : normalizeRequestStatus(existing.status, "pending"),
    moderatorComment: Object.hasOwn(update, "moderatorComment")
      ? normalizeString(update.moderatorComment)
      : normalizeString(existing.moderatorComment),
    details: Object.hasOwn(update, "details")
      ? normalizeRequestDetails(update.details)
      : mergeRequestDetails(existing.details, update.detailsMerge),
    updatedAt: nowIso(),
    revision: Number.parseInt(String(existing.revision || 1), 10) + 1
  };

  const nextTimeline = Array.isArray(existing.timeline) ? [...existing.timeline] : [];
  const requestedEventType = normalizeString(update.eventType);
  const shouldAppendStatusEvent = Object.hasOwn(update, "status")
    && next.status !== normalizeRequestStatus(existing.status, "pending")
    && update.appendStatusEvent !== false;
  const eventType = requestedEventType || (shouldAppendStatusEvent ? next.status : "");

  if (eventType) {
    nextTimeline.push(buildRequestTimelineEntry({
      eventType,
      message: update.eventMessage || update.comment,
      actor: update.actor
    }));
  }

  next.timeline = nextTimeline;
  return applyRequestWorkIdentity(next);
};

const sortRavenTitles = (titles) => [...titles].sort((left, right) => String(left.title || "").localeCompare(String(right.title || "")));
const RAVEN_TITLE_CARD_PAGE_SIZE_DEFAULT = 60;
const RAVEN_TITLE_CARD_PAGE_SIZE_MAX = 100;
const normalizeTypeSlug = (value, fallback = "manga") => {
  const normalized = normalizeScalarString(value, fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
  return normalized || fallback;
};
const normalizeRavenCatalogSegment = (value) => normalizeScalarString(value)
  .normalize("NFKD")
  .replace(/[\u0300-\u036f]/g, "")
  .toLowerCase()
  .replace(/&/g, " and ")
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "");
const ravenCatalogKeyFor = (title = {}) => {
  const typeSlug = normalizeTypeSlug(title.libraryTypeSlug || title.library_type_slug || title.mediaType || title.media_type, "");
  const titleSlug = normalizeRavenCatalogSegment(title.title);
  return typeSlug && titleSlug ? `${typeSlug}:${titleSlug}` : "";
};
const normalizeCardLetter = (value) => {
  const normalized = normalizeScalarString(value).toUpperCase();
  return /^[A-Z]$/.test(normalized) ? normalized : normalized === "#" ? "#" : "";
};
const resolveCardLetter = (title = "") => {
  const first = normalizeScalarString(title).trim().toUpperCase().charAt(0);
  return /^[A-Z]$/.test(first) ? first : "#";
};
const parseCardPageSize = (value) => Math.min(
  RAVEN_TITLE_CARD_PAGE_SIZE_MAX,
  Math.max(1, Number.parseInt(String(value || RAVEN_TITLE_CARD_PAGE_SIZE_DEFAULT), 10) || RAVEN_TITLE_CARD_PAGE_SIZE_DEFAULT)
);
const parseCardCursor = (value) => Math.max(0, Number.parseInt(String(value || 0), 10) || 0);
const normalizeCardSort = (value) => {
  const normalized = normalizeScalarString(value, "title").toLowerCase();
  return ["recent", "updated"].includes(normalized) ? "recent" : "title";
};
const normalizeCardIds = (value) => Array.from(new Set(
  (Array.isArray(value) ? value : String(value || "").split(","))
    .map((entry) => normalizeScalarString(entry))
    .filter(Boolean)
)).slice(0, RAVEN_TITLE_CARD_PAGE_SIZE_MAX);
const compactStringArray = (value, maxItems = 8) => {
  const seen = new Set();
  const entries = [];
  for (const item of Array.isArray(value) ? value : []) {
    const normalized = normalizeScalarString(item);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    entries.push(normalized);
    if (entries.length >= maxItems) {
      break;
    }
  }
  return entries;
};
const truncateText = (value, maxLength = 280) => {
  const normalized = normalizeScalarString(value);
  return normalized.length > maxLength ? `${normalized.slice(0, Math.max(0, maxLength - 3)).trim()}...` : normalized;
};
const toRavenTitleCard = (title = {}) => ({
  id: normalizeScalarString(title.id),
  title: normalizeScalarString(title.title, "Untitled"),
  mediaType: normalizeScalarString(title.mediaType, "manga"),
  libraryTypeLabel: normalizeScalarString(title.libraryTypeLabel, normalizeScalarString(title.mediaType, "Manga")),
  libraryTypeSlug: normalizeTypeSlug(title.libraryTypeSlug || title.mediaType),
  status: normalizeScalarString(title.status, "active"),
  latestChapter: normalizeScalarString(title.latestChapter, "Unknown"),
  coverAccent: normalizeScalarString(title.coverAccent, "#4f8f88"),
  coverUrl: normalizeScalarString(title.coverUrl),
  coverThumbUrl: "",
  sourceUrl: normalizeScalarString(title.sourceUrl),
  summary: truncateText(title.summary, 280),
  releaseLabel: normalizeScalarString(title.releaseLabel),
  chapterCount: Number.parseInt(String(title.chapterCount || 0), 10) || 0,
  chaptersDownloaded: Number.parseInt(String(title.chaptersDownloaded || 0), 10) || 0,
  author: normalizeScalarString(title.author),
  tags: compactStringArray(title.tags, 8),
  aliases: compactStringArray(title.aliases, 8),
  metadataProvider: normalizeScalarString(title.metadataProvider),
  metadataMatchedAt: toIsoTimestamp(title.metadataMatchedAt),
  updatedAt: toIsoTimestamp(title.updatedAt),
  qualityStatus: normalizeRavenQualityStatus(title.qualityStatus),
  cleanChapterCount: Math.max(0, Number.parseInt(String(title.cleanChapterCount || 0), 10) || 0),
  partialChapterCount: Math.max(0, Number.parseInt(String(title.partialChapterCount || 0), 10) || 0),
  missingContentCount: Math.max(0, Number.parseInt(String(title.missingContentCount || 0), 10) || 0),
  qualitySummary: truncateText(title.qualitySummary, 180),
  ingestStatus: normalizeRavenIngestStatus(title.ingestStatus),
  ingestedChapterCount: Math.max(0, Number.parseInt(String(title.ingestedChapterCount || 0), 10) || 0),
  ingestError: truncateText(title.ingestError, 180)
});
const ravenCardScore = (card = {}) => {
  const updatedAt = Date.parse(String(card.updatedAt || card.metadataMatchedAt || "")) || 0;
  return [
    card.ingestStatus === "ready" ? 100000000 : 0,
    Math.max(0, Number.parseInt(String(card.ingestedChapterCount || 0), 10) || 0) * 100000,
    normalizeScalarString(card.coverUrl) ? 10000 : 0,
    normalizeScalarString(card.summary) ? 5000 : 0,
    normalizeScalarString(card.metadataProvider) ? 2500 : 0,
    normalizeScalarString(card.sourceUrl) ? 1000 : 0,
    Math.max(0, Number.parseInt(String(card.chapterCount || 0), 10) || 0) * 10,
    Math.floor(updatedAt / 1000)
  ].reduce((sum, value) => sum + value, 0);
};
const preferRavenCard = (left, right) => {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  const scoreDelta = ravenCardScore(right) - ravenCardScore(left);
  if (scoreDelta !== 0) {
    return scoreDelta > 0 ? right : left;
  }
  return normalizeScalarString(left.id).localeCompare(normalizeScalarString(right.id), "en", {numeric: true}) <= 0 ? left : right;
};
const dedupeRavenTitleCards = (cards = []) => {
  const byKey = new Map();
  for (const card of cards) {
    const key = ravenCatalogKeyFor(card) || `id:${normalizeScalarString(card.id)}`;
    byKey.set(key, preferRavenCard(byKey.get(key), card));
  }
  return Array.from(byKey.values());
};
const buildRavenTitleCardPage = (titles = [], query = {}) => {
  const q = normalizeScalarString(query.q || query.query).toLowerCase();
  const type = normalizeTypeSlug(query.type || "", "");
  const letter = normalizeCardLetter(query.letter);
  const exactIds = normalizeCardIds(query.ids);
  const pageSize = parseCardPageSize(query.pageSize);
  const cursor = parseCardCursor(query.cursor);
  const sort = normalizeCardSort(query.sort);
  const cards = (Array.isArray(titles) ? titles : []).map(toRavenTitleCard).filter((card) => {
    if (exactIds.length && !exactIds.includes(card.id)) {
      return false;
    }
    if (type && normalizeTypeSlug(card.libraryTypeSlug || card.mediaType) !== type) {
      return false;
    }
    if (q) {
      const haystack = [
        card.title,
        card.libraryTypeLabel,
        card.libraryTypeSlug,
        card.mediaType,
        card.status,
        card.author,
        ...card.tags,
        ...card.aliases
      ].filter(Boolean).join(" ").toLowerCase();
      if (!haystack.includes(q)) {
        return false;
      }
    }
    return true;
  });
  const dedupedCards = dedupeRavenTitleCards(cards);
  dedupedCards.sort((left, right) => {
    if (exactIds.length) {
      return exactIds.indexOf(left.id) - exactIds.indexOf(right.id);
    }
    if (sort === "recent") {
      const delta = (Date.parse(right.updatedAt || right.metadataMatchedAt || "") || 0)
        - (Date.parse(left.updatedAt || left.metadataMatchedAt || "") || 0);
      if (delta !== 0) {
        return delta;
      }
    }
    const titleCompare = normalizeScalarString(left.title).localeCompare(normalizeScalarString(right.title), "en", {
      numeric: true,
      sensitivity: "base"
    });
    return titleCompare || normalizeScalarString(left.id).localeCompare(normalizeScalarString(right.id), "en", {numeric: true});
  });
  const byLetter = {"#": 0};
  const byType = {};
  for (let index = 0; index < 26; index += 1) {
    byLetter[String.fromCharCode(65 + index)] = 0;
  }
  for (const card of dedupedCards) {
    const resolvedLetter = resolveCardLetter(card.title);
    byLetter[resolvedLetter] = (byLetter[resolvedLetter] || 0) + 1;
    const resolvedType = normalizeTypeSlug(card.libraryTypeSlug || card.mediaType);
    byType[resolvedType] = (byType[resolvedType] || 0) + 1;
  }
  const letterFiltered = letter ? dedupedCards.filter((card) => resolveCardLetter(card.title) === letter) : dedupedCards;
  const page = letterFiltered.slice(cursor, cursor + pageSize);
  const nextOffset = cursor + page.length;
  return {
    titles: page,
    counts: {total: dedupedCards.length, byLetter, byType},
    filters: {q, type, letter, ids: exactIds, pageSize, sort},
    pageInfo: {
      cursor: String(cursor),
      nextCursor: nextOffset < letterFiltered.length ? String(nextOffset) : "",
      hasMore: nextOffset < letterFiltered.length,
      pageSize,
      total: letterFiltered.length
    }
  };
};
const hasCurrentReaderRevision = (chapter) => /^(?:avif|webp)-/.test(normalizeScalarString(chapter?.ingestRevision).toLowerCase()) && hasAllRavenSegments(chapter);
const isCurrentReaderChapter = (chapter) =>
  chapter?.available !== false
  && normalizeRavenIngestStatus(chapter?.ingestStatus) === "ready"
  && hasCurrentReaderRevision(chapter);
const sortReaderTargetChapters = (chapters = []) => [...(Array.isArray(chapters) ? chapters : [])]
  .filter(isCurrentReaderChapter)
  .sort((left, right) => {
    const leftNumber = Number.parseFloat(String(left?.chapterNumber || ""));
    const rightNumber = Number.parseFloat(String(right?.chapterNumber || ""));
    if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
      return leftNumber - rightNumber;
    }
    const leftDate = Date.parse(String(left?.releaseDate || ""));
    const rightDate = Date.parse(String(right?.releaseDate || ""));
    if (Number.isFinite(leftDate) && Number.isFinite(rightDate) && leftDate !== rightDate) {
      return leftDate - rightDate;
    }
    return normalizeScalarString(left?.label || left?.id).localeCompare(normalizeScalarString(right?.label || right?.id), "en", {
      numeric: true,
      sensitivity: "base"
    });
  });
const normalizeReaderTargetIds = (value) => normalizeCardIds(value);
const toReaderTargetChapter = (mediaId, chapter, kind, progress = null) => ({
  mediaId,
  chapterId: normalizeScalarString(chapter?.id),
  label: normalizeScalarString(chapter?.label, normalizeScalarString(chapter?.chapterNumber, "Chapter")),
  chapterNumber: normalizeScalarString(chapter?.chapterNumber),
  kind,
  positionRatio: kind === "continue" ? Number(progress?.positionRatio || 0) : 0,
  pageIndex: kind === "continue" ? Math.max(0, Number.parseInt(String(progress?.bookmark?.pageIndex || 0), 10) || 0) : 0,
  updatedAt: toIsoTimestamp(progress?.updatedAt)
});
const buildReaderTargets = ({titleIds = [], progress = [], chapterReads = [], chaptersByTitle = new Map()} = {}) => {
  const progressByTitle = new Map((Array.isArray(progress) ? progress : [])
    .map((entry) => [normalizeScalarString(entry.mediaId), entry])
    .filter(([mediaId]) => Boolean(mediaId)));
  const readIdsByTitle = new Map();
  for (const entry of Array.isArray(chapterReads) ? chapterReads : []) {
    const mediaId = normalizeScalarString(entry.mediaId);
    const chapterId = normalizeScalarString(entry.chapterId);
    if (!mediaId || !chapterId) {
      continue;
    }
    if (!readIdsByTitle.has(mediaId)) {
      readIdsByTitle.set(mediaId, new Set());
    }
    readIdsByTitle.get(mediaId).add(chapterId);
  }

  const targets = {};
  for (const titleId of normalizeReaderTargetIds(titleIds)) {
    const chapters = sortReaderTargetChapters(chaptersByTitle.get(titleId) || []);
    if (!chapters.length) {
      targets[titleId] = null;
      continue;
    }
    const progressEntry = progressByTitle.get(titleId) || null;
    const progressChapterId = normalizeScalarString(progressEntry?.bookmark?.chapterId);
    const progressChapter = progressChapterId ? chapters.find((chapter) => normalizeScalarString(chapter.id) === progressChapterId) : null;
    if (progressChapter) {
      targets[titleId] = toReaderTargetChapter(titleId, progressChapter, "continue", progressEntry);
      continue;
    }
    const readIds = readIdsByTitle.get(titleId) || new Set();
    const nextUnread = chapters.find((chapter) => !readIds.has(normalizeScalarString(chapter.id))) || null;
    if (nextUnread && readIds.size > 0) {
      targets[titleId] = toReaderTargetChapter(titleId, nextUnread, "next-unread");
      continue;
    }
    targets[titleId] = toReaderTargetChapter(titleId, nextUnread || chapters[0], "first");
  }
  return targets;
};
const sortRavenChapters = (chapters) => [...chapters].sort((left, right) => {
  const leftNumber = Number.parseFloat(String(left.chapterNumber || "0"));
  const rightNumber = Number.parseFloat(String(right.chapterNumber || "0"));
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return rightNumber - leftNumber;
  }
  return String(right.chapterNumber || right.label || "").localeCompare(String(left.chapterNumber || left.label || ""));
});
const normalizeRavenQualityStatus = (value, fallback = "clean") => {
  const normalized = normalizeScalarString(value, fallback).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return normalized || fallback;
};
const normalizeIntegerArray = (value) => Array.isArray(value)
  ? value.map((entry) => Number.parseInt(String(entry), 10)).filter((entry) => Number.isFinite(entry) && entry > 0)
  : [];
const normalizeStringArray = (value) => Array.isArray(value)
  ? value.map((entry) => normalizeScalarString(entry)).filter(Boolean)
  : [];
const normalizeRavenIngestStatus = (value, fallback = "pending") => {
  const normalized = normalizeScalarString(value, fallback).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return ["ready", "running", "pending", "failed", "missing"].includes(normalized) ? normalized : fallback;
};
const normalizeRavenChapter = (chapter = {}) => {
  const ingestRevision = normalizeScalarString(chapter.ingestRevision);
  const ingestStatus = normalizeRavenIngestStatus(chapter.ingestStatus);
  return {
    id: chapter.id,
    label: chapter.label,
    chapterNumber: chapter.chapterNumber,
    pageCount: Number.parseInt(String(chapter.pageCount || 0), 10) || 0,
    releaseDate: chapter.releaseDate || null,
    available: chapter.available !== false,
    archivePath: chapter.archivePath || "",
    sourceUrl: chapter.sourceUrl || "",
    qualityStatus: normalizeRavenQualityStatus(chapter.qualityStatus),
    expectedPageCount: Math.max(0, Number.parseInt(String(chapter.expectedPageCount || chapter.pageCount || 0), 10) || 0),
    missingPageCount: Math.max(0, Number.parseInt(String(chapter.missingPageCount || 0), 10) || 0),
    missingPages: normalizeIntegerArray(chapter.missingPages),
    qualityNotes: normalizeStringArray(chapter.qualityNotes),
    ingestStatus: ingestStatus === "ready" && (!/^(?:avif|webp)-/.test(ingestRevision.toLowerCase()) || !hasAllRavenSegments(chapter)) ? "pending" : ingestStatus,
    ingestRevision,
    ingestedPageCount: Math.max(0, Number.parseInt(String(chapter.ingestedPageCount || 0), 10) || 0),
    ingestedAt: toIsoTimestamp(chapter.ingestedAt || chapter.ingested_at),
    ingestError: normalizeScalarString(chapter.ingestError),
    ingestManifestPath: normalizeScalarString(chapter.ingestManifestPath),
    updatedAt: toIsoTimestamp(chapter.updatedAt || chapter.updated_at),
    ...normalizeRavenSegments(chapter)
  };
};
const ravenChapterCheckpointAt = (chapter, previous, currentTime = Date.now()) => {
  const normalizedPrevious = previous ? normalizeRavenChapter(previous) : null;
  const withoutTimestamp = value => { const {updatedAt, ...fields} = value; return JSON.stringify(fields); };
  if (normalizedPrevious?.updatedAt && withoutTimestamp(chapter) === withoutTimestamp(normalizedPrevious)) return normalizedPrevious.updatedAt;
  return new Date(Math.max(Math.floor(currentTime / 1000) * 1000, (Date.parse(normalizedPrevious?.updatedAt) || 0) + 1000)).toISOString();
};
const summarizeRavenIngestStatus = (chapters = []) => {
  const rows = Array.isArray(chapters) ? chapters.map(normalizeRavenChapter) : [];
  if (!rows.length) {
    return {status: "pending", readyCount: 0, error: ""};
  }
  const readyCount = rows.filter((chapter) => chapter.ingestStatus === "ready").length;
  const failed = rows.find((chapter) => chapter.ingestStatus === "failed");
  if (failed) {
    return {status: "failed", readyCount, error: failed.ingestError || ""};
  }
  if (rows.some((chapter) => chapter.ingestStatus === "running")) {
    return {status: "running", readyCount, error: ""};
  }
  if (readyCount === rows.length) {
    return {status: "ready", readyCount, error: ""};
  }
  return {status: "pending", readyCount, error: ""};
};
const normalizeRavenTitle = (title, chapters = []) => {
  const normalizedChapters = sortRavenChapters(chapters.map(normalizeRavenChapter));
  const ingestSummary = summarizeRavenIngestStatus(normalizedChapters);
  const requestedIngestStatus = normalizeRavenIngestStatus(title.ingestStatus, ingestSummary.status);
  const ingestStatus = requestedIngestStatus === "ready" && ingestSummary.status !== "ready"
    ? ingestSummary.status
    : requestedIngestStatus;
  const requestedReadyCount = Math.max(0, Number.parseInt(String(title.ingestedChapterCount ?? ingestSummary.readyCount), 10) || 0);
  const ingestedChapterCount = ingestStatus === "ready"
    ? Math.max(0, requestedReadyCount)
    : Math.min(requestedReadyCount, ingestSummary.readyCount);
  return {
    id: title.id,
    title: title.title,
    mediaType: title.mediaType || "manga",
    libraryTypeLabel: title.libraryTypeLabel || title.mediaType || "manga",
    libraryTypeSlug: title.libraryTypeSlug || title.mediaType || "manga",
    status: title.status || "active",
    latestChapter: title.latestChapter || "",
    coverAccent: title.coverAccent || "#4f8f88",
    summary: title.summary || "",
    releaseLabel: title.releaseLabel || "",
    chapterCount: Number.parseInt(String(title.chapterCount || 0), 10) || 0,
    chaptersDownloaded: Number.parseInt(String(title.chaptersDownloaded || 0), 10) || 0,
    author: title.author || "",
    tags: Array.isArray(title.tags) ? title.tags : [],
    aliases: Array.isArray(title.aliases) ? title.aliases : [],
    metadataProvider: title.metadataProvider || "",
    metadataMatchedAt: toIsoTimestamp(title.metadataMatchedAt),
    relations: Array.isArray(title.relations) ? title.relations : [],
    sourceUrl: title.sourceUrl || "",
    coverUrl: title.coverUrl || "",
    workingRoot: title.workingRoot || "",
    downloadRoot: title.downloadRoot || "",
    qualityStatus: normalizeRavenQualityStatus(title.qualityStatus),
    cleanChapterCount: Math.max(0, Number.parseInt(String(title.cleanChapterCount || 0), 10) || 0),
    partialChapterCount: Math.max(0, Number.parseInt(String(title.partialChapterCount || 0), 10) || 0),
    missingContentCount: Math.max(0, Number.parseInt(String(title.missingContentCount || 0), 10) || 0),
    qualitySummary: title.qualitySummary || "",
    ingestStatus,
    ingestedChapterCount,
    ingestError: normalizeScalarString(title.ingestError, ingestSummary.error),
    updatedAt: toIsoTimestamp(title.updatedAt || title.updated_at),
    chapters: normalizedChapters
  };
};
const ravenTitleScore = (title = {}) => ravenCardScore(toRavenTitleCard(title))
  + (normalizeScalarString(title.downloadRoot) ? 500 : 0)
  + (Array.isArray(title.chapters) ? title.chapters.length * 10 : 0);
const preferRavenTitle = (left, right) => {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  const delta = ravenTitleScore(right) - ravenTitleScore(left);
  if (delta !== 0) {
    return delta > 0 ? right : left;
  }
  return normalizeScalarString(left.id).localeCompare(normalizeScalarString(right.id), "en", {numeric: true}) <= 0 ? left : right;
};
const groupRavenDuplicateTitles = (titles = [], {type = ""} = {}) => {
  const filterType = normalizeTypeSlug(type, "");
  const groups = new Map();
  for (const title of Array.isArray(titles) ? titles : []) {
    const normalizedTitle = normalizeRavenTitle(title, title.chapters || []);
    if (filterType && normalizeTypeSlug(normalizedTitle.libraryTypeSlug || normalizedTitle.mediaType) !== filterType) {
      continue;
    }
    const key = ravenCatalogKeyFor(normalizedTitle);
    if (!key) {
      continue;
    }
    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push(normalizedTitle);
  }
  return Array.from(groups.entries())
    .filter(([, entries]) => entries.length > 1)
    .map(([catalogKey, entries]) => {
      const canonical = entries.reduce((best, entry) => preferRavenTitle(best, entry), null);
      return {
        catalogKey,
        type: normalizeTypeSlug(canonical?.libraryTypeSlug || canonical?.mediaType, ""),
        title: canonical?.title || entries[0]?.title || "",
        canonicalId: canonical?.id || "",
        duplicateIds: entries.map((entry) => entry.id).filter((id) => id !== canonical?.id),
        count: entries.length,
        chapterCounts: entries.map((entry) => ({id: entry.id, chapters: entry.chapters.length})),
        titles: entries
      };
    })
    .sort((left, right) => left.catalogKey.localeCompare(right.catalogKey, "en", {numeric: true}));
};
const parseRavenDuplicateGroupLimit = (value) => {
  const parsed = Number.parseInt(String(value || 0), 10) || 0;
  return parsed > 0 ? Math.min(parsed, 500) : 0;
};
const filterRavenDuplicateTitleGroups = (groups = [], filters = {}) => {
  const catalogKey = normalizeScalarString(filters.catalogKey || filters.key);
  const limit = parseRavenDuplicateGroupLimit(filters.limit);
  const filtered = catalogKey
    ? groups.filter((group) => group.catalogKey === catalogKey)
    : groups;
  return limit ? filtered.slice(0, limit) : filtered;
};
const chapterMergeKey = (chapter = {}) =>
  normalizeRavenCatalogSegment(chapter.chapterNumber || chapter.label || chapter.id);
const ravenChapterScore = (chapter = {}) => [
  normalizeRavenIngestStatus(chapter.ingestStatus) === "ready" ? 100000 : 0,
  normalizeScalarString(chapter.ingestManifestPath) ? 10000 : 0,
  normalizeScalarString(chapter.archivePath) ? 5000 : 0,
  normalizeScalarString(chapter.sourceUrl) ? 1000 : 0,
  Math.max(0, Number.parseInt(String(chapter.ingestedPageCount || chapter.pageCount || 0), 10) || 0),
  Date.parse(String(chapter.updatedAt || chapter.ingestedAt || "")) || 0
].reduce((sum, value) => sum + value, 0);
const preferRavenChapter = (left, right) => {
  if (!left) {
    return right;
  }
  if (!right) {
    return left;
  }
  const delta = ravenChapterScore(right) - ravenChapterScore(left);
  if (delta !== 0) {
    return delta > 0 ? right : left;
  }
  return normalizeScalarString(left.id).localeCompare(normalizeScalarString(right.id), "en", {numeric: true}) <= 0 ? left : right;
};
const mergeRavenDuplicateTitleGroup = (titles = []) => {
  const normalizedTitles = titles.map((title) => normalizeRavenTitle(title, title.chapters || []));
  const canonical = normalizedTitles.reduce((best, entry) => preferRavenTitle(best, entry), null);
  const canonicalId = canonical?.id || "";
  const chapterByKey = new Map();
  const chapterIdMap = new Map();
  for (const title of normalizedTitles) {
    for (const chapter of title.chapters || []) {
      const key = chapterMergeKey(chapter);
      if (!key) {
        continue;
      }
      const existing = chapterByKey.get(key);
      const preferred = preferRavenChapter(existing, chapter);
      chapterByKey.set(key, preferred);
    }
  }
  const mergedChapters = sortRavenChapters(Array.from(chapterByKey.values()).map((chapter) => normalizeRavenChapter(chapter)));
  for (const title of normalizedTitles) {
    for (const chapter of title.chapters || []) {
      const preferred = chapterByKey.get(chapterMergeKey(chapter));
      if (preferred && chapter.id && preferred.id && chapter.id !== preferred.id) {
        chapterIdMap.set(chapter.id, preferred.id);
      }
    }
  }
  const mergedTitle = normalizeRavenTitle({
    ...canonical,
    id: canonicalId,
    latestChapter: mergedChapters[0]?.chapterNumber || canonical?.latestChapter || "",
    chapterCount: Math.max(canonical?.chapterCount || 0, mergedChapters.length),
    chaptersDownloaded: Math.max(canonical?.chaptersDownloaded || 0, mergedChapters.length),
    tags: Array.from(new Set(normalizedTitles.flatMap((title) => title.tags || []))),
    aliases: Array.from(new Set(normalizedTitles.flatMap((title) => title.aliases || []))),
    summary: normalizedTitles.map((title) => title.summary || "").sort((a, b) => b.length - a.length)[0] || "",
    coverUrl: normalizedTitles.map((title) => title.coverUrl || "").find(Boolean) || "",
    sourceUrl: normalizedTitles.map((title) => title.sourceUrl || "").find(Boolean) || "",
    downloadRoot: normalizedTitles.map((title) => title.downloadRoot || "").find(Boolean) || "",
    chapters: mergedChapters
  }, mergedChapters);
  return {canonicalId, title: mergedTitle, chapters: mergedChapters, chapterIdMap};
};
const TITLE_CHAPTER_PAGE_SIZE_DEFAULT = 40;
const TITLE_CHAPTER_PAGE_SIZE_MAX = 100;
const parseTitleChapterPageSize = (value) => Math.min(
  TITLE_CHAPTER_PAGE_SIZE_MAX,
  Math.max(1, Number.parseInt(String(value || TITLE_CHAPTER_PAGE_SIZE_DEFAULT), 10) || TITLE_CHAPTER_PAGE_SIZE_DEFAULT)
);
const parseTitleChapterCursor = (value) => Math.max(0, Number.parseInt(String(value || 0), 10) || 0);
const normalizeTitleChapterSort = (value) => {
  const normalized = normalizeScalarString(value, "newest").toLowerCase();
  return ["oldest", "number-desc", "number-asc"].includes(normalized) ? normalized : "newest";
};
const normalizeTitleChapterFilter = (value) => {
  const normalized = normalizeScalarString(value, "all").toLowerCase();
  return ["read", "unread"].includes(normalized) ? normalized : "all";
};
const toRavenTitleSummary = (title = {}) => ({
  id: normalizeScalarString(title.id),
  title: normalizeScalarString(title.title, "Untitled"),
  mediaType: normalizeScalarString(title.mediaType, "manga"),
  libraryTypeLabel: normalizeScalarString(title.libraryTypeLabel, normalizeScalarString(title.mediaType, "Manga")),
  libraryTypeSlug: normalizeTypeSlug(title.libraryTypeSlug || title.mediaType),
  status: normalizeScalarString(title.status, "active"),
  latestChapter: normalizeScalarString(title.latestChapter),
  coverAccent: normalizeScalarString(title.coverAccent, "#4f8f88"),
  summary: normalizeScalarString(title.summary),
  releaseLabel: normalizeScalarString(title.releaseLabel),
  chapterCount: Number.parseInt(String(title.chapterCount || 0), 10) || 0,
  chaptersDownloaded: Number.parseInt(String(title.chaptersDownloaded || 0), 10) || 0,
  author: normalizeScalarString(title.author),
  tags: normalizeStringArray(title.tags),
  aliases: normalizeStringArray(title.aliases),
  metadataProvider: normalizeScalarString(title.metadataProvider),
  metadataMatchedAt: toIsoTimestamp(title.metadataMatchedAt),
  relations: Array.isArray(title.relations) ? cloneJsonValue(title.relations, []) : [],
  sourceUrl: normalizeScalarString(title.sourceUrl),
  coverUrl: normalizeScalarString(title.coverUrl),
  qualityStatus: normalizeRavenQualityStatus(title.qualityStatus),
  cleanChapterCount: Math.max(0, Number.parseInt(String(title.cleanChapterCount || 0), 10) || 0),
  partialChapterCount: Math.max(0, Number.parseInt(String(title.partialChapterCount || 0), 10) || 0),
  missingContentCount: Math.max(0, Number.parseInt(String(title.missingContentCount || 0), 10) || 0),
  qualitySummary: normalizeScalarString(title.qualitySummary),
  ingestStatus: normalizeRavenIngestStatus(title.ingestStatus),
  ingestedChapterCount: Math.max(0, Number.parseInt(String(title.ingestedChapterCount || 0), 10) || 0),
  ingestError: normalizeScalarString(title.ingestError),
  updatedAt: toIsoTimestamp(title.updatedAt || title.updated_at)
});
const normalizeTitleProgress = (entry = {}) => entry ? {
  mediaId: normalizeScalarString(entry.mediaId || entry.media_id),
  discordUserId: normalizeScalarString(entry.discordUserId || entry.discord_user_id),
  chapterLabel: normalizeScalarString(entry.chapterLabel || entry.chapter_label),
  positionRatio: Number(entry.positionRatio ?? entry.position_ratio ?? 0) || 0,
  bookmark: entry.bookmark && typeof entry.bookmark === "object" ? cloneJsonValue(entry.bookmark, null) : null,
  updatedAt: toIsoTimestamp(entry.updatedAt || entry.updated_at)
} : null;
const decorateChaptersWithReadState = (chapters = [], chapterReads = []) => {
  const readByChapter = new Map(normalizeArray(chapterReads)
    .map((entry) => [normalizeScalarString(entry.chapterId || entry.chapter_id), entry])
    .filter(([chapterId]) => Boolean(chapterId)));
  return sortRavenChapters(normalizeArray(chapters).map(normalizeRavenChapter)).map((chapter) => {
    const readState = readByChapter.get(normalizeScalarString(chapter.id));
    return {
      ...chapter,
      read: Boolean(readState),
      readAt: toIsoTimestamp(readState?.readAt || readState?.read_at)
    };
  });
};
const compareTitleChaptersByNumber = (left = {}, right = {}) => {
  const leftNumber = Number.parseFloat(String(left.chapterNumber || ""));
  const rightNumber = Number.parseFloat(String(right.chapterNumber || ""));
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber) && leftNumber !== rightNumber) {
    return leftNumber - rightNumber;
  }
  return normalizeScalarString(left.label || left.id).localeCompare(normalizeScalarString(right.label || right.id), "en", {
    numeric: true,
    sensitivity: "base"
  });
};
const sortTitleChapterRows = (chapters = [], sort = "newest") => [...normalizeArray(chapters)].sort((left, right) => {
  const numberDelta = compareTitleChaptersByNumber(left, right);
  if (sort === "number-asc") {
    return numberDelta;
  }
  if (sort === "number-desc") {
    return -numberDelta;
  }
  const leftDate = Date.parse(String(left.releaseDate || ""));
  const rightDate = Date.parse(String(right.releaseDate || ""));
  if (sort === "oldest") {
    return (Number.isFinite(leftDate) ? leftDate : 0) - (Number.isFinite(rightDate) ? rightDate : 0) || numberDelta;
  }
  return (Number.isFinite(rightDate) ? rightDate : 0) - (Number.isFinite(leftDate) ? leftDate : 0) || -numberDelta;
});
const buildTitleChapterPage = ({titleId, chapters = [], chapterReads = [], query = {}} = {}) => {
  const sort = normalizeTitleChapterSort(query.sort);
  const filter = normalizeTitleChapterFilter(query.filter);
  const q = normalizeScalarString(query.q || query.query).toLowerCase();
  const pageSize = parseTitleChapterPageSize(query.pageSize);
  const cursor = parseTitleChapterCursor(query.cursor);
  const rows = decorateChaptersWithReadState(chapters, chapterReads).filter((chapter) => {
    if (filter === "read" && chapter.read !== true) {
      return false;
    }
    if (filter === "unread" && chapter.read === true) {
      return false;
    }
    if (!q) {
      return true;
    }
    return [
      chapter.id,
      chapter.label,
      chapter.chapterNumber,
      chapter.releaseDate,
      chapter.qualityStatus
    ].some((value) => normalizeScalarString(value).toLowerCase().includes(q));
  });
  const sortedRows = sortTitleChapterRows(rows, sort);
  const page = sortedRows.slice(cursor, cursor + pageSize);
  const nextOffset = cursor + page.length;
  return {
    titleId: normalizeScalarString(titleId),
    chapters: page,
    filters: {q, filter, sort, pageSize},
    pageInfo: {
      cursor: String(cursor),
      nextCursor: nextOffset < sortedRows.length ? String(nextOffset) : "",
      hasMore: nextOffset < sortedRows.length,
      pageSize,
      total: sortedRows.length
    }
  };
};
const toTitleChapterHint = (chapter = null, kind = "") => {
  if (!chapter?.id) {
    return null;
  }
  return {
    id: normalizeScalarString(chapter.id),
    label: normalizeScalarString(chapter.label, normalizeScalarString(chapter.chapterNumber, "Chapter")),
    chapterNumber: normalizeScalarString(chapter.chapterNumber),
    pageCount: Number.parseInt(String(chapter.pageCount || 0), 10) || 0,
    releaseDate: chapter.releaseDate || null,
    available: chapter.available !== false,
    read: chapter.read === true,
    readAt: toIsoTimestamp(chapter.readAt),
    kind
  };
};
const buildRavenTitleSummaryPayload = ({title = null, chapters = [], progress = null, titleState = null, chapterReads = []} = {}) => {
  if (!title?.id) {
    return null;
  }
  const decoratedChapters = decorateChaptersWithReadState(chapters, chapterReads);
  const availableChapters = sortTitleChapterRows(
    decoratedChapters.filter(isCurrentReaderChapter),
    "number-asc"
  );
  const latestChapter = sortTitleChapterRows(availableChapters, "newest")[0] || null;
  const normalizedProgress = normalizeTitleProgress(progress);
  const bookmarkChapterId = normalizeScalarString(normalizedProgress?.bookmark?.chapterId);
  const bookmarkChapter = bookmarkChapterId
    ? availableChapters.find((chapter) => normalizeScalarString(chapter.id) === bookmarkChapterId) || null
    : null;
  const nextUnreadChapter = availableChapters.find((chapter) => chapter.read !== true) || null;
  const readChapterIds = decoratedChapters
    .filter((chapter) => chapter.read === true)
    .map((chapter) => normalizeScalarString(chapter.id))
    .filter(Boolean);
  const readAvailableCount = availableChapters.filter((chapter) => chapter.read === true).length;
  const normalizedTitleState = titleState ? toTitleReadState(titleState) : null;
  const userState = {
    started: Boolean(normalizedTitleState?.startedAt || normalizedProgress?.updatedAt || readChapterIds.length),
    completed: Boolean(normalizedTitleState?.completedAt),
    bookshelf: Boolean(normalizedTitleState?.startedAt || normalizedProgress?.updatedAt || readChapterIds.length) && !normalizedTitleState?.completedAt,
    startedAt: normalizedTitleState?.startedAt || null,
    completedAt: normalizedTitleState?.completedAt || null,
    lastActivityAt: normalizedProgress?.updatedAt || normalizedTitleState?.updatedAt || null,
    chapterLabel: normalizedProgress?.chapterLabel || "",
    positionRatio: normalizedProgress?.positionRatio || 0,
    bookmark: normalizedProgress?.bookmark || null,
    readChapterIds,
    readAvailableCount,
    unreadAvailableCount: Math.max(0, availableChapters.length - readAvailableCount),
    totalAvailableChapters: availableChapters.length,
    nextUnreadChapterId: normalizeScalarString(nextUnreadChapter?.id),
    nextUnreadChapterLabel: normalizeScalarString(nextUnreadChapter?.label || nextUnreadChapter?.chapterNumber)
  };
  const titleSummary = toRavenTitleSummary(title);
  return {
    title: {
      ...titleSummary,
      userState
    },
    primaryChapter: toTitleChapterHint(bookmarkChapter || nextUnreadChapter || latestChapter, bookmarkChapter ? "continue" : nextUnreadChapter ? "next-unread" : "latest"),
    latestChapter: toTitleChapterHint(latestChapter, "latest")
  };
};

const sortVaultJobs = (jobs) => [...jobs].sort((left, right) =>
  String(right.updatedAt || right.createdAt || "").localeCompare(String(left.updatedAt || left.createdAt || ""))
);
const sortVaultJobTasks = (tasks) => [...tasks].sort((left, right) => {
  const leftOrder = Number.parseInt(String(left.sortOrder || 0), 10) || 0;
  const rightOrder = Number.parseInt(String(right.sortOrder || 0), 10) || 0;
  if (leftOrder !== rightOrder) {
    return leftOrder - rightOrder;
  }
  return String(left.updatedAt || left.createdAt || "").localeCompare(String(right.updatedAt || right.createdAt || ""));
});
const normalizeVaultJob = (job = {}) => ({
  jobId: String(job.jobId || randomUUID()),
  kind: String(job.kind || "generic"),
  ownerService: String(job.ownerService || "scriptarr"),
  status: String(job.status || "queued"),
  label: String(job.label || ""),
  requestedBy: String(job.requestedBy || ""),
  payload: job.payload && typeof job.payload === "object" ? job.payload : {},
  result: job.result && typeof job.result === "object" ? job.result : {},
  createdAt: String(job.createdAt || nowIso()),
  startedAt: job.startedAt || null,
  finishedAt: job.finishedAt || null,
  updatedAt: String(job.updatedAt || nowIso())
});
const normalizeVaultJobTask = (jobId, task = {}) => ({
  taskId: String(task.taskId || randomUUID()),
  jobId: String(jobId),
  taskKey: String(task.taskKey || ""),
  label: String(task.label || task.taskKey || ""),
  status: String(task.status || "queued"),
  message: String(task.message || ""),
  percent: Number.parseInt(String(task.percent || 0), 10) || 0,
  sortOrder: Number.parseInt(String(task.sortOrder || 0), 10) || 0,
  payload: task.payload && typeof task.payload === "object" ? task.payload : {},
  result: task.result && typeof task.result === "object" ? task.result : {},
  createdAt: String(task.createdAt || nowIso()),
  startedAt: task.startedAt || null,
  finishedAt: task.finishedAt || null,
  updatedAt: String(task.updatedAt || nowIso())
});
const buildRequestFromPayload = (payload, requestId) => {
  const status = normalizeRequestStatus(payload.status, payload.selectedDownload || payload.details?.selectedDownload ? "pending" : "unavailable");
  return applyRequestWorkIdentity({
    id: requestId,
    source: normalizeString(payload.source, "moon"),
    title: normalizeString(payload.title, "Untitled request"),
    requestType: normalizeString(payload.requestType, "manga"),
    notes: normalizeString(payload.notes),
    requestedBy: normalizeString(payload.requestedBy),
    status,
    moderatorComment: normalizeString(payload.moderatorComment),
    details: normalizeRequestDetails(payload.details ?? {
      query: payload.query,
      selectedMetadata: payload.selectedMetadata,
      selectedDownload: payload.selectedDownload,
      availability: payload.availability,
      jobId: payload.jobId,
      taskId: payload.taskId
    }),
    revision: 1,
    timeline: buildInitialRequestTimeline({
      requestedBy: payload.requestedBy,
      status
    }),
    createdAt: nowIso(),
    updatedAt: nowIso()
  });
};

const createConflictError = (message, code) => {
  const error = new Error(message);
  error.code = code;
  return error;
};

const NOONA_CHAT_MEMBER_AI_MIGRATION_KEY = "vault.access.noonaChatMemberAiMigrated.v1";
const MEMBER_GROUP_ID = "member";
const MEMBER_AI_GROUP_ID = "member-ai";

const createMemoryStore = (options = {}) => {
  const sessionTtlMs = resolveSessionTtlMs(options.sessionTtlMs ?? SESSION_TTL_MS, {
    allowShort: Object.hasOwn(options, "sessionTtlMs")
  });
  const state = {
    users: new Map(),
    permissionGroups: new Map(),
    userGroupAssignments: new Map(),
    apiKeys: new Map(),
    sessions: new Map(),
    settings: new Map(),
    secrets: new Map(),
    requests: new Map(),
    requestWorkLocks: new Map(),
    progress: new Map(),
    titleReadStates: new Map(),
    chapterReadStates: new Map(),
    ravenTitles: new Map(),
    ravenChapters: new Map(),
    ravenTitleAliases: new Map(),
    ravenDownloadTasks: new Map(),
    ravenMetadataMatches: new Map(),
    jobs: new Map(),
    jobTasks: new Map(),
    events: new Map(),
    requestSeq: 1,
    eventSeq: 1
  };
  const conversionRepository = createMemoryConversionRepository({now: options.conversionNow || Date.now});

  const readMemoryGroups = () => ensureSingleDefaultGroup(Array.from(state.permissionGroups.values()));
  const persistMemoryGroups = (groups) => {
    state.permissionGroups.clear();
    for (const group of ensureSingleDefaultGroup(groups)) {
      state.permissionGroups.set(group.id, group);
    }
  };
  const seedMemoryGroups = () => {
    persistMemoryGroups(ensureSeedPermissionGroups(Array.from(state.permissionGroups.values()), nowIso));
  };
  const markMemoryMigration = (key) => {
    state.settings.set(key, {key, value: {completedAt: nowIso()}, updatedAt: nowIso()});
  };
  const migrateMemoryNoonaChatMembers = () => {
    if (state.settings.has(NOONA_CHAT_MEMBER_AI_MIGRATION_KEY) || !state.permissionGroups.has(MEMBER_AI_GROUP_ID)) {
      return;
    }
    const affected = [];
    for (const user of state.users.values()) {
      if (user.role === "owner") {
        continue;
      }
      const assignments = state.userGroupAssignments.get(user.discordUserId || user.id);
      if (assignments?.size === 1 && assignments.has(MEMBER_GROUP_ID)) {
        state.userGroupAssignments.set(user.discordUserId || user.id, new Set([MEMBER_AI_GROUP_ID]));
        affected.push(user.discordUserId || user.id);
      }
    }
    markMemoryMigration(NOONA_CHAT_MEMBER_AI_MIGRATION_KEY);
    affected.forEach((discordUserId) => refreshMemoryUserAccess(discordUserId));
  };
  const getMemoryGroupIdsForUser = (discordUserId) => Array.from(state.userGroupAssignments.get(discordUserId) || []);
  const getMemoryGroupsForUser = (discordUserId) => getMemoryGroupIdsForUser(discordUserId)
    .map((groupId) => state.permissionGroups.get(groupId))
    .filter(Boolean);
  const refreshMemoryUserAccess = (discordUserId) => {
    const existing = state.users.get(discordUserId);
    if (!existing) {
      return null;
    }
    const next = buildEffectiveUserAccess(existing, existing.role === "owner" ? [] : getMemoryGroupsForUser(discordUserId));
    state.users.set(discordUserId, next);
    return next;
  };
  const refreshUsersForGroupIds = (groupIds = []) => {
    const affected = new Set();
    for (const [discordUserId, assignments] of state.userGroupAssignments.entries()) {
      if (Array.from(assignments).some((groupId) => groupIds.includes(groupId))) {
        affected.add(discordUserId);
      }
    }
    for (const discordUserId of affected) {
      refreshMemoryUserAccess(discordUserId);
    }
  };
  const ensureDefaultGroupAssignment = (discordUserId, preferredGroupId = "") => {
    const existing = state.userGroupAssignments.get(discordUserId);
    if (existing?.size) {
      return;
    }
    const normalizedPreferredGroupId = normalizeString(preferredGroupId);
    const defaultGroupId = normalizedPreferredGroupId && state.permissionGroups.has(normalizedPreferredGroupId)
      ? normalizedPreferredGroupId
      : getDefaultGroupId(readMemoryGroups());
    if (!defaultGroupId) {
      return;
    }
    state.userGroupAssignments.set(discordUserId, new Set([defaultGroupId]));
  };
  const clearMemorySessionsForUser = (discordUserId) => {
    for (const [token, session] of state.sessions.entries()) {
      if (session.discordUserId === discordUserId) {
        state.sessions.delete(token);
      }
    }
  };
  const resolveMemoryRavenTitleId = (titleId) => {
    const normalizedTitleId = normalizeString(titleId);
    if (!normalizedTitleId) {
      return "";
    }
    if (state.ravenTitles.has(normalizedTitleId)) {
      return normalizedTitleId;
    }
    const canonicalId = state.ravenTitleAliases.get(normalizedTitleId);
    return normalizeString(canonicalId, normalizedTitleId);
  };
  const findMemoryCanonicalTitleId = (title) => {
    const requestedTitleId = normalizeString(title?.id);
    if (state.ravenTitles.has(requestedTitleId)) {
      return requestedTitleId;
    }
    const key = ravenCatalogKeyFor(title);
    if (!key) {
      return normalizeString(title?.id);
    }
    let best = null;
    for (const candidate of state.ravenTitles.values()) {
      if (ravenCatalogKeyFor(candidate) !== key) {
        continue;
      }
      if (!best) {
        best = candidate;
        continue;
      }
      best = preferRavenCard(toRavenTitleCard(best), toRavenTitleCard(candidate))?.id === candidate.id ? candidate : best;
    }
    return normalizeString(best?.id, normalizeString(title?.id));
  };
  const getMemoryTitleState = (discordUserId, mediaId) => state.titleReadStates.get(readStateKey(discordUserId, mediaId)) || null;
  const setMemoryTitleState = (payload) => {
    const normalized = toTitleReadState(payload);
    state.titleReadStates.set(readStateKey(normalized.discordUserId, normalized.mediaId), normalized);
    return normalized;
  };
  const getMemoryChapterReads = (discordUserId, mediaId = "") => {
    const keyPrefix = mediaId ? `${readStateKey(discordUserId, mediaId)}::` : `${normalizeString(discordUserId)}::`;
    return Array.from(state.chapterReadStates.entries())
      .filter(([key]) => key.startsWith(keyPrefix))
      .map(([, value]) => value);
  };
  const setMemoryChapterRead = (payload) => {
    const normalized = toChapterReadState(payload);
    state.chapterReadStates.set(
      `${readStateKey(normalized.discordUserId, normalized.mediaId)}::${normalized.chapterId}`,
      normalized
    );
    return normalized;
  };
  const clearMemoryChapterReadsForTitle = (discordUserId, mediaId) => {
    const prefix = `${readStateKey(discordUserId, mediaId)}::`;
    let removed = 0;
    for (const key of Array.from(state.chapterReadStates.keys())) {
      if (key.startsWith(prefix)) {
        state.chapterReadStates.delete(key);
        removed += 1;
      }
    }
    return removed;
  };
  const clearMemoryContentReset = () => {
    const preview = {
      requests: state.requests.size,
      requestWorkLocks: state.requestWorkLocks.size,
      progress: state.progress.size,
      titleReadStates: state.titleReadStates.size,
      chapterReadStates: state.chapterReadStates.size,
      followingSettings: Array.from(state.settings.keys()).filter((key) => key.startsWith("moon.following.")).length,
      bookmarkSettings: Array.from(state.settings.keys()).filter((key) => key.startsWith("moon.reader.bookmarks.")).length,
      ravenTitles: state.ravenTitles.size,
      ravenTitleAliases: state.ravenTitleAliases.size,
      ravenChapters: Array.from(state.ravenChapters.values()).reduce((sum, entries) => sum + entries.size, 0),
      ravenMetadataMatches: state.ravenMetadataMatches.size,
      ravenDownloadTasks: state.ravenDownloadTasks.size,
      ravenJobs: Array.from(state.jobs.values()).filter(isContentResetJob).length,
      ravenJobTasks: Array.from(state.jobTasks.values()).filter((task) => {
        const job = state.jobs.get(task.jobId);
        return isContentResetJob(job);
      }).length
    };
    state.requests.clear();
    state.requestWorkLocks.clear();
    state.progress.clear();
    state.titleReadStates.clear();
    state.chapterReadStates.clear();
    for (const key of Array.from(state.settings.keys())) {
      if (CONTENT_RESET_SETTING_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        state.settings.delete(key);
      }
    }
    state.ravenTitles.clear();
    state.ravenTitleAliases.clear();
    state.ravenChapters.clear();
    state.ravenMetadataMatches.clear();
    state.ravenDownloadTasks.clear();
    const ravenJobIds = Array.from(state.jobs.values())
      .filter(isContentResetJob)
      .map((job) => job.jobId);
    for (const jobId of ravenJobIds) {
      state.jobs.delete(jobId);
    }
    for (const [taskId, task] of Array.from(state.jobTasks.entries())) {
      if (ravenJobIds.includes(task.jobId)) {
        state.jobTasks.delete(taskId);
      }
    }
    return preview;
  };
  const listMemoryEvents = (filters = {}) => {
    const normalized = normalizeEventFilters(filters);
    const query = normalized.query.toLowerCase();
    const sinceTime = normalized.since ? Date.parse(normalized.since) : Number.NaN;
    const untilTime = normalized.until ? Date.parse(normalized.until) : Number.NaN;
    const filtered = Array.from(state.events.values()).filter((event) => {
      const createdTime = Date.parse(event.createdAt || "");
      const matchesQuery = !query || [
        event.message,
        event.domain,
        event.eventType,
        event.actorLabel,
        event.actorId,
        event.targetType,
        event.targetId
      ].some((value) => normalizeScalarString(value).toLowerCase().includes(query));
      return (!normalized.domains.length || normalized.domains.includes(event.domain))
        && (!normalized.eventTypes.length || normalized.eventTypes.includes(event.eventType))
        && (!normalized.severities.length || normalized.severities.includes(event.severity))
        && (!normalized.actorType || event.actorType === normalized.actorType)
        && (!normalized.actorId || event.actorId === normalized.actorId)
        && (!normalized.targetType || event.targetType === normalized.targetType)
        && (!normalized.targetId || event.targetId === normalized.targetId)
        && (!normalized.afterSequence || Number(event.sequence || 0) > normalized.afterSequence)
        && (Number.isNaN(sinceTime) || (!Number.isNaN(createdTime) && createdTime >= sinceTime))
        && (Number.isNaN(untilTime) || (!Number.isNaN(createdTime) && createdTime <= untilTime))
        && matchesQuery;
    });
    filtered.sort((left, right) => normalized.newestFirst
      ? Number(right.sequence || 0) - Number(left.sequence || 0)
      : Number(left.sequence || 0) - Number(right.sequence || 0));
    return filtered.slice(0, normalized.limit);
  };

  const conversions = createConversionJobs({repository: conversionRepository, now: options.conversionNow || Date.now, capacity: options.conversionCapacity ?? 1,
    publishChapter: async (tx, job, chapter) => {
      const canonicalId = resolveMemoryRavenTitleId(job.spec.input.titleId);
      if (!state.ravenTitles.has(canonicalId)) throw Object.assign(new Error("The conversion title no longer exists."), {status: 409, code: "CONVERSION_CATALOG_CONFLICT"});
      const normalized = {...validateConversionChapter(job, chapter, normalizeRavenChapter), updatedAt: new Date(tx.now).toISOString()};
      const chapters = new Map(state.ravenChapters.get(canonicalId) || []);
      chapters.set(normalized.id, normalized);
      const aggregate = summarizeRavenIngestStatus(Array.from(chapters.values()));
      tx.afterCommit(() => {
        state.ravenChapters.set(canonicalId, chapters);
        state.ravenTitles.set(canonicalId, {...state.ravenTitles.get(canonicalId), ingestStatus: aggregate.status, ingestedChapterCount: aggregate.readyCount, updatedAt: normalized.updatedAt});
      });
      return normalized;
    },
    repairChapter: async (tx, job, body, repairOptions) => {
      const canonicalId = resolveMemoryRavenTitleId(job.spec.input.titleId);
      const current = state.ravenChapters.get(canonicalId)?.get(job.spec.input.chapterId);
      if (!state.ravenTitles.has(canonicalId) || !current) throw Object.assign(new Error("The repair chapter no longer exists."), {status: 409, code: "CONVERSION_CATALOG_CONFLICT"});
      const snapshot = normalizeRavenChapter(current);
      const desired = validateConversionChapter(job, body.chapter, normalizeRavenChapter);
      const repaired = repairedConversionChapter(job, desired, snapshot, body.repair.expectedCurrentChapterFingerprint, normalizeRavenChapter, tx.now, repairOptions);
      if (repairOptions.replay) return repaired;
      tx.afterCommit(() => {
        const latest = state.ravenChapters.get(canonicalId)?.get(job.spec.input.chapterId);
        if (!latest || conversionChapterFingerprint(normalizeRavenChapter(latest)) !== conversionChapterFingerprint(snapshot)) throw Object.assign(new Error("The chapter changed during repair."), {status: 409, code: "CONVERSION_CATALOG_CONFLICT"});
        const chapters = new Map(state.ravenChapters.get(canonicalId));
        chapters.set(repaired.id, repaired);
        const aggregate = summarizeRavenIngestStatus(Array.from(chapters.values()));
        state.ravenChapters.set(canonicalId, chapters);
        state.ravenTitles.set(canonicalId, {...state.ravenTitles.get(canonicalId), ingestStatus: aggregate.status, ingestedChapterCount: aggregate.readyCount, updatedAt: repaired.updatedAt});
      });
      return repaired;
    }});

  const scopedReset = createScopedContentReset({repository: conversionRepository,
    ...createMemoryScopedResetAdapter({state, resolveTitleId: resolveMemoryRavenTitleId, catalogKeyFor: ravenCatalogKeyFor, normalizeTitle: normalizeRavenTitle})});
  return {
    ...conversions,
    ...scopedReset,
    driver: "memory",
    sessionTtlMs,
    async init() {
      seedMemoryGroups();
      migrateMemoryNoonaChatMembers();
      return true;
    },
    async health() {
      return {ready: true, degraded: true, reason: "Running with the in-memory development store."};
    },
    async getBootstrapStatus(superuserId) {
      const owner = Array.from(state.users.values()).find((user) => user.role === "owner");
      return {
        ownerClaimed: Boolean(owner),
        superuserIdConfigured: Boolean(superuserId),
        superuserId,
        ownerDiscordUserId: owner?.discordUserId || null
      };
    },
    async upsertDiscordUser({discordUserId, username, avatarUrl, role, permissions, claimOwner = false, initialGroupId = ""}) {
      const owner = Array.from(state.users.values()).find((user) => user.role === "owner");
      if (claimOwner && owner && owner.discordUserId !== discordUserId) {
        const error = new Error("Owner already claimed.");
        error.code = "OWNER_ALREADY_CLAIMED";
        throw error;
      }
      const existing = state.users.get(discordUserId);
      const nextRole = claimOwner ? "owner" : existing?.role || role || "member";
      const next = {
        id: discordUserId,
        discordUserId,
        username,
        avatarUrl: avatarUrl || null,
        role: nextRole,
        permissions: Array.isArray(permissions) ? permissions : existing?.permissions || deriveLegacyPermissions({
          role: nextRole,
          isOwner: nextRole === "owner"
        }),
        createdAt: existing?.createdAt || nowIso(),
        updatedAt: nowIso()
      };
      state.users.set(discordUserId, next);
      if (nextRole !== "owner") {
        ensureDefaultGroupAssignment(discordUserId, initialGroupId);
      }
      return refreshMemoryUserAccess(discordUserId);
    },
    async updateDiscordUserProfile(discordUserId, {username, avatarUrl} = {}) {
      const existing = state.users.get(discordUserId);
      if (!existing) {
        return null;
      }
      state.users.set(discordUserId, {
        ...existing,
        username: normalizeString(username, existing.username || discordUserId),
        avatarUrl: avatarUrl || null,
        updatedAt: nowIso()
      });
      return refreshMemoryUserAccess(discordUserId);
    },
    async getUserByDiscordId(discordUserId) {
      const user = state.users.get(discordUserId);
      return user ? refreshMemoryUserAccess(discordUserId) : null;
    },
    async listUsers() {
      return Array.from(state.users.keys())
        .map((discordUserId) => refreshMemoryUserAccess(discordUserId))
        .filter(Boolean)
        .sort((left, right) => left.username.localeCompare(right.username));
    },
    async listPermissionGroups() {
      return readMemoryGroups();
    },
    async getPermissionGroup(groupId) {
      return state.permissionGroups.get(normalizeString(groupId)) || null;
    },
    async createPermissionGroup(payload) {
      const group = normalizePermissionGroup({
        ...payload,
        id: payload?.id || payload?.name,
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      if (state.permissionGroups.has(group.id)) {
        throw createConflictError("Permission group already exists.", "PERMISSION_GROUP_CONFLICT");
      }
      persistMemoryGroups([...readMemoryGroups(), group]);
      return state.permissionGroups.get(group.id) || group;
    },
    async updatePermissionGroup(groupId, payload) {
      const existing = state.permissionGroups.get(normalizeString(groupId));
      if (!existing) {
        return null;
      }
      const next = normalizePermissionGroup({
        ...existing,
        ...payload,
        id: existing.id,
        createdAt: existing.createdAt,
        updatedAt: nowIso()
      }, existing);
      persistMemoryGroups(readMemoryGroups().map((group) => group.id === existing.id ? next : group));
      refreshUsersForGroupIds([existing.id]);
      return state.permissionGroups.get(existing.id) || next;
    },
    async deletePermissionGroup(groupId) {
      const existing = state.permissionGroups.get(normalizeString(groupId));
      if (!existing) {
        return null;
      }
      if (existing.isDefault) {
        throw createConflictError("Choose a new default group before deleting the current default.", "DEFAULT_GROUP_REQUIRED");
      }
      const affectedUserIds = Array.from(state.userGroupAssignments.entries())
        .filter(([, assignments]) => assignments.has(existing.id))
        .map(([discordUserId]) => discordUserId);
      state.permissionGroups.delete(existing.id);
      for (const assignments of state.userGroupAssignments.values()) {
        assignments.delete(existing.id);
      }
      affectedUserIds.forEach((discordUserId) => refreshMemoryUserAccess(discordUserId));
      return existing;
    },
    async assignUserGroups(discordUserId, groupIds = []) {
      const user = state.users.get(discordUserId);
      if (!user) {
        return null;
      }
      if (user.role === "owner") {
        throw createConflictError("The protected owner cannot be reassigned.", "PROTECTED_OWNER");
      }
      const requestedGroupIds = Array.from(new Set((Array.isArray(groupIds) ? groupIds : [])
        .map((groupId) => normalizeString(groupId))
        .filter(Boolean)));
      const unknownGroupIds = requestedGroupIds.filter((groupId) => !state.permissionGroups.has(groupId));
      if (unknownGroupIds.length) {
        throw createConflictError(`Unknown permission group: ${unknownGroupIds[0]}.`, "UNKNOWN_PERMISSION_GROUP");
      }
      state.userGroupAssignments.set(discordUserId, new Set(requestedGroupIds));
      return refreshMemoryUserAccess(discordUserId);
    },
    async deleteUser(discordUserId) {
      const existing = state.users.get(discordUserId);
      if (!existing) {
        return null;
      }
      if (existing.role === "owner") {
        throw createConflictError("The protected owner cannot be deleted.", "PROTECTED_OWNER");
      }
      clearMemorySessionsForUser(discordUserId);
      state.userGroupAssignments.delete(discordUserId);
      state.users.delete(discordUserId);
      return existing;
    },
    async getAccessOverview() {
      const groups = readMemoryGroups();
      return {
        users: await this.listUsers(),
        groups,
        defaultGroupId: getDefaultGroupId(groups)
      };
    },
    async createApiKey(payload = {}) {
      const entry = normalizeApiKeyRecord({
        ...payload,
        id: payload.id || `ak_${randomUUID()}`,
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      validateApiKeyCreate(entry);
      if (Array.from(state.apiKeys.values()).some((key) => key.keyHash === entry.keyHash)) {
        throw createConflictError("API key already exists.", "API_KEY_CONFLICT");
      }
      state.apiKeys.set(entry.id, entry);
      return entry;
    },
    async listApiKeys(filters = {}) {
      const kind = normalizeString(filters.kind).toLowerCase();
      const ownerDiscordUserId = normalizeString(filters.ownerDiscordUserId);
      const includeRevoked = filters.includeRevoked !== false;
      return Array.from(state.apiKeys.values())
        .filter((entry) => (!kind || entry.kind === kind)
          && (!ownerDiscordUserId || entry.ownerDiscordUserId === ownerDiscordUserId)
          && (includeRevoked || !entry.revokedAt))
        .sort((left, right) => String(right.createdAt || "").localeCompare(String(left.createdAt || "")));
    },
    async getApiKey(apiKeyId) {
      return state.apiKeys.get(normalizeString(apiKeyId)) || null;
    },
    async updateApiKey(apiKeyId, payload = {}) {
      const existing = await this.getApiKey(apiKeyId);
      if (!existing) {
        return null;
      }
      const next = normalizeApiKeyRecord({
        ...existing,
        name: payload.name ?? existing.name,
        enabled: payload.enabled ?? existing.enabled,
        groupIds: Array.isArray(payload.groupIds) ? payload.groupIds : existing.groupIds,
        updatedAt: nowIso()
      }, existing);
      state.apiKeys.set(existing.id, next);
      return next;
    },
    async revokeApiKey(apiKeyId) {
      const existing = await this.getApiKey(apiKeyId);
      if (!existing) {
        return null;
      }
      const next = normalizeApiKeyRecord({
        ...existing,
        enabled: false,
        revokedAt: existing.revokedAt || nowIso(),
        updatedAt: nowIso()
      }, existing);
      state.apiKeys.set(existing.id, next);
      return next;
    },
    async resolveApiKey(keyHash) {
      const normalizedHash = normalizeString(keyHash);
      if (!normalizedHash) {
        return null;
      }
      const existing = Array.from(state.apiKeys.values()).find((entry) =>
        entry.keyHash === normalizedHash && entry.enabled && !entry.revokedAt
      );
      if (!existing) {
        return null;
      }
      const next = normalizeApiKeyRecord({
        ...existing,
        lastUsedAt: nowIso(),
        updatedAt: nowIso()
      }, existing);
      state.apiKeys.set(existing.id, next);
      return next;
    },
    async createSession({discordUserId}) {
      const token = randomToken("sess");
      const session = {
        token,
        discordUserId,
        createdAt: nowIso()
      };
      state.sessions.set(token, session);
      return session;
    },
    async clearSession(token) {
      const session = state.sessions.get(token) || null;
      if (session) {
        state.sessions.delete(token);
      }
      return session;
    },
    async clearSessionsForUser(discordUserId) {
      clearMemorySessionsForUser(discordUserId);
      return {ok: true};
    },
    async pruneExpiredSessions() {
      let removed = 0;
      for (const [token, session] of Array.from(state.sessions.entries())) {
        if (isSessionExpired(session, sessionTtlMs)) {
          state.sessions.delete(token);
          removed += 1;
        }
      }
      return {removed};
    },
    async getSession(token) {
      const session = state.sessions.get(token) || null;
      return session && !isSessionExpired(session, sessionTtlMs) ? session : null;
    },
    async getUserForSession(token) {
      const session = await this.getSession(token);
      if (!session) {
        return null;
      }
      return this.getUserByDiscordId(session.discordUserId);
    },
    async commitPortalState(key, expectedRevision, value) {
      const result = preparePortalStateCommit(key, expectedRevision, value, state.settings.get(key));
      if (result.committed) state.settings.set(key, result.setting);
      return structuredClone(result);
    },
    async setSetting(key, value) {
      state.settings.set(key, {key, value, updatedAt: nowIso()});
      return state.settings.get(key);
    },
    async getSetting(key) {
      return state.settings.get(key) || null;
    },
    async getDatabaseOverview() {
      return buildMemoryDatabaseOverview(state);
    },
    async getDatabaseTable(tableName, options = {}) {
      return readMemoryDatabaseTable(state, tableName, options);
    },
    async updateDatabaseSetting(key, value) {
      const normalized = normalizeDatabaseSettingUpdate(key, value);
      return this.setSetting(normalized.key, normalized.value);
    },
    async setSecret(key, value) {
      state.secrets.set(key, {key, value, updatedAt: nowIso()});
      return state.secrets.get(key);
    },
    async getSecret(key) {
      return state.secrets.get(key) || null;
    },
    async appendEvent(payload) {
      const event = normalizeVaultEvent({
        ...payload,
        sequence: state.eventSeq++
      }, nowIso);
      state.events.set(event.sequence, event);
      return event;
    },
    async listEvents(filters = {}) {
      return listMemoryEvents(filters);
    },
    async pruneEvents(retentionDays = DEFAULT_EVENT_RETENTION_DAYS) {
      const cutoff = Date.now() - (Number(retentionDays) * 24 * 60 * 60 * 1000);
      let removed = 0;
      for (const [sequence, event] of state.events.entries()) {
        const timestamp = Date.parse(event.createdAt || "");
        if (Number.isFinite(timestamp) && timestamp < cutoff) {
          state.events.delete(sequence);
          removed += 1;
        }
      }
      return {removed};
    },
    async listRequests() {
      return Array.from(state.requests.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async getRequest(id) {
      return state.requests.get(Number(id)) || null;
    },
    async createRequest(payload) {
      const id = state.requestSeq++;
      const request = buildRequestFromPayload(payload, id);
      if (requestStatusUsesWorkLock(request.status) && request.workKeyHash) {
        const existingLock = state.requestWorkLocks.get(request.workKeyHash);
        if (existingLock && existingLock.requestId !== id) {
          throw buildRequestWorkConflict(existingLock.requestId, request);
        }
      }
      state.requests.set(id, request);
      if (requestStatusUsesWorkLock(request.status) && request.workKeyHash) {
        state.requestWorkLocks.set(request.workKeyHash, {
          requestId: id,
          workKey: request.workKey
        });
      }
      return request;
    },
    async updateRequest(id, update) {
      const existing = state.requests.get(Number(id));
      if (!existing) {
        return null;
      }
      const expectedRevision = update.expectedRevision ?? update.revision;
      if (expectedRevision != null && Number(expectedRevision) !== Number(existing.revision || 1)) {
        throw createConflictError("Request revision conflict.", "REQUEST_REVISION_CONFLICT");
      }
      const next = applyRequestUpdate(existing, update);
      if (requestStatusUsesWorkLock(next.status) && next.workKeyHash) {
        const existingLock = state.requestWorkLocks.get(next.workKeyHash);
        if (existingLock && existingLock.requestId !== Number(id)) {
          throw buildRequestWorkConflict(existingLock.requestId, next);
        }
      }

      if (requestStatusUsesWorkLock(existing.status) && existing.workKeyHash && existing.workKeyHash !== next.workKeyHash) {
        const existingLock = state.requestWorkLocks.get(existing.workKeyHash);
        if (existingLock?.requestId === Number(id)) {
          state.requestWorkLocks.delete(existing.workKeyHash);
        }
      }
      if (requestStatusUsesWorkLock(existing.status) && existing.workKeyHash && !requestStatusUsesWorkLock(next.status)) {
        const existingLock = state.requestWorkLocks.get(existing.workKeyHash);
        if (existingLock?.requestId === Number(id)) {
          state.requestWorkLocks.delete(existing.workKeyHash);
        }
      }

      state.requests.set(Number(id), next);
      if (requestStatusUsesWorkLock(next.status) && next.workKeyHash) {
        state.requestWorkLocks.set(next.workKeyHash, {
          requestId: Number(id),
          workKey: next.workKey
        });
      }
      return next;
    },
    async reviewRequest(id, review) {
      return this.updateRequest(id, {
        status: review.status,
        moderatorComment: review.comment || "",
        comment: review.comment,
        actor: review.actor,
        expectedRevision: review.expectedRevision ?? review.revision
      });
    },
    async upsertProgress(entry) {
      state.progress.set(readStateKey(entry.discordUserId, entry.mediaId), {
        ...entry,
        updatedAt: nowIso()
      });
      return state.progress.get(readStateKey(entry.discordUserId, entry.mediaId));
    },
    async getProgressByUser(discordUserId) {
      return Array.from(state.progress.values()).filter((entry) => entry.discordUserId === discordUserId);
    },
    async deleteProgress(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const removed = state.progress.get(readStateKey(normalizedUserId, normalizedMediaId)) || null;
      state.progress.delete(readStateKey(normalizedUserId, normalizedMediaId));
      return {
        removed: Boolean(removed),
        progress: removed
      };
    },
    async getReadStateByUser(discordUserId, mediaId = "") {
      const normalizedUserId = normalizeString(discordUserId);
      const normalizedMediaId = normalizeString(mediaId);
      const titleStates = normalizedMediaId
        ? [getMemoryTitleState(normalizedUserId, normalizedMediaId)].filter(Boolean)
        : Array.from(state.titleReadStates.values()).filter((entry) => entry.discordUserId === normalizedUserId);
      const chapterReads = getMemoryChapterReads(normalizedUserId, normalizedMediaId);
      return {
        titleStates,
        chapterReads
      };
    },
    async markTitleRead(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const chapterIds = Array.from(new Set((Array.isArray(payload.chapterIds) ? payload.chapterIds : [])
        .map((chapterId) => normalizeString(chapterId))
        .filter(Boolean)));
      for (const chapterId of chapterIds) {
        setMemoryChapterRead({
          mediaId: normalizedMediaId,
          chapterId,
          discordUserId: normalizedUserId,
          readAt: payload.completedAt || nowIso(),
          updatedAt: nowIso()
        });
      }
      const titleState = setMemoryTitleState({
        mediaId: normalizedMediaId,
        discordUserId: normalizedUserId,
        startedAt: payload.startedAt || nowIso(),
        completedAt: payload.completedAt || nowIso(),
        updatedAt: nowIso()
      });
      return {
        titleState,
        chapterReads: getMemoryChapterReads(normalizedUserId, normalizedMediaId)
      };
    },
    async markTitleUnread(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      clearMemoryChapterReadsForTitle(normalizedUserId, normalizedMediaId);
      state.titleReadStates.delete(readStateKey(normalizedUserId, normalizedMediaId));
      state.progress.delete(readStateKey(normalizedUserId, normalizedMediaId));
      return {
        titleState: null,
        titleStates: [],
        chapterReads: []
      };
    },
    async markChapterRead(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const chapterRead = setMemoryChapterRead({
        mediaId: normalizedMediaId,
        chapterId: payload.chapterId,
        discordUserId: normalizedUserId,
        readAt: payload.readAt || nowIso(),
        updatedAt: nowIso()
      });
      const existing = getMemoryTitleState(normalizedUserId, normalizedMediaId);
      const titleState = setMemoryTitleState({
        mediaId: normalizedMediaId,
        discordUserId: normalizedUserId,
        startedAt: existing?.startedAt || payload.startedAt || nowIso(),
        completedAt: payload.completedAt ?? existing?.completedAt ?? null,
        updatedAt: nowIso()
      });
      return {
        titleState,
        chapterRead
      };
    },
    async markChapterUnread(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      state.chapterReadStates.delete(`${readStateKey(normalizedUserId, normalizedMediaId)}::${normalizeString(payload.chapterId)}`);
      const existing = getMemoryTitleState(normalizedUserId, normalizedMediaId);
      const titleState = setMemoryTitleState({
        mediaId: normalizedMediaId,
        discordUserId: normalizedUserId,
        startedAt: existing?.startedAt || payload.startedAt || nowIso(),
        completedAt: payload.completedAt ?? null,
        updatedAt: nowIso()
      });
      return {
        titleState,
        chapterReads: getMemoryChapterReads(normalizedUserId, normalizedMediaId)
      };
    },
    async previewContentReset() {
      return {
        driver: "memory",
        counts: {
          requests: state.requests.size,
          requestWorkLocks: state.requestWorkLocks.size,
          progress: state.progress.size,
          titleReadStates: state.titleReadStates.size,
          chapterReadStates: state.chapterReadStates.size,
          followingSettings: Array.from(state.settings.keys()).filter((key) => key.startsWith("moon.following.")).length,
          bookmarkSettings: Array.from(state.settings.keys()).filter((key) => key.startsWith("moon.reader.bookmarks.")).length,
          ravenTitles: state.ravenTitles.size,
          ravenTitleAliases: state.ravenTitleAliases.size,
          conversionJobs: conversionRepository.records.size,
          conversionClaims: conversionRepository.claims.size,
          contentResetOperations: conversionRepository.fences.size,
          ravenChapters: Array.from(state.ravenChapters.values()).reduce((sum, entries) => sum + entries.size, 0),
          ravenMetadataMatches: state.ravenMetadataMatches.size,
          ravenDownloadTasks: state.ravenDownloadTasks.size,
          ravenJobs: Array.from(state.jobs.values()).filter(isContentResetJob).length,
          ravenJobTasks: Array.from(state.jobTasks.values()).filter((task) => {
            const job = state.jobs.get(task.jobId);
            return isContentResetJob(job);
          }).length
        }
      };
    },
    async executeContentReset() {
      return conversionRepository.transaction(async tx => ({driver: "memory", counts: {...clearMemoryContentReset(), ...await tx.clearContent()}}));
    },
    async listRavenTitles() {
      return sortRavenTitles(Array.from(state.ravenTitles.values()).map((title) =>
        normalizeRavenTitle(title, Array.from((state.ravenChapters.get(resolveMemoryRavenTitleId(title.id)) || new Map()).values()))
      ));
    },
    async listRavenTitleCards(query = {}) {
      const exactIds = normalizeCardIds(query.ids);
      const resolvedExactIds = exactIds.length ? exactIds.map(resolveMemoryRavenTitleId) : [];
      return buildRavenTitleCardPage(Array.from(state.ravenTitles.values()), {
        ...query,
        ids: resolvedExactIds.length ? resolvedExactIds : exactIds
      });
    },
    async listReaderTargets({discordUserId = "", titleIds = []} = {}) {
      const normalizedUserId = normalizeString(discordUserId);
      const normalizedTitleIds = normalizeReaderTargetIds(titleIds);
      const resolvedTitleIds = normalizedTitleIds.map(resolveMemoryRavenTitleId);
      const chaptersByTitle = new Map();
      for (const titleId of resolvedTitleIds) {
        chaptersByTitle.set(titleId, Array.from((state.ravenChapters.get(titleId) || new Map()).values()));
      }
      const resolvedTargets = buildReaderTargets({
        titleIds: resolvedTitleIds,
        progress: Array.from(state.progress.values()).filter((entry) =>
          normalizeString(entry.discordUserId) === normalizedUserId && resolvedTitleIds.includes(resolveMemoryRavenTitleId(entry.mediaId))
        ).map((entry) => ({...entry, mediaId: resolveMemoryRavenTitleId(entry.mediaId)})),
        chapterReads: getMemoryChapterReads(normalizedUserId)
          .filter((entry) => resolvedTitleIds.includes(resolveMemoryRavenTitleId(entry.mediaId)))
          .map((entry) => ({...entry, mediaId: resolveMemoryRavenTitleId(entry.mediaId)})),
        chaptersByTitle
      });
      return Object.fromEntries(normalizedTitleIds.map((titleId, index) => [titleId, resolvedTargets[resolvedTitleIds[index]] || null]));
    },
    async getRavenTitle(titleId) {
      const resolvedTitleId = resolveMemoryRavenTitleId(titleId);
      const title = state.ravenTitles.get(resolvedTitleId);
      if (!title) {
        return null;
      }
      return normalizeRavenTitle(title, Array.from((state.ravenChapters.get(resolvedTitleId) || new Map()).values()));
    },
    async getRavenTitleSummary(titleId, {discordUserId = ""} = {}) {
      const normalizedTitleId = resolveMemoryRavenTitleId(titleId);
      const title = state.ravenTitles.get(normalizedTitleId);
      if (!title) {
        return null;
      }
      const normalizedUserId = normalizeString(discordUserId);
      return buildRavenTitleSummaryPayload({
        title,
        chapters: Array.from((state.ravenChapters.get(normalizedTitleId) || new Map()).values()),
        progress: normalizedUserId ? state.progress.get(readStateKey(normalizedUserId, normalizedTitleId)) || null : null,
        titleState: normalizedUserId ? getMemoryTitleState(normalizedUserId, normalizedTitleId) : null,
        chapterReads: normalizedUserId ? getMemoryChapterReads(normalizedUserId, normalizedTitleId) : []
      });
    },
    async listRavenTitleChapters(titleId, query = {}) {
      const normalizedTitleId = resolveMemoryRavenTitleId(titleId);
      if (!state.ravenTitles.has(normalizedTitleId)) {
        return null;
      }
      const normalizedUserId = normalizeString(query.discordUserId);
      return buildTitleChapterPage({
        titleId: normalizedTitleId,
        chapters: Array.from((state.ravenChapters.get(normalizedTitleId) || new Map()).values()),
        chapterReads: normalizedUserId ? getMemoryChapterReads(normalizedUserId, normalizedTitleId) : [],
        query
      });
    },
    async upsertRavenTitle(title) {
      const requestedTitleId = normalizeString(title.id);
      const canonicalTitleId = findMemoryCanonicalTitleId(title);
      if (requestedTitleId && canonicalTitleId && requestedTitleId !== canonicalTitleId) {
        state.ravenTitleAliases.set(requestedTitleId, canonicalTitleId);
      }
      const existing = state.ravenTitles.get(canonicalTitleId) || {};
      state.ravenTitles.set(canonicalTitleId, {
        ...existing,
        ...normalizeRavenTitle({...title, id: canonicalTitleId}, existing.chapters || []),
        updatedAt: nowIso()
      });
      return this.getRavenTitle(canonicalTitleId);
    },
    async replaceRavenChapters(titleId, chapters) {
      const canonicalTitleId = resolveMemoryRavenTitleId(titleId);
      const previous = state.ravenChapters.get(canonicalTitleId) || new Map();
      state.ravenChapters.set(canonicalTitleId, new Map(sortRavenChapters(chapters).map((chapter) => {
        const normalized = normalizeRavenChapter(mergeRavenSegmentFields(chapter, previous.get(chapter.id)));
        return [chapter.id, {...normalized, updatedAt: ravenChapterCheckpointAt(normalized, previous.get(chapter.id))}];
      })));
      return Array.from(state.ravenChapters.get(canonicalTitleId).values());
    },
    async upsertRavenChapter(titleId, chapter) {
      const canonicalTitleId = resolveMemoryRavenTitleId(titleId);
      const previous = state.ravenChapters.get(canonicalTitleId)?.get(chapter.id);
      const normalized = normalizeRavenChapter(mergeRavenSegmentFields(chapter, previous));
      const normalizedChapter = {...normalized, updatedAt: ravenChapterCheckpointAt(normalized, previous)};
      const chapters = state.ravenChapters.get(canonicalTitleId) || new Map();
      chapters.set(normalizedChapter.id, normalizedChapter);
      state.ravenChapters.set(canonicalTitleId, new Map(sortRavenChapters(Array.from(chapters.values())).map((entry) => [entry.id, entry])));
      return normalizedChapter;
    },
    async previewRavenTitleDuplicates(filters = {}) {
      const titles = Array.from(state.ravenTitles.values()).map((title) =>
        normalizeRavenTitle(title, Array.from((state.ravenChapters.get(title.id) || new Map()).values()))
      );
      const groups = filterRavenDuplicateTitleGroups(groupRavenDuplicateTitles(titles, filters), filters)
        .map(({titles: _titles, ...group}) => group);
      return {
        driver: "memory",
        groups,
        duplicateGroupCount: groups.length,
        duplicateTitleCount: groups.reduce((sum, group) => sum + group.duplicateIds.length, 0)
      };
    },
    async mergeRavenTitleDuplicates(filters = {}) {
      const preview = await this.previewRavenTitleDuplicates(filters);
      if (filters.dryRun !== false && filters.apply !== true) {
        return {...preview, dryRun: true, mergedGroups: []};
      }
      const allTitles = Array.from(state.ravenTitles.values()).map((title) =>
        normalizeRavenTitle(title, Array.from((state.ravenChapters.get(title.id) || new Map()).values()))
      );
      const grouped = filterRavenDuplicateTitleGroups(groupRavenDuplicateTitles(allTitles, filters), filters);
      const mergedGroups = [];
      for (const group of grouped) {
        const merged = mergeRavenDuplicateTitleGroup(group.titles);
        if (!merged.canonicalId) {
          continue;
        }
        state.ravenTitles.set(merged.canonicalId, {
          ...merged.title,
          updatedAt: nowIso()
        });
        state.ravenChapters.set(merged.canonicalId, new Map(merged.chapters.map((chapter) => [chapter.id, {
          ...chapter,
          updatedAt: nowIso()
        }])));
        for (const duplicateId of group.duplicateIds) {
          state.ravenTitleAliases.set(duplicateId, merged.canonicalId);
          state.ravenTitles.delete(duplicateId);
          state.ravenChapters.delete(duplicateId);
          if (!state.ravenMetadataMatches.has(merged.canonicalId) && state.ravenMetadataMatches.has(duplicateId)) {
            state.ravenMetadataMatches.set(merged.canonicalId, {
              ...state.ravenMetadataMatches.get(duplicateId),
              titleId: merged.canonicalId,
              updatedAt: nowIso()
            });
          }
          state.ravenMetadataMatches.delete(duplicateId);
          for (const [key, progress] of Array.from(state.progress.entries())) {
            if (progress.mediaId === duplicateId) {
              state.progress.delete(key);
              state.progress.set(readStateKey(progress.discordUserId, merged.canonicalId), {
                ...progress,
                mediaId: merged.canonicalId,
                updatedAt: nowIso()
              });
            }
          }
          for (const [key, titleState] of Array.from(state.titleReadStates.entries())) {
            if (titleState.mediaId === duplicateId) {
              state.titleReadStates.delete(key);
              state.titleReadStates.set(readStateKey(titleState.discordUserId, merged.canonicalId), {
                ...titleState,
                mediaId: merged.canonicalId,
                updatedAt: nowIso()
              });
            }
          }
          for (const [key, chapterRead] of Array.from(state.chapterReadStates.entries())) {
            if (chapterRead.mediaId === duplicateId) {
              state.chapterReadStates.delete(key);
              const chapterId = merged.chapterIdMap.get(chapterRead.chapterId) || chapterRead.chapterId;
              setMemoryChapterRead({
                ...chapterRead,
                mediaId: merged.canonicalId,
                chapterId,
                updatedAt: nowIso()
              });
            }
          }
        }
        mergedGroups.push({
          catalogKey: group.catalogKey,
          canonicalId: merged.canonicalId,
          duplicateIds: group.duplicateIds,
          chapterCount: merged.chapters.length
        });
      }
      return {
        driver: "memory",
        dryRun: false,
        mergedGroups,
        mergedGroupCount: mergedGroups.length,
        duplicateTitleCount: mergedGroups.reduce((sum, group) => sum + group.duplicateIds.length, 0)
      };
    },
    async listRavenDownloadTasks() {
      return Array.from(state.ravenDownloadTasks.values()).sort((left, right) =>
        String(right.queuedAt || right.updatedAt || "").localeCompare(String(left.queuedAt || left.updatedAt || ""))
      );
    },
    async upsertRavenDownloadTask(task) {
      state.ravenDownloadTasks.set(task.taskId, {
        ...(state.ravenDownloadTasks.get(task.taskId) || {}),
        ...task,
        updatedAt: task.updatedAt || nowIso()
      });
      return state.ravenDownloadTasks.get(task.taskId);
    },
    async deleteRavenDownloadTask(taskId) {
      const existed = state.ravenDownloadTasks.delete(taskId);
      return {removed: existed ? 1 : 0};
    },
    async getRavenMetadataMatch(titleId) {
      return state.ravenMetadataMatches.get(resolveMemoryRavenTitleId(titleId)) || null;
    },
    async setRavenMetadataMatch(titleId, value) {
      const canonicalTitleId = resolveMemoryRavenTitleId(titleId);
      const entry = {
        titleId: canonicalTitleId,
        ...value,
        updatedAt: nowIso()
      };
      state.ravenMetadataMatches.set(canonicalTitleId, entry);
      return entry;
    },
    async listJobs(filters = {}) {
      return sortVaultJobs(Array.from(state.jobs.values()).filter((job) =>
        (!filters.ownerService || job.ownerService === filters.ownerService)
        && (!filters.kind || job.kind === filters.kind)
        && (!filters.status || job.status === filters.status)
      ));
    },
    async getJob(jobId) {
      return state.jobs.get(jobId) || null;
    },
    async upsertJob(job) {
      const normalized = normalizeVaultJob({
        ...(state.jobs.get(job.jobId) || {}),
        ...job,
        updatedAt: nowIso()
      });
      state.jobs.set(normalized.jobId, normalized);
      return normalized;
    },
    async listJobTasks(filters = {}) {
      return sortVaultJobTasks(Array.from(state.jobTasks.values()).filter((task) =>
        (!filters.jobId || task.jobId === filters.jobId)
        && (!filters.status || task.status === filters.status)
      ));
    },
    async upsertJobTask(jobId, task) {
      const normalized = normalizeVaultJobTask(jobId, {
        ...(state.jobTasks.get(task.taskId) || {}),
        ...task,
        updatedAt: nowIso()
      });
      state.jobTasks.set(normalized.taskId, normalized);
      return normalized;
    }
  };
};

const createMysqlStore = (config) => {
  const sessionTtlMs = resolveSessionTtlMs(config.sessionTtlMs ?? SESSION_TTL_MS, {
    allowShort: Object.hasOwn(config, "sessionTtlMs")
  });
  const pool = boundedMysqlPool(mysql.createPool({
    host: config.mysql.host,
    port: config.mysql.port,
    user: config.mysql.user,
    password: config.mysql.password,
    database: config.mysql.database,
    // All catalogue timestamps are persisted as UTC text, independent of the host's local timezone.
    timezone: "Z",
    connectionLimit: 5,
    connectTimeout: 5000,
    waitForConnections: true,
    queueLimit: 100
  }));
  const conversionRepository = createMysqlConversionRepository(pool);

  const init = async () => {
    await conversionRepository.init();
    const ignoreKnownAlterError = async (sql) => {
      try {
        await pool.query(sql);
      } catch (error) {
        const message = String(error?.message || "");
        if (
          message.includes("Duplicate column name")
          || message.includes("Duplicate key name")
          || message.includes("already exists")
        ) {
          return;
        }
        throw error;
      }
    };

    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        discord_user_id VARCHAR(64) PRIMARY KEY,
        username VARCHAR(255) NOT NULL,
        avatar_url TEXT NULL,
        role_name VARCHAR(32) NOT NULL,
        permissions_json JSON NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_users_role_name (role_name)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS permission_groups (
        group_id VARCHAR(64) PRIMARY KEY,
        group_name VARCHAR(255) NOT NULL,
        description_text TEXT NULL,
        is_default TINYINT(1) NOT NULL DEFAULT 0,
        permissions_json JSON NOT NULL,
        admin_grants_json JSON NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS user_permission_groups (
        discord_user_id VARCHAR(64) NOT NULL,
        group_id VARCHAR(64) NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (discord_user_id, group_id),
        INDEX idx_user_permission_groups_group (group_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS api_keys (
        api_key_id VARCHAR(96) PRIMARY KEY,
        key_name VARCHAR(255) NOT NULL,
        key_kind VARCHAR(16) NOT NULL,
        enabled TINYINT(1) NOT NULL DEFAULT 1,
        key_hash CHAR(64) NOT NULL,
        key_prefix VARCHAR(32) NOT NULL,
        owner_discord_user_id VARCHAR(64) NULL,
        created_by_json JSON NOT NULL,
        group_ids_json JSON NOT NULL,
        last_used_at DATETIME NULL,
        revoked_at DATETIME NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        UNIQUE KEY idx_api_keys_hash (key_hash),
        INDEX idx_api_keys_kind_owner (key_kind, owner_discord_user_id),
        INDEX idx_api_keys_revoked (revoked_at)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        token VARCHAR(128) PRIMARY KEY,
        discord_user_id VARCHAR(64) NOT NULL,
        created_at DATETIME NOT NULL,
        INDEX idx_sessions_created_at (created_at),
        INDEX idx_sessions_discord_user_created_at (discord_user_id, created_at)
      )
    `);
    await ignoreKnownAlterError("ALTER TABLE users ADD INDEX idx_users_role_name (role_name)");
    await ignoreKnownAlterError("ALTER TABLE sessions ADD INDEX idx_sessions_created_at (created_at)");
    await ignoreKnownAlterError("ALTER TABLE sessions ADD INDEX idx_sessions_discord_user_created_at (discord_user_id, created_at)");
    await pool.query(`
      CREATE TABLE IF NOT EXISTS settings (
        setting_key VARCHAR(128) PRIMARY KEY,
        setting_value JSON NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS requests (
        id BIGINT PRIMARY KEY AUTO_INCREMENT,
        source VARCHAR(32) NOT NULL,
        title VARCHAR(255) NOT NULL,
        request_type VARCHAR(32) NOT NULL,
        notes TEXT NULL,
        requested_by VARCHAR(64) NOT NULL,
        status_name VARCHAR(32) NOT NULL,
        moderator_comment TEXT NULL,
        request_details_json JSON NULL,
        request_work_key TEXT NULL,
        request_work_key_hash CHAR(64) NULL,
        timeline_json JSON NOT NULL,
        revision_number INT NOT NULL DEFAULT 1,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS request_work_locks (
        request_work_key_hash CHAR(64) PRIMARY KEY,
        request_work_key TEXT NOT NULL,
        request_id BIGINT NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS media_progress (
        media_id VARCHAR(128) NOT NULL,
        discord_user_id VARCHAR(64) NOT NULL,
        chapter_label VARCHAR(128) NOT NULL,
        position_ratio DOUBLE NOT NULL,
        bookmark_json JSON NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (media_id, discord_user_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS media_title_state (
        media_id VARCHAR(128) NOT NULL,
        discord_user_id VARCHAR(64) NOT NULL,
        started_at DATETIME NULL,
        completed_at DATETIME NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (media_id, discord_user_id),
        INDEX idx_media_title_state_user (discord_user_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS media_chapter_reads (
        media_id VARCHAR(128) NOT NULL,
        chapter_id VARCHAR(191) NOT NULL,
        discord_user_id VARCHAR(64) NOT NULL,
        read_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (media_id, chapter_id, discord_user_id),
        INDEX idx_media_chapter_reads_user_media (discord_user_id, media_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS secrets (
        secret_key VARCHAR(128) PRIMARY KEY,
        secret_value JSON NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raven_titles (
        title_id VARCHAR(191) PRIMARY KEY,
        title VARCHAR(255) NOT NULL,
        media_type VARCHAR(64) NOT NULL,
        library_type_label VARCHAR(255) NULL,
        library_type_slug VARCHAR(191) NULL,
        status_name VARCHAR(64) NOT NULL,
        latest_chapter VARCHAR(64) NULL,
        cover_accent VARCHAR(32) NULL,
        summary TEXT NULL,
        release_label VARCHAR(64) NULL,
        chapter_count INT NOT NULL DEFAULT 0,
        chapters_downloaded INT NOT NULL DEFAULT 0,
        author_name VARCHAR(255) NULL,
        tags_json JSON NOT NULL,
        aliases_json JSON NOT NULL,
        relations_json JSON NOT NULL,
        metadata_provider VARCHAR(64) NULL,
        metadata_matched_at DATETIME NULL,
        source_url TEXT NULL,
        cover_url TEXT NULL,
        working_root TEXT NULL,
        download_root TEXT NULL,
        catalog_key VARCHAR(255) NULL,
        quality_status VARCHAR(64) NOT NULL DEFAULT 'clean',
        clean_chapter_count INT NOT NULL DEFAULT 0,
        partial_chapter_count INT NOT NULL DEFAULT 0,
        missing_content_count INT NOT NULL DEFAULT 0,
        quality_summary TEXT NULL,
        ingest_status VARCHAR(64) NOT NULL DEFAULT 'pending',
        ingested_chapter_count INT NOT NULL DEFAULT 0,
        ingest_error TEXT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await ensureLegacyRavenCatalogDefaults(pool);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raven_title_aliases (
        alias_title_id VARCHAR(191) PRIMARY KEY,
        canonical_title_id VARCHAR(191) NOT NULL,
        reason_text VARCHAR(128) NOT NULL,
        metadata_json JSON NOT NULL,
        created_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_raven_title_aliases_canonical (canonical_title_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raven_chapters (
        title_id VARCHAR(191) NOT NULL,
        chapter_id VARCHAR(191) NOT NULL,
        label_name VARCHAR(255) NOT NULL,
        chapter_number VARCHAR(64) NULL,
        page_count INT NOT NULL DEFAULT 0,
        release_date VARCHAR(64) NULL,
        is_available TINYINT(1) NOT NULL DEFAULT 1,
        archive_path TEXT NULL,
        source_url TEXT NULL,
        quality_status VARCHAR(64) NOT NULL DEFAULT 'clean',
        expected_page_count INT NOT NULL DEFAULT 0,
        missing_page_count INT NOT NULL DEFAULT 0,
        missing_pages_json JSON NULL,
        quality_notes_json JSON NULL,
        ingest_status VARCHAR(64) NOT NULL DEFAULT 'pending',
        ingest_revision VARCHAR(128) NULL,
        ingested_page_count INT NOT NULL DEFAULT 0,
        ingested_at DATETIME NULL,
        ingest_error TEXT NULL,
        ingest_manifest_path TEXT NULL,
        ingest_segments_json JSON NULL,
        updated_at DATETIME NOT NULL,
        PRIMARY KEY (title_id, chapter_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raven_download_tasks (
        task_id VARCHAR(191) PRIMARY KEY,
        title_id VARCHAR(191) NULL,
        title_name VARCHAR(255) NOT NULL,
        title_url TEXT NOT NULL,
        provider_id VARCHAR(128) NULL,
        request_id BIGINT NULL,
        request_type VARCHAR(64) NOT NULL,
        requested_by VARCHAR(64) NOT NULL,
        status_name VARCHAR(64) NOT NULL,
        message_text TEXT NULL,
        percent_value INT NOT NULL DEFAULT 0,
        details_json JSON NULL,
        queued_at DATETIME NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS raven_metadata_matches (
        title_id VARCHAR(191) PRIMARY KEY,
        provider_id VARCHAR(64) NOT NULL,
        provider_series_id VARCHAR(191) NOT NULL,
        details_json JSON NOT NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vault_jobs (
        job_id VARCHAR(191) PRIMARY KEY,
        job_kind VARCHAR(128) NOT NULL,
        owner_service VARCHAR(128) NOT NULL,
        status_name VARCHAR(64) NOT NULL,
        label_text VARCHAR(255) NULL,
        requested_by VARCHAR(255) NULL,
        payload_json JSON NOT NULL,
        result_json JSON NOT NULL,
        created_at DATETIME NOT NULL,
        started_at DATETIME NULL,
        finished_at DATETIME NULL,
        updated_at DATETIME NOT NULL
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vault_job_tasks (
        task_id VARCHAR(191) PRIMARY KEY,
        job_id VARCHAR(191) NOT NULL,
        task_key VARCHAR(191) NULL,
        label_text VARCHAR(255) NULL,
        status_name VARCHAR(64) NOT NULL,
        message_text TEXT NULL,
        percent_value INT NOT NULL DEFAULT 0,
        sort_order INT NOT NULL DEFAULT 0,
        payload_json JSON NOT NULL,
        result_json JSON NOT NULL,
        created_at DATETIME NOT NULL,
        started_at DATETIME NULL,
        finished_at DATETIME NULL,
        updated_at DATETIME NOT NULL,
        INDEX idx_vault_job_tasks_job (job_id)
      )
    `);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vault_events (
        event_seq BIGINT PRIMARY KEY AUTO_INCREMENT,
        event_id VARCHAR(191) NOT NULL UNIQUE,
        domain_name VARCHAR(64) NOT NULL,
        event_type VARCHAR(128) NOT NULL,
        severity_name VARCHAR(32) NOT NULL,
        actor_type VARCHAR(64) NOT NULL,
        actor_id VARCHAR(191) NULL,
        actor_label VARCHAR(255) NULL,
        target_type VARCHAR(64) NULL,
        target_id VARCHAR(191) NULL,
        message_text TEXT NOT NULL,
        metadata_json JSON NOT NULL,
        created_at DATETIME NOT NULL,
        INDEX idx_vault_events_domain_created (domain_name, created_at),
        INDEX idx_vault_events_actor (actor_id),
        INDEX idx_vault_events_target (target_id)
      )
    `);
    await ignoreKnownAlterError("ALTER TABLE requests ADD COLUMN request_details_json JSON NULL AFTER moderator_comment");
    await ignoreKnownAlterError("ALTER TABLE requests ADD COLUMN request_work_key TEXT NULL AFTER request_details_json");
    await ignoreKnownAlterError("ALTER TABLE requests ADD COLUMN request_work_key_hash CHAR(64) NULL AFTER request_work_key");
    await ignoreKnownAlterError("ALTER TABLE requests ADD COLUMN revision_number INT NOT NULL DEFAULT 1");
    await ignoreKnownAlterError("ALTER TABLE requests ADD INDEX idx_requests_work_key_hash (request_work_key_hash)");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN library_type_label VARCHAR(255) NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN library_type_slug VARCHAR(191) NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN working_root TEXT NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN quality_status VARCHAR(64) NOT NULL DEFAULT 'clean'");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN clean_chapter_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN partial_chapter_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN missing_content_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN quality_summary TEXT NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN ingest_status VARCHAR(64) NOT NULL DEFAULT 'pending'");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN ingested_chapter_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN ingest_error TEXT NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD COLUMN catalog_key VARCHAR(255) NULL AFTER download_root");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD INDEX idx_raven_titles_type_title (library_type_slug, title)");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD INDEX idx_raven_titles_updated (updated_at)");
    await ignoreKnownAlterError("ALTER TABLE raven_titles ADD INDEX idx_raven_titles_catalog_key (catalog_key)");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN quality_status VARCHAR(64) NOT NULL DEFAULT 'clean'");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN expected_page_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN missing_page_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN missing_pages_json JSON NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN quality_notes_json JSON NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingest_status VARCHAR(64) NOT NULL DEFAULT 'pending'");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingest_revision VARCHAR(128) NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingested_page_count INT NOT NULL DEFAULT 0");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingested_at DATETIME NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingest_error TEXT NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingest_manifest_path TEXT NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_chapters ADD COLUMN ingest_segments_json JSON NULL");
    await ignoreKnownAlterError("ALTER TABLE raven_download_tasks ADD COLUMN provider_id VARCHAR(128) NULL AFTER title_url");
    await ignoreKnownAlterError("ALTER TABLE raven_download_tasks ADD COLUMN request_id BIGINT NULL AFTER provider_id");
    await ignoreKnownAlterError("ALTER TABLE raven_download_tasks ADD COLUMN details_json JSON NULL AFTER percent_value");
    const [catalogRows] = await pool.query(`
      SELECT title_id, title, media_type, library_type_slug
      FROM raven_titles
      WHERE catalog_key IS NULL OR catalog_key = ''
      ORDER BY updated_at DESC, title_id ASC
      LIMIT 500
    `);
    for (const row of catalogRows) {
      const catalogKey = ravenCatalogKeyFor({
        title: row.title,
        mediaType: row.media_type,
        libraryTypeSlug: row.library_type_slug
      });
      if (catalogKey) {
        await pool.query("UPDATE raven_titles SET catalog_key = ? WHERE title_id = ?", [catalogKey, row.title_id]);
      }
    }

    const [requestRows] = await pool.query("SELECT * FROM requests ORDER BY created_at ASC, id ASC");
    await pool.query("DELETE FROM request_work_locks");
    const claimedWorkKeys = new Set();
    for (const row of requestRows) {
      const request = toRequest(row);
      await pool.query(`
        UPDATE requests
        SET request_work_key = ?, request_work_key_hash = ?
        WHERE id = ?
      `, [
        request.workKey || null,
        request.workKeyHash || null,
        row.id
      ]);
      if (!requestStatusUsesWorkLock(request.status) || !request.workKeyHash || claimedWorkKeys.has(request.workKeyHash)) {
        continue;
      }
      await pool.query(`
        INSERT INTO request_work_locks (request_work_key_hash, request_work_key, request_id, created_at, updated_at)
        VALUES (?, ?, ?, NOW(), NOW())
      `, [
        request.workKeyHash,
        request.workKey,
        row.id
      ]);
      claimedWorkKeys.add(request.workKeyHash);
    }

    const [groupRows] = await pool.query("SELECT * FROM permission_groups ORDER BY created_at ASC, group_name ASC");
    const seededGroups = ensureSeedPermissionGroups(groupRows.map((row) => ({
      id: row.group_id,
      name: row.group_name,
      description: row.description_text,
      isDefault: row.is_default === 1,
      permissions: parseJsonColumn(row.permissions_json, []),
      adminGrants: parseJsonColumn(row.admin_grants_json, {}),
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    })), nowIso);
    for (const group of seededGroups) {
      await pool.query(`
        INSERT INTO permission_groups (
          group_id, group_name, description_text, is_default, permissions_json, admin_grants_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          group_name = VALUES(group_name),
          description_text = VALUES(description_text),
          is_default = VALUES(is_default),
          permissions_json = VALUES(permissions_json),
          admin_grants_json = VALUES(admin_grants_json),
          updated_at = VALUES(updated_at)
      `, [
        group.id,
        group.name,
        group.description || null,
        group.isDefault ? 1 : 0,
        JSON.stringify(group.permissions || []),
        JSON.stringify(group.adminGrants || {}),
        toMysqlDateTime(group.createdAt, toMysqlDateTime(nowIso())),
        toMysqlDateTime(group.updatedAt, toMysqlDateTime(nowIso()))
      ]);
    }

    const [noonaMigrationRows] = await pool.query("SELECT setting_key FROM settings WHERE setting_key = ? LIMIT 1", [NOONA_CHAT_MEMBER_AI_MIGRATION_KEY]);
    if (!noonaMigrationRows[0] && seededGroups.some((group) => group.id === MEMBER_AI_GROUP_ID)) {
      const [userRows] = await pool.query("SELECT discord_user_id, role_name FROM users WHERE role_name <> 'owner'");
      for (const row of userRows) {
        const [assignmentRows] = await pool.query(
          "SELECT group_id FROM user_permission_groups WHERE discord_user_id = ?",
          [row.discord_user_id]
        );
        if (assignmentRows.length === 1 && assignmentRows[0]?.group_id === MEMBER_GROUP_ID) {
          await pool.query(`
            UPDATE user_permission_groups
            SET group_id = ?, updated_at = NOW()
            WHERE discord_user_id = ? AND group_id = ?
          `, [MEMBER_AI_GROUP_ID, row.discord_user_id, MEMBER_GROUP_ID]);
        }
      }
      await pool.query(`
        INSERT INTO settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, NOW())
        ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = NOW()
      `, [NOONA_CHAT_MEMBER_AI_MIGRATION_KEY, JSON.stringify({completedAt: nowIso()})]);
    }

    const defaultGroupId = getDefaultGroupId(seededGroups);
    if (defaultGroupId) {
      const [userRows] = await pool.query("SELECT discord_user_id, role_name FROM users WHERE role_name <> 'owner'");
      for (const row of userRows) {
        const [assignmentRows] = await pool.query(
          "SELECT group_id FROM user_permission_groups WHERE discord_user_id = ? LIMIT 1",
          [row.discord_user_id]
        );
        if (!assignmentRows[0]) {
          await pool.query(`
            INSERT INTO user_permission_groups (discord_user_id, group_id, created_at, updated_at)
            VALUES (?, ?, NOW(), NOW())
          `, [row.discord_user_id, defaultGroupId]);
        }
      }
      for (const row of userRows) {
        await refreshStoredUserAccess(pool, row.discord_user_id);
      }
    }

    const retentionCutoff = new Date(Date.now() - (DEFAULT_EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000));
    await pool.query("DELETE FROM vault_events WHERE created_at < ?", [toMysqlDateTime(retentionCutoff)]);
  };

  const toPermissionGroup = (row) => normalizePermissionGroup({
    id: row.group_id,
    name: row.group_name,
    description: row.description_text,
    isDefault: row.is_default === 1,
    permissions: parseJsonColumn(row.permissions_json, []),
    adminGrants: parseJsonColumn(row.admin_grants_json, {}),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  });
  const toStoredUser = (row) => ({
    id: row.discord_user_id,
    discordUserId: row.discord_user_id,
    username: row.username,
    avatarUrl: row.avatar_url,
    role: row.role_name,
    permissions: parseJsonColumn(row.permissions_json, []),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  });
  const toApiKey = (row) => normalizeApiKeyRecord({
    id: row.api_key_id,
    name: row.key_name,
    kind: row.key_kind,
    enabled: row.enabled === 1,
    keyHash: row.key_hash,
    keyPrefix: row.key_prefix,
    ownerDiscordUserId: row.owner_discord_user_id,
    createdBy: parseJsonColumn(row.created_by_json, {}),
    groupIds: parseJsonColumn(row.group_ids_json, []),
    lastUsedAt: row.last_used_at ? row.last_used_at.toISOString() : null,
    revokedAt: row.revoked_at ? row.revoked_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  });
  const toVaultEvent = (row) => normalizeVaultEvent({
    sequence: Number.parseInt(String(row.event_seq || 0), 10) || 0,
    eventId: row.event_id,
    domain: row.domain_name,
    eventType: row.event_type,
    severity: row.severity_name,
    actorType: row.actor_type,
    actorId: row.actor_id,
    actorLabel: row.actor_label,
    targetType: row.target_type,
    targetId: row.target_id,
    message: row.message_text,
    metadata: parseJsonColumn(row.metadata_json, {}),
    createdAt: row.created_at.toISOString()
  });
  const listPermissionGroupsFrom = async (executor = pool) => {
    const [rows] = await executor.query("SELECT * FROM permission_groups ORDER BY group_name ASC");
    return ensureSingleDefaultGroup(rows.map(toPermissionGroup));
  };
  const getPermissionGroupByIdFrom = async (executor, groupId) => {
    const [rows] = await executor.query("SELECT * FROM permission_groups WHERE group_id = ? LIMIT 1", [groupId]);
    return rows[0] ? toPermissionGroup(rows[0]) : null;
  };
  const listUserGroupAssignmentsFrom = async (executor = pool) => {
    const [rows] = await executor.query("SELECT * FROM user_permission_groups");
    return rows.map((row) => ({
      discordUserId: row.discord_user_id,
      groupId: row.group_id,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    }));
  };
  const listGroupsForUserFrom = async (executor, discordUserId) => {
    const [rows] = await executor.query(`
      SELECT permission_groups.*
      FROM user_permission_groups
      INNER JOIN permission_groups ON permission_groups.group_id = user_permission_groups.group_id
      WHERE user_permission_groups.discord_user_id = ?
      ORDER BY permission_groups.group_name ASC
    `, [discordUserId]);
    return rows.map(toPermissionGroup);
  };
  const hydrateUserRow = async (executor, row) => buildEffectiveUserAccess(
    toStoredUser(row),
    row.role_name === "owner" ? [] : await listGroupsForUserFrom(executor, row.discord_user_id)
  );
  const refreshStoredUserAccess = async (connection, discordUserId) => {
    const [rows] = await connection.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1", [discordUserId]);
    if (!rows[0]) {
      return null;
    }
    const next = await hydrateUserRow(connection, rows[0]);
    await connection.query(`
      UPDATE users
      SET role_name = ?, permissions_json = ?, updated_at = NOW()
      WHERE discord_user_id = ?
    `, [next.role, JSON.stringify(next.permissions || []), discordUserId]);
    return {
      ...next,
      updatedAt: nowIso()
    };
  };
  const refreshUsersForGroups = async (connection, groupIds = []) => {
    const normalizedGroupIds = Array.from(new Set((Array.isArray(groupIds) ? groupIds : [])
      .map((groupId) => normalizeString(groupId))
      .filter(Boolean)));
    if (!normalizedGroupIds.length) {
      return [];
    }
    const placeholders = normalizedGroupIds.map(() => "?").join(", ");
    const [rows] = await connection.query(`
      SELECT DISTINCT discord_user_id
      FROM user_permission_groups
      WHERE group_id IN (${placeholders})
    `, normalizedGroupIds);
    const refreshed = [];
    for (const row of rows) {
      const user = await refreshStoredUserAccess(connection, row.discord_user_id);
      if (user) {
        refreshed.push(user);
      }
    }
    return refreshed;
  };
  const toRavenChapter = (row) => ({
    id: row.chapter_id,
    label: row.label_name,
    chapterNumber: row.chapter_number,
    pageCount: row.page_count,
    releaseDate: row.release_date,
    available: row.is_available === 1,
    archivePath: row.archive_path,
    sourceUrl: row.source_url,
    qualityStatus: row.quality_status,
    expectedPageCount: row.expected_page_count,
    missingPageCount: row.missing_page_count,
    missingPages: parseJsonColumn(row.missing_pages_json, []),
    qualityNotes: parseJsonColumn(row.quality_notes_json, []),
    ingestStatus: row.ingest_status,
    ingestRevision: row.ingest_revision,
    ingestedPageCount: row.ingested_page_count,
    ingestedAt: row.ingested_at ? row.ingested_at.toISOString() : null,
    ingestError: row.ingest_error,
    ingestManifestPath: row.ingest_manifest_path,
    ...parseJsonColumn(row.ingest_segments_json, {}),
    updatedAt: row.updated_at.toISOString()
  });
  const toRavenTitle = (row, chapters = []) => normalizeRavenTitle({
    id: row.title_id,
    title: row.title,
    mediaType: row.media_type,
    libraryTypeLabel: row.library_type_label,
    libraryTypeSlug: row.library_type_slug,
    status: row.status_name,
    latestChapter: row.latest_chapter,
    coverAccent: row.cover_accent,
    summary: row.summary,
    releaseLabel: row.release_label,
    chapterCount: row.chapter_count,
    chaptersDownloaded: row.chapters_downloaded,
    author: row.author_name,
    tags: parseJsonColumn(row.tags_json, []),
    aliases: parseJsonColumn(row.aliases_json, []),
    metadataProvider: row.metadata_provider,
    metadataMatchedAt: row.metadata_matched_at ? row.metadata_matched_at.toISOString() : null,
    relations: parseJsonColumn(row.relations_json, []),
    sourceUrl: row.source_url,
    coverUrl: row.cover_url,
    workingRoot: row.working_root,
    downloadRoot: row.download_root,
    qualityStatus: row.quality_status,
    cleanChapterCount: row.clean_chapter_count,
    partialChapterCount: row.partial_chapter_count,
    missingContentCount: row.missing_content_count,
    qualitySummary: row.quality_summary,
    ingestStatus: row.ingest_status,
    ingestedChapterCount: row.ingested_chapter_count,
    ingestError: row.ingest_error,
    updatedAt: row.updated_at ? row.updated_at.toISOString() : null
  }, chapters);
  const queryWith = (connection) => connection || pool;
  const resolveMysqlRavenTitleId = async (titleId, connection = null) => {
    const normalizedTitleId = normalizeString(titleId);
    if (!normalizedTitleId) {
      return "";
    }
    let current = normalizedTitleId;
    const seen = new Set();
    for (let guard = 0; guard < 5; guard += 1) {
      if (seen.has(current)) {
        return current;
      }
      seen.add(current);
      const [existingRows] = await queryWith(connection).query(
        "SELECT title_id FROM raven_titles WHERE title_id = ? LIMIT 1",
        [current]
      );
      if (existingRows[0]) {
        return current;
      }
      const [rows] = await queryWith(connection).query(
        "SELECT canonical_title_id FROM raven_title_aliases WHERE alias_title_id = ? LIMIT 1",
        [current]
      );
      const next = normalizeString(rows[0]?.canonical_title_id);
      if (!next || next === current) {
        return current;
      }
      current = next;
    }
    return current;
  };
  const rememberRavenTitleAlias = async (aliasTitleId, canonicalTitleId, reason = "catalog-dedupe", metadata = {}, connection = null) => {
    const alias = normalizeString(aliasTitleId);
    const canonical = normalizeString(canonicalTitleId);
    if (!alias || !canonical || alias === canonical) {
      return null;
    }
    await queryWith(connection).query(`
      INSERT INTO raven_title_aliases (alias_title_id, canonical_title_id, reason_text, metadata_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, NOW(), NOW())
      ON DUPLICATE KEY UPDATE
        canonical_title_id = VALUES(canonical_title_id),
        reason_text = VALUES(reason_text),
        metadata_json = VALUES(metadata_json),
        updated_at = NOW()
    `, [alias, canonical, reason, JSON.stringify(metadata || {})]);
    return {aliasTitleId: alias, canonicalTitleId: canonical, reason, metadata};
  };
  const findMysqlCanonicalRavenTitleId = async (title, connection = null) => {
    const requestedTitleId = normalizeString(title?.id);
    if (requestedTitleId) {
      const [existingRows] = await queryWith(connection).query(
        "SELECT title_id FROM raven_titles WHERE title_id = ? LIMIT 1",
        [requestedTitleId]
      );
      if (existingRows[0]) {
        return requestedTitleId;
      }
    }
    const catalogKey = ravenCatalogKeyFor(title);
    if (!catalogKey) {
      return requestedTitleId;
    }
    const [rows] = await queryWith(connection).query(`
      SELECT title_id
      FROM raven_titles
      WHERE catalog_key = ?
      ORDER BY
        CASE WHEN title_id = ? THEN 0 ELSE 1 END,
        ingested_chapter_count DESC,
        CASE WHEN COALESCE(cover_url, '') <> '' THEN 0 ELSE 1 END,
        CASE WHEN COALESCE(metadata_provider, '') <> '' THEN 0 ELSE 1 END,
        chapter_count DESC,
        updated_at DESC,
        title_id ASC
      LIMIT 1
    `, [catalogKey, requestedTitleId]);
    const matchedCatalogId = normalizeString(rows[0]?.title_id);
    if (matchedCatalogId) {
      return matchedCatalogId;
    }
    const typeSlug = catalogKey.includes(":") ? catalogKey.slice(0, catalogKey.indexOf(":")) : "";
    const [fallbackRows] = await queryWith(connection).query(`
      SELECT title_id
      FROM raven_titles
      WHERE LOWER(COALESCE(NULLIF(library_type_slug, ''), media_type)) = ?
        AND LOWER(title) = LOWER(?)
      ORDER BY
        CASE WHEN title_id = ? THEN 0 ELSE 1 END,
        ingested_chapter_count DESC,
        CASE WHEN COALESCE(cover_url, '') <> '' THEN 0 ELSE 1 END,
        CASE WHEN COALESCE(metadata_provider, '') <> '' THEN 0 ELSE 1 END,
        chapter_count DESC,
        updated_at DESC,
        title_id ASC
      LIMIT 1
    `, [typeSlug, title.title || "", requestedTitleId]);
    return normalizeString(fallbackRows[0]?.title_id, requestedTitleId);
  };
  const listMysqlRavenDuplicateTitleCandidates = async (filters = {}) => {
    const type = normalizeTypeSlug(filters.type || "", "");
    const whereClauses = [];
    const whereParams = [];
    if (type) {
      whereClauses.push("LOWER(COALESCE(NULLIF(library_type_slug, ''), media_type)) = ?");
      whereParams.push(type);
    }
    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const [rows] = await pool.query(`
      SELECT *
      FROM raven_titles
      ${whereSql}
      ORDER BY title ASC, title_id ASC
    `, whereParams);
    return rows.map((row) => toRavenTitle(row, []));
  };
  const loadMysqlRavenTitlesWithChapters = async (titleIds = []) => {
    const normalizedIds = Array.from(new Set(titleIds.map((id) => normalizeString(id)).filter(Boolean)));
    if (!normalizedIds.length) {
      return [];
    }
    const placeholders = normalizedIds.map(() => "?").join(", ");
    const [titleRows] = await pool.query(`
      SELECT *
      FROM raven_titles
      WHERE title_id IN (${placeholders})
      ORDER BY title ASC, title_id ASC
    `, normalizedIds);
    const [chapterRows] = await pool.query(`
      SELECT *
      FROM raven_chapters
      WHERE title_id IN (${placeholders})
    `, normalizedIds);
    const chaptersByTitle = new Map();
    for (const row of chapterRows) {
      if (!chaptersByTitle.has(row.title_id)) {
        chaptersByTitle.set(row.title_id, []);
      }
      chaptersByTitle.get(row.title_id).push(toRavenChapter(row));
    }
    return titleRows.map((row) => toRavenTitle(row, chaptersByTitle.get(row.title_id) || []));
  };
  const addMysqlRavenDuplicateChapterCounts = async (groups = []) => {
    const ids = Array.from(new Set(groups.flatMap((group) => [
      group.canonicalId,
      ...(Array.isArray(group.duplicateIds) ? group.duplicateIds : [])
    ]).map((id) => normalizeString(id)).filter(Boolean)));
    if (!ids.length) {
      return groups;
    }
    const placeholders = ids.map(() => "?").join(", ");
    const [rows] = await pool.query(`
      SELECT title_id, COUNT(*) AS chapter_count
      FROM raven_chapters
      WHERE title_id IN (${placeholders})
      GROUP BY title_id
    `, ids);
    const countByTitle = new Map(rows.map((row) => [
      normalizeString(row.title_id),
      Number.parseInt(String(row.chapter_count || 0), 10) || 0
    ]));
    return groups.map((group) => ({
      ...group,
      chapterCounts: Array.isArray(group.chapterCounts)
        ? group.chapterCounts.map((entry) => ({
          ...entry,
          chapters: countByTitle.get(normalizeString(entry.id)) ?? entry.chapters
        }))
        : group.chapterCounts
    }));
  };
  const toRequest = (row) => {
    const details = normalizeRequestDetails(parseJsonColumn(row.request_details_json, {}));
    const derived = applyRequestWorkIdentity({
      id: row.id,
      source: row.source,
      title: row.title,
      requestType: row.request_type,
      notes: row.notes,
      requestedBy: row.requested_by,
      status: row.status_name,
      moderatorComment: row.moderator_comment,
      details,
      timeline: parseJsonColumn(row.timeline_json, []),
      revision: Number.parseInt(String(row.revision_number || 1), 10) || 1,
      createdAt: row.created_at.toISOString(),
      updatedAt: row.updated_at.toISOString()
    });
    const workKey = normalizeString(row.request_work_key, derived.workKey);
    const workKeyHash = normalizeString(row.request_work_key_hash, derived.workKeyHash);
    const workKeyKind = normalizeString(
      derived.workKeyKind,
      workKey.startsWith("download:") ? "download" : workKey.startsWith("metadata:") ? "metadata" : ""
    );
    return {
      ...derived,
      details: {
        ...derived.details,
        ...(workKey ? {
          requestWorkKey: workKey,
          requestWorkHash: workKeyHash,
          requestWorkKind: workKeyKind
        } : {})
      },
      workKey,
      workKeyHash,
      workKeyKind
    };
  };
  const toVaultJob = (row) => normalizeVaultJob({
    jobId: row.job_id,
    kind: row.job_kind,
    ownerService: row.owner_service,
    status: row.status_name,
    label: row.label_text,
    requestedBy: row.requested_by,
    payload: parseJsonColumn(row.payload_json, {}),
    result: parseJsonColumn(row.result_json, {}),
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    updatedAt: row.updated_at.toISOString()
  });
  const toVaultJobTask = (row) => normalizeVaultJobTask(row.job_id, {
    taskId: row.task_id,
    taskKey: row.task_key,
    label: row.label_text,
    status: row.status_name,
    message: row.message_text,
    percent: row.percent_value,
    sortOrder: row.sort_order,
    payload: parseJsonColumn(row.payload_json, {}),
    result: parseJsonColumn(row.result_json, {}),
    createdAt: row.created_at.toISOString(),
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    finishedAt: row.finished_at ? row.finished_at.toISOString() : null,
    updatedAt: row.updated_at.toISOString()
  });
  const withTransaction = async (handler) => {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await handler(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  };
  const isDuplicateKeyError = (error) => Number(error?.errno) === 1062 || String(error?.code || "") === "ER_DUP_ENTRY";
  const acquireRequestWorkLock = async (connection, request, requestId) => {
    if (!requestStatusUsesWorkLock(request?.status) || !normalizeString(request?.workKeyHash) || !normalizeString(request?.workKey)) {
      return;
    }

    const workKeyHash = normalizeString(request.workKeyHash);
    const workKey = normalizeString(request.workKey);
    const normalizedRequestId = normalizeScalarString(requestId);
    const [existingRows] = await connection.query(`
      SELECT request_id, request_work_key
      FROM request_work_locks
      WHERE request_work_key_hash = ?
      LIMIT 1
      FOR UPDATE
    `, [workKeyHash]);
    if (existingRows[0]) {
      const existingRequestId = normalizeScalarString(existingRows[0].request_id);
      if (existingRequestId !== normalizedRequestId) {
        throw buildRequestWorkConflict(existingRequestId, request);
      }

      if (normalizeString(existingRows[0].request_work_key) !== workKey) {
        await connection.query(`
          UPDATE request_work_locks
          SET request_work_key = ?, updated_at = NOW()
          WHERE request_work_key_hash = ?
        `, [workKey, workKeyHash]);
      }
      return;
    }

    try {
      await connection.query(`
        INSERT INTO request_work_locks (request_work_key_hash, request_work_key, request_id, created_at, updated_at)
        VALUES (?, ?, ?, NOW(), NOW())
      `, [workKeyHash, workKey, normalizedRequestId]);
    } catch (error) {
      if (!isDuplicateKeyError(error)) {
        throw error;
      }
      const [conflictRows] = await connection.query(`
        SELECT request_id
        FROM request_work_locks
        WHERE request_work_key_hash = ?
        LIMIT 1
      `, [workKeyHash]);
      throw buildRequestWorkConflict(conflictRows[0]?.request_id, request);
    }
  };
  const releaseRequestWorkLock = async (connection, requestId, workKeyHash) => {
    const normalizedRequestId = normalizeScalarString(requestId);
    const normalizedWorkKeyHash = normalizeString(workKeyHash);
    if (!normalizedRequestId || !normalizedWorkKeyHash) {
      return;
    }
    await connection.query(`
      DELETE FROM request_work_locks
      WHERE request_work_key_hash = ? AND request_id = ?
    `, [normalizedWorkKeyHash, normalizedRequestId]);
  };

  const conversions = createConversionJobs({repository: conversionRepository, capacity: config.conversionCapacity ?? 1,
    publishChapter: async (tx, job, chapter) => {
      const canonicalId = await resolveMysqlRavenTitleId(job.spec.input.titleId, tx.raw);
      const [titles] = await tx.raw.query("SELECT title_id FROM raven_titles WHERE title_id = ? FOR UPDATE", [canonicalId]);
      if (!titles.length) throw Object.assign(new Error("The conversion title no longer exists."), {status: 409, code: "CONVERSION_CATALOG_CONFLICT"});
      const normalized = {...validateConversionChapter(job, chapter, normalizeRavenChapter), updatedAt: new Date(tx.now).toISOString()};
      return writeMysqlConversionChapter(tx.raw, canonicalId, normalized);
    },
    repairChapter: async (tx, job, body, repairOptions) => {
      const canonicalId = await resolveMysqlRavenTitleId(job.spec.input.titleId, tx.raw);
      const [titles] = await tx.raw.query("SELECT title_id FROM raven_titles WHERE title_id=? FOR UPDATE", [canonicalId]);
      const [rows] = await tx.raw.query("SELECT * FROM raven_chapters WHERE title_id=? AND chapter_id=? FOR UPDATE", [canonicalId, job.spec.input.chapterId]);
      if (!titles.length || !rows.length) throw Object.assign(new Error("The repair chapter no longer exists."), {status: 409, code: "CONVERSION_CATALOG_CONFLICT"});
      // This is exactly the normalization used by getRavenTitle, including SQL null/default handling.
      const current = normalizeRavenChapter(toRavenChapter(rows[0]));
      const desired = validateConversionChapter(job, body.chapter, normalizeRavenChapter);
      const repaired = repairedConversionChapter(job, desired, current, body.repair.expectedCurrentChapterFingerprint, normalizeRavenChapter, tx.now, repairOptions);
      if (repairOptions.replay) return repaired;
      await writeMysqlConversionRepair(tx.raw, canonicalId, repaired);
      const [saved] = await tx.raw.query("SELECT * FROM raven_chapters WHERE title_id=? AND chapter_id=?", [canonicalId, repaired.id]);
      return normalizeRavenChapter(toRavenChapter(saved[0]));
    }});

  const scopedReset = createScopedContentReset({repository: conversionRepository,
    ...createMysqlScopedResetAdapter({resolveTitleId: resolveMysqlRavenTitleId, catalogKeyFor: ravenCatalogKeyFor, toJob: toVaultJob, toTask: toVaultJobTask, toTitle: toRavenTitle, toChapter: toRavenChapter})});
  return {
    ...conversions,
    ...scopedReset,
    driver: "mysql",
    sessionTtlMs,
    init,
    async health() {
      await pool.health();
      return {ready: true, degraded: false, reason: null};
    },
    async getBootstrapStatus(superuserId) {
      const [rows] = await pool.query("SELECT discord_user_id FROM users WHERE role_name = 'owner' LIMIT 1");
      return {
        ownerClaimed: rows.length > 0,
        superuserIdConfigured: Boolean(superuserId),
        superuserId,
        ownerDiscordUserId: rows[0]?.discord_user_id || null
      };
    },
    async upsertDiscordUser({discordUserId, username, avatarUrl, role, permissions, claimOwner = false, initialGroupId = ""}) {
      await withTransaction(async (connection) => {
        const [existingRows] = await connection.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1 FOR UPDATE", [discordUserId]);
        const existing = existingRows[0];
        const [ownerRows] = await connection.query("SELECT discord_user_id FROM users WHERE role_name = 'owner' LIMIT 1 FOR UPDATE");
        const ownerDiscordUserId = ownerRows[0]?.discord_user_id || null;
        if (claimOwner && ownerDiscordUserId && ownerDiscordUserId !== discordUserId) {
          throw createConflictError("Owner already claimed.", "OWNER_ALREADY_CLAIMED");
        }

        const nextRole = claimOwner ? "owner" : existing?.role_name || role || "member";
        const nextPermissions = Array.isArray(permissions) && permissions.length
          ? permissions
          : deriveLegacyPermissions({
            role: nextRole,
            isOwner: nextRole === "owner"
          });
        await connection.query(`
          INSERT INTO users (discord_user_id, username, avatar_url, role_name, permissions_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, NOW(), NOW())
          ON DUPLICATE KEY UPDATE username = VALUES(username), avatar_url = VALUES(avatar_url), role_name = VALUES(role_name),
          permissions_json = VALUES(permissions_json), updated_at = NOW()
        `, [discordUserId, username, avatarUrl || null, nextRole, JSON.stringify(nextPermissions)]);

        if (nextRole !== "owner") {
          const groups = await listPermissionGroupsFrom(connection);
          const normalizedInitialGroupId = normalizeString(initialGroupId);
          const initialGroup = normalizedInitialGroupId
            ? groups.find((group) => group.id === normalizedInitialGroupId)
            : null;
          const defaultGroupId = initialGroup?.id || getDefaultGroupId(groups);
          const [assignmentRows] = await connection.query(
            "SELECT group_id FROM user_permission_groups WHERE discord_user_id = ? LIMIT 1",
            [discordUserId]
          );
          if (!assignmentRows[0] && defaultGroupId) {
            await connection.query(`
              INSERT INTO user_permission_groups (discord_user_id, group_id, created_at, updated_at)
              VALUES (?, ?, NOW(), NOW())
            `, [discordUserId, defaultGroupId]);
          }
          await refreshStoredUserAccess(connection, discordUserId);
        }
      });
      return this.getUserByDiscordId(discordUserId);
    },
    async updateDiscordUserProfile(discordUserId, {username, avatarUrl} = {}) {
      return withTransaction(async (connection) => {
        const [existingRows] = await connection.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1 FOR UPDATE", [discordUserId]);
        const existing = existingRows[0];
        if (!existing) {
          return null;
        }
        await connection.query(`
          UPDATE users
          SET username = ?, avatar_url = ?, updated_at = NOW()
          WHERE discord_user_id = ?
        `, [
          normalizeString(username, existing.username || discordUserId),
          avatarUrl || null,
          discordUserId
        ]);
        const [rows] = await connection.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1", [discordUserId]);
        return rows[0] ? hydrateUserRow(connection, rows[0]) : null;
      });
    },
    async getUserByDiscordId(discordUserId) {
      const [rows] = await pool.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1", [discordUserId]);
      return rows[0] ? hydrateUserRow(pool, rows[0]) : null;
    },
    async listUsers() {
      const [rows] = await pool.query("SELECT * FROM users ORDER BY username ASC");
      const users = [];
      for (let offset = 0; offset < rows.length; offset += 4) {
        users.push(...await Promise.all(rows.slice(offset, offset + 4).map((row) => hydrateUserRow(pool, row))));
      }
      return users;
    },
    async listPermissionGroups() {
      return listPermissionGroupsFrom(pool);
    },
    async getPermissionGroup(groupId) {
      return getPermissionGroupByIdFrom(pool, normalizeString(groupId));
    },
    async createPermissionGroup(payload) {
      const group = normalizePermissionGroup({
        ...payload,
        id: payload?.id || payload?.name,
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      return withTransaction(async (connection) => {
        const [existingRows] = await connection.query("SELECT group_id FROM permission_groups WHERE group_id = ? LIMIT 1 FOR UPDATE", [group.id]);
        if (existingRows[0]) {
          throw createConflictError("Permission group already exists.", "PERMISSION_GROUP_CONFLICT");
        }
        const currentGroups = await listPermissionGroupsFrom(connection);
        const nextGroups = ensureSingleDefaultGroup([...currentGroups, group]);
        for (const entry of nextGroups) {
          await connection.query(`
            INSERT INTO permission_groups (
              group_id, group_name, description_text, is_default, permissions_json, admin_grants_json, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON DUPLICATE KEY UPDATE
              group_name = VALUES(group_name),
              description_text = VALUES(description_text),
              is_default = VALUES(is_default),
              permissions_json = VALUES(permissions_json),
              admin_grants_json = VALUES(admin_grants_json),
              updated_at = VALUES(updated_at)
          `, [
            entry.id,
            entry.name,
            entry.description || null,
            entry.isDefault ? 1 : 0,
            JSON.stringify(entry.permissions || []),
            JSON.stringify(entry.adminGrants || {}),
            toMysqlDateTime(entry.createdAt, toMysqlDateTime(nowIso())),
            toMysqlDateTime(entry.updatedAt, toMysqlDateTime(nowIso()))
          ]);
        }
        return getPermissionGroupByIdFrom(connection, group.id);
      });
    },
    async updatePermissionGroup(groupId, payload) {
      const normalizedGroupId = normalizeString(groupId);
      return withTransaction(async (connection) => {
        const existing = await getPermissionGroupByIdFrom(connection, normalizedGroupId);
        if (!existing) {
          return null;
        }
        const next = normalizePermissionGroup({
          ...existing,
          ...payload,
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: nowIso()
        }, existing);
        const currentGroups = await listPermissionGroupsFrom(connection);
        const nextGroups = ensureSingleDefaultGroup(currentGroups.map((group) => group.id === existing.id ? next : group));
        for (const entry of nextGroups) {
          await connection.query(`
            UPDATE permission_groups
            SET group_name = ?, description_text = ?, is_default = ?, permissions_json = ?, admin_grants_json = ?, updated_at = ?
            WHERE group_id = ?
          `, [
            entry.name,
            entry.description || null,
            entry.isDefault ? 1 : 0,
            JSON.stringify(entry.permissions || []),
            JSON.stringify(entry.adminGrants || {}),
            toMysqlDateTime(entry.updatedAt, toMysqlDateTime(nowIso())),
            entry.id
          ]);
        }
        await refreshUsersForGroups(connection, [existing.id]);
        return getPermissionGroupByIdFrom(connection, existing.id);
      });
    },
    async deletePermissionGroup(groupId) {
      const normalizedGroupId = normalizeString(groupId);
      return withTransaction(async (connection) => {
        const existing = await getPermissionGroupByIdFrom(connection, normalizedGroupId);
        if (!existing) {
          return null;
        }
        if (existing.isDefault) {
          throw createConflictError("Choose a new default group before deleting the current default.", "DEFAULT_GROUP_REQUIRED");
        }
        const [affectedRows] = await connection.query(
          "SELECT DISTINCT discord_user_id FROM user_permission_groups WHERE group_id = ?",
          [existing.id]
        );
        await connection.query("DELETE FROM user_permission_groups WHERE group_id = ?", [existing.id]);
        await connection.query("DELETE FROM permission_groups WHERE group_id = ?", [existing.id]);
        for (const row of affectedRows) {
          await refreshStoredUserAccess(connection, row.discord_user_id);
        }
        return existing;
      });
    },
    async assignUserGroups(discordUserId, groupIds = []) {
      const normalizedDiscordUserId = normalizeString(discordUserId);
      return withTransaction(async (connection) => {
        const [userRows] = await connection.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1 FOR UPDATE", [normalizedDiscordUserId]);
        if (!userRows[0]) {
          return null;
        }
        if (userRows[0].role_name === "owner") {
          throw createConflictError("The protected owner cannot be reassigned.", "PROTECTED_OWNER");
        }
        const requestedGroupIds = Array.from(new Set((Array.isArray(groupIds) ? groupIds : [])
          .map((entry) => normalizeString(entry))
          .filter(Boolean)));
        if (requestedGroupIds.length) {
          const placeholders = requestedGroupIds.map(() => "?").join(", ");
          const [groupRows] = await connection.query(
            `SELECT group_id FROM permission_groups WHERE group_id IN (${placeholders})`,
            requestedGroupIds
          );
          const allowedIds = new Set(groupRows.map((row) => row.group_id));
          const unknownGroupIds = requestedGroupIds.filter((entry) => !allowedIds.has(entry));
          if (unknownGroupIds.length) {
            throw createConflictError(`Unknown permission group: ${unknownGroupIds[0]}.`, "UNKNOWN_PERMISSION_GROUP");
          }
          await connection.query("DELETE FROM user_permission_groups WHERE discord_user_id = ?", [normalizedDiscordUserId]);
          for (const groupId of requestedGroupIds) {
            await connection.query(`
              INSERT INTO user_permission_groups (discord_user_id, group_id, created_at, updated_at)
              VALUES (?, ?, NOW(), NOW())
            `, [normalizedDiscordUserId, groupId]);
          }
        } else {
          await connection.query("DELETE FROM user_permission_groups WHERE discord_user_id = ?", [normalizedDiscordUserId]);
        }
        return refreshStoredUserAccess(connection, normalizedDiscordUserId);
      });
    },
    async deleteUser(discordUserId) {
      const normalizedDiscordUserId = normalizeString(discordUserId);
      return withTransaction(async (connection) => {
        const [userRows] = await connection.query("SELECT * FROM users WHERE discord_user_id = ? LIMIT 1 FOR UPDATE", [normalizedDiscordUserId]);
        if (!userRows[0]) {
          return null;
        }
        if (userRows[0].role_name === "owner") {
          throw createConflictError("The protected owner cannot be deleted.", "PROTECTED_OWNER");
        }
        const hydrated = await hydrateUserRow(connection, userRows[0]);
        await connection.query("DELETE FROM sessions WHERE discord_user_id = ?", [normalizedDiscordUserId]);
        await connection.query("DELETE FROM user_permission_groups WHERE discord_user_id = ?", [normalizedDiscordUserId]);
        await connection.query("DELETE FROM users WHERE discord_user_id = ?", [normalizedDiscordUserId]);
        return hydrated;
      });
    },
    async getAccessOverview() {
      const [users, groups] = await Promise.all([
        this.listUsers(),
        this.listPermissionGroups()
      ]);
      return {
        users,
        groups,
        defaultGroupId: getDefaultGroupId(groups)
      };
    },
    async createApiKey(payload = {}) {
      const entry = normalizeApiKeyRecord({
        ...payload,
        id: payload.id || `ak_${randomUUID()}`,
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      validateApiKeyCreate(entry);
      try {
        await pool.query(`
          INSERT INTO api_keys (
            api_key_id, key_name, key_kind, enabled, key_hash, key_prefix, owner_discord_user_id,
            created_by_json, group_ids_json, last_used_at, revoked_at, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, [
          entry.id,
          entry.name,
          entry.kind,
          entry.enabled ? 1 : 0,
          entry.keyHash,
          entry.keyPrefix,
          entry.ownerDiscordUserId || null,
          JSON.stringify(entry.createdBy || {}),
          JSON.stringify(entry.groupIds || []),
          entry.lastUsedAt ? toMysqlDateTime(entry.lastUsedAt) : null,
          entry.revokedAt ? toMysqlDateTime(entry.revokedAt) : null,
          toMysqlDateTime(entry.createdAt, toMysqlDateTime(nowIso())),
          toMysqlDateTime(entry.updatedAt, toMysqlDateTime(nowIso()))
        ]);
      } catch (error) {
        if (String(error?.message || "").includes("Duplicate entry")) {
          throw createConflictError("API key already exists.", "API_KEY_CONFLICT");
        }
        throw error;
      }
      return this.getApiKey(entry.id);
    },
    async listApiKeys(filters = {}) {
      const where = [];
      const params = [];
      const kind = normalizeString(filters.kind).toLowerCase();
      const ownerDiscordUserId = normalizeString(filters.ownerDiscordUserId);
      if (kind) {
        where.push("key_kind = ?");
        params.push(kind);
      }
      if (ownerDiscordUserId) {
        where.push("owner_discord_user_id = ?");
        params.push(ownerDiscordUserId);
      }
      if (filters.includeRevoked === false) {
        where.push("revoked_at IS NULL");
      }
      const [rows] = await pool.query(
        `SELECT * FROM api_keys ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC`,
        params
      );
      return rows.map(toApiKey);
    },
    async getApiKey(apiKeyId) {
      const [rows] = await pool.query("SELECT * FROM api_keys WHERE api_key_id = ? LIMIT 1", [normalizeString(apiKeyId)]);
      return rows[0] ? toApiKey(rows[0]) : null;
    },
    async updateApiKey(apiKeyId, payload = {}) {
      const existing = await this.getApiKey(apiKeyId);
      if (!existing) {
        return null;
      }
      const next = normalizeApiKeyRecord({
        ...existing,
        name: payload.name ?? existing.name,
        enabled: payload.enabled ?? existing.enabled,
        groupIds: Array.isArray(payload.groupIds) ? payload.groupIds : existing.groupIds,
        updatedAt: nowIso()
      }, existing);
      await pool.query(`
        UPDATE api_keys
        SET key_name = ?, enabled = ?, group_ids_json = ?, updated_at = ?
        WHERE api_key_id = ?
      `, [
        next.name,
        next.enabled ? 1 : 0,
        JSON.stringify(next.groupIds || []),
        toMysqlDateTime(next.updatedAt, toMysqlDateTime(nowIso())),
        existing.id
      ]);
      return this.getApiKey(existing.id);
    },
    async revokeApiKey(apiKeyId) {
      const existing = await this.getApiKey(apiKeyId);
      if (!existing) {
        return null;
      }
      const revokedAt = existing.revokedAt || nowIso();
      await pool.query(`
        UPDATE api_keys
        SET enabled = 0, revoked_at = ?, updated_at = ?
        WHERE api_key_id = ?
      `, [
        toMysqlDateTime(revokedAt, toMysqlDateTime(nowIso())),
        toMysqlDateTime(nowIso()),
        existing.id
      ]);
      return this.getApiKey(existing.id);
    },
    async resolveApiKey(keyHash) {
      const normalizedHash = normalizeString(keyHash);
      if (!normalizedHash) {
        return null;
      }
      const [rows] = await pool.query(
        "SELECT * FROM api_keys WHERE key_hash = ? AND enabled = 1 AND revoked_at IS NULL LIMIT 1",
        [normalizedHash]
      );
      if (!rows[0]) {
        return null;
      }
      await pool.query("UPDATE api_keys SET last_used_at = NOW(), updated_at = NOW() WHERE api_key_id = ?", [rows[0].api_key_id]);
      const [updatedRows] = await pool.query("SELECT * FROM api_keys WHERE api_key_id = ? LIMIT 1", [rows[0].api_key_id]);
      return updatedRows[0] ? toApiKey(updatedRows[0]) : null;
    },
    async createSession({discordUserId}) {
      const token = randomToken("sess");
      await pool.query("INSERT INTO sessions (token, discord_user_id, created_at) VALUES (?, ?, NOW())", [token, discordUserId]);
      return {token, discordUserId};
    },
    async clearSession(token) {
      const session = await this.getSession(token);
      if (!session) {
        return null;
      }
      await pool.query("DELETE FROM sessions WHERE token = ?", [token]);
      return session;
    },
    async clearSessionsForUser(discordUserId) {
      await pool.query("DELETE FROM sessions WHERE discord_user_id = ?", [discordUserId]);
      return {ok: true};
    },
    async pruneExpiredSessions() {
      const [result] = await pool.query(
        "DELETE FROM sessions WHERE created_at < DATE_SUB(NOW(), INTERVAL ? SECOND)",
        [Math.ceil(sessionTtlMs / 1000)]
      );
      return {removed: Number(result?.affectedRows || 0)};
    },
    async getSession(token) {
      const [rows] = await pool.query("SELECT * FROM sessions WHERE token = ? LIMIT 1", [token]);
      if (!rows[0]) {
        return null;
      }
      const session = {
        token: rows[0].token,
        discordUserId: rows[0].discord_user_id,
        createdAt: toIsoTimestamp(rows[0].created_at)
      };
      return isSessionExpired(session, sessionTtlMs) ? null : session;
    },
    async getUserForSession(token) {
      const session = await this.getSession(token);
      if (!session) {
        return null;
      }
      return this.getUserByDiscordId(session.discordUserId);
    },
    async commitPortalState(key, expectedRevision, value) {
      return commitMysqlPortalState(pool, key, expectedRevision, value);
    },
    async setSetting(key, value) {
      await pool.query(`
        INSERT INTO settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, NOW())
        ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = NOW()
      `, [key, JSON.stringify(value)]);
      return this.getSetting(key);
    },
    async getSetting(key) {
      const [rows] = await pool.query("SELECT * FROM settings WHERE setting_key = ? LIMIT 1", [key]);
      return rows[0]
        ? {key: rows[0].setting_key, value: parseJsonColumn(rows[0].setting_value), updatedAt: rows[0].updated_at.toISOString()}
        : null;
    },
    async getDatabaseOverview() {
      return buildMysqlDatabaseOverview(pool, config.mysql.database);
    },
    async getDatabaseTable(tableName, options = {}) {
      return readMysqlDatabaseTable(pool, config.mysql.database, tableName, options);
    },
    async updateDatabaseSetting(key, value) {
      const normalized = normalizeDatabaseSettingUpdate(key, value);
      return this.setSetting(normalized.key, normalized.value);
    },
    async setSecret(key, value) {
      await pool.query(`
        INSERT INTO secrets (secret_key, secret_value, updated_at)
        VALUES (?, ?, NOW())
        ON DUPLICATE KEY UPDATE secret_value = VALUES(secret_value), updated_at = NOW()
      `, [key, JSON.stringify(value)]);
      return this.getSecret(key);
    },
    async getSecret(key) {
      const [rows] = await pool.query("SELECT * FROM secrets WHERE secret_key = ? LIMIT 1", [key]);
      return rows[0]
        ? {key: rows[0].secret_key, value: parseJsonColumn(rows[0].secret_value), updatedAt: rows[0].updated_at.toISOString()}
        : null;
    },
    async appendEvent(payload) {
      const normalized = normalizeVaultEvent(payload, nowIso);
      const [result] = await pool.query(`
        INSERT INTO vault_events (
          event_id, domain_name, event_type, severity_name, actor_type, actor_id, actor_label, target_type, target_id, message_text,
          metadata_json, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, [
        normalized.eventId,
        normalized.domain,
        normalized.eventType,
        normalized.severity,
        normalized.actorType,
        normalized.actorId || null,
        normalized.actorLabel || null,
        normalized.targetType || null,
        normalized.targetId || null,
        normalized.message,
        JSON.stringify(normalized.metadata || {}),
        toMysqlDateTime(normalized.createdAt, toMysqlDateTime(nowIso()))
      ]);
      const [rows] = await pool.query("SELECT * FROM vault_events WHERE event_seq = ? LIMIT 1", [result.insertId]);
      return rows[0] ? toVaultEvent(rows[0]) : null;
    },
    async listEvents(filters = {}) {
      const normalized = normalizeEventFilters(filters);
      const where = [];
      const params = [];
      if (normalized.domains.length) {
        where.push(`domain_name IN (${normalized.domains.map(() => "?").join(", ")})`);
        params.push(...normalized.domains);
      }
      if (normalized.eventTypes.length) {
        where.push(`event_type IN (${normalized.eventTypes.map(() => "?").join(", ")})`);
        params.push(...normalized.eventTypes);
      }
      if (normalized.severities.length) {
        where.push(`severity_name IN (${normalized.severities.map(() => "?").join(", ")})`);
        params.push(...normalized.severities);
      }
      if (normalized.actorType) {
        where.push("actor_type = ?");
        params.push(normalized.actorType);
      }
      if (normalized.actorId) {
        where.push("actor_id = ?");
        params.push(normalized.actorId);
      }
      if (normalized.targetType) {
        where.push("target_type = ?");
        params.push(normalized.targetType);
      }
      if (normalized.targetId) {
        where.push("target_id = ?");
        params.push(normalized.targetId);
      }
      if (normalized.afterSequence) {
        where.push("event_seq > ?");
        params.push(normalized.afterSequence);
      }
      const since = toMysqlDateTime(normalized.since);
      if (since) {
        where.push("created_at >= ?");
        params.push(since);
      }
      const until = toMysqlDateTime(normalized.until);
      if (until) {
        where.push("created_at <= ?");
        params.push(until);
      }
      if (normalized.query) {
        const query = `%${normalized.query}%`;
        where.push(`(
          message_text LIKE ?
          OR domain_name LIKE ?
          OR event_type LIKE ?
          OR actor_label LIKE ?
          OR actor_id LIKE ?
          OR target_type LIKE ?
          OR target_id LIKE ?
        )`);
        params.push(query, query, query, query, query, query, query);
      }
      const [rows] = await pool.query(`
        SELECT * FROM vault_events
        ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY event_seq ${normalized.newestFirst ? "DESC" : "ASC"}
        LIMIT ?
      `, [...params, normalized.limit]);
      return rows.map(toVaultEvent);
    },
    async pruneEvents(retentionDays = DEFAULT_EVENT_RETENTION_DAYS) {
      const cutoff = new Date(Date.now() - (Number(retentionDays) * 24 * 60 * 60 * 1000));
      const [result] = await pool.query("DELETE FROM vault_events WHERE created_at < ?", [toMysqlDateTime(cutoff)]);
      return {removed: Number(result.affectedRows || 0)};
    },
    async listRequests() {
      const [rows] = await pool.query("SELECT * FROM requests ORDER BY created_at DESC");
      return rows.map(toRequest);
    },
    async getRequest(id) {
      const [rows] = await pool.query("SELECT * FROM requests WHERE id = ? LIMIT 1", [id]);
      return rows[0] ? toRequest(rows[0]) : null;
    },
    async createRequest(payload) {
      return withTransaction(async (connection) => {
        const request = buildRequestFromPayload(payload);
        const [result] = await connection.query(`
          INSERT INTO requests (
            source, title, request_type, notes, requested_by, status_name, moderator_comment, request_details_json, request_work_key,
            request_work_key_hash, timeline_json, revision_number, created_at, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NOW(), NOW())
        `, [
          request.source,
          request.title,
          request.requestType,
          request.notes || "",
          request.requestedBy,
          request.status,
          request.moderatorComment || "",
          JSON.stringify(request.details || {}),
          request.workKey || null,
          request.workKeyHash || null,
          JSON.stringify(request.timeline || [])
        ]);
        await acquireRequestWorkLock(connection, request, result.insertId);
        const [rows] = await connection.query("SELECT * FROM requests WHERE id = ? LIMIT 1", [result.insertId]);
        return rows[0] ? toRequest(rows[0]) : null;
      });
    },
    async updateRequest(id, update) {
      const expectedRevision = update.expectedRevision ?? update.revision;
      return withTransaction(async (connection) => {
        const [rows] = await connection.query("SELECT * FROM requests WHERE id = ? LIMIT 1 FOR UPDATE", [id]);
        if (!rows[0]) {
          return null;
        }

        const current = toRequest(rows[0]);
        if (expectedRevision != null && Number(expectedRevision) !== Number(current.revision || 1)) {
          throw createConflictError("Request revision conflict.", "REQUEST_REVISION_CONFLICT");
        }

        const next = applyRequestUpdate(current, update);
        if (requestStatusUsesWorkLock(current.status) && current.workKeyHash && current.workKeyHash !== next.workKeyHash) {
          await releaseRequestWorkLock(connection, id, current.workKeyHash);
        }
        if (requestStatusUsesWorkLock(current.status) && current.workKeyHash && !requestStatusUsesWorkLock(next.status)) {
          await releaseRequestWorkLock(connection, id, current.workKeyHash);
        }
        await acquireRequestWorkLock(connection, next, id);
        await connection.query(`
          UPDATE requests
          SET title = ?, request_type = ?, notes = ?, status_name = ?, moderator_comment = ?, request_details_json = ?, request_work_key = ?, request_work_key_hash = ?, timeline_json = ?, revision_number = ?, updated_at = NOW()
          WHERE id = ?
        `, [
          next.title,
          next.requestType,
          next.notes || "",
          next.status,
          next.moderatorComment || "",
          JSON.stringify(next.details || {}),
          next.workKey || null,
          next.workKeyHash || null,
          JSON.stringify(next.timeline || []),
          next.revision,
          id
        ]);
        const [updatedRows] = await connection.query("SELECT * FROM requests WHERE id = ? LIMIT 1", [id]);
        return updatedRows[0] ? toRequest(updatedRows[0]) : null;
      });
    },
    async reviewRequest(id, review) {
      return this.updateRequest(id, {
        status: review.status,
        moderatorComment: review.comment || "",
        comment: review.comment,
        actor: review.actor,
        expectedRevision: review.expectedRevision ?? review.revision
      });
    },
    async upsertProgress(entry) {
      await pool.query(`
        INSERT INTO media_progress (media_id, discord_user_id, chapter_label, position_ratio, bookmark_json, updated_at)
        VALUES (?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE chapter_label = VALUES(chapter_label), position_ratio = VALUES(position_ratio),
        bookmark_json = VALUES(bookmark_json), updated_at = NOW()
      `, [entry.mediaId, entry.discordUserId, entry.chapterLabel, entry.positionRatio, entry.bookmark ? JSON.stringify(entry.bookmark) : null]);
      return entry;
    },
    async getProgressByUser(discordUserId) {
      const [rows] = await pool.query("SELECT * FROM media_progress WHERE discord_user_id = ? ORDER BY updated_at DESC", [discordUserId]);
      return rows.map((row) => ({
        mediaId: row.media_id,
        discordUserId: row.discord_user_id,
        chapterLabel: row.chapter_label,
        positionRatio: row.position_ratio,
        bookmark: parseJsonColumn(row.bookmark_json),
        updatedAt: row.updated_at.toISOString()
      }));
    },
    async deleteProgress(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const [existingRows] = await pool.query(
        "SELECT * FROM media_progress WHERE discord_user_id = ? AND media_id = ?",
        [normalizedUserId, normalizedMediaId]
      );
      await pool.query("DELETE FROM media_progress WHERE discord_user_id = ? AND media_id = ?", [normalizedUserId, normalizedMediaId]);
      const row = existingRows[0] || null;
      return {
        removed: Boolean(row),
        progress: row
          ? {
            mediaId: row.media_id,
            discordUserId: row.discord_user_id,
            chapterLabel: row.chapter_label,
            positionRatio: Number(row.position_ratio),
            bookmark: parseJsonColumn(row.bookmark_json, null),
            updatedAt: row.updated_at.toISOString()
          }
          : null
      };
    },
    async getReadStateByUser(discordUserId, mediaId = "") {
      const normalizedMediaId = normalizeString(mediaId);
      const titleWhereSql = normalizedMediaId ? "WHERE discord_user_id = ? AND media_id = ?" : "WHERE discord_user_id = ?";
      const titleParams = normalizedMediaId ? [discordUserId, normalizedMediaId] : [discordUserId];
      const chapterWhereSql = normalizedMediaId ? "WHERE discord_user_id = ? AND media_id = ?" : "WHERE discord_user_id = ?";
      const chapterParams = normalizedMediaId ? [discordUserId, normalizedMediaId] : [discordUserId];
      const [titleRows, chapterRows] = await Promise.all([
        pool.query(`SELECT * FROM media_title_state ${titleWhereSql} ORDER BY updated_at DESC`, titleParams),
        pool.query(`SELECT * FROM media_chapter_reads ${chapterWhereSql} ORDER BY updated_at DESC`, chapterParams)
      ]);
      return {
        titleStates: titleRows[0].map((row) => ({
          mediaId: row.media_id,
          discordUserId: row.discord_user_id,
          startedAt: row.started_at ? row.started_at.toISOString() : null,
          completedAt: row.completed_at ? row.completed_at.toISOString() : null,
          updatedAt: row.updated_at.toISOString()
        })),
        chapterReads: chapterRows[0].map((row) => ({
          mediaId: row.media_id,
          chapterId: row.chapter_id,
          discordUserId: row.discord_user_id,
          readAt: row.read_at.toISOString(),
          updatedAt: row.updated_at.toISOString()
        }))
      };
    },
    async markTitleRead(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const chapterIds = Array.from(new Set((Array.isArray(payload.chapterIds) ? payload.chapterIds : [])
        .map((chapterId) => normalizeString(chapterId))
        .filter(Boolean)));
      const startedAt = payload.startedAt || nowIso();
      const completedAt = payload.completedAt || nowIso();
      return withTransaction(async (connection) => {
        await connection.query("DELETE FROM media_chapter_reads WHERE discord_user_id = ? AND media_id = ?", [normalizedUserId, normalizedMediaId]);
        for (const chapterId of chapterIds) {
          await connection.query(`
            INSERT INTO media_chapter_reads (media_id, chapter_id, discord_user_id, read_at, updated_at)
            VALUES (?, ?, ?, ?, NOW())
          `, [normalizedMediaId, chapterId, normalizedUserId, toMysqlDateTime(completedAt, toMysqlDateTime(nowIso()))]);
        }
        await connection.query(`
          INSERT INTO media_title_state (media_id, discord_user_id, started_at, completed_at, updated_at)
          VALUES (?, ?, ?, ?, NOW())
          ON DUPLICATE KEY UPDATE started_at = VALUES(started_at), completed_at = VALUES(completed_at), updated_at = NOW()
        `, [
          normalizedMediaId,
          normalizedUserId,
          toMysqlDateTime(startedAt, toMysqlDateTime(nowIso())),
          toMysqlDateTime(completedAt, toMysqlDateTime(nowIso()))
        ]);
        return this.getReadStateByUser(normalizedUserId, normalizedMediaId);
      });
    },
    async markTitleUnread(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      return withTransaction(async (connection) => {
        await connection.query("DELETE FROM media_chapter_reads WHERE discord_user_id = ? AND media_id = ?", [normalizedUserId, normalizedMediaId]);
        await connection.query("DELETE FROM media_title_state WHERE discord_user_id = ? AND media_id = ?", [normalizedUserId, normalizedMediaId]);
        await connection.query("DELETE FROM media_progress WHERE discord_user_id = ? AND media_id = ?", [normalizedUserId, normalizedMediaId]);
        return this.getReadStateByUser(normalizedUserId, normalizedMediaId);
      });
    },
    async markChapterRead(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const normalizedChapterId = normalizeString(payload.chapterId);
      const readAt = payload.readAt || nowIso();
      const startedAt = payload.startedAt || nowIso();
      return withTransaction(async (connection) => {
        await connection.query(`
          INSERT INTO media_chapter_reads (media_id, chapter_id, discord_user_id, read_at, updated_at)
          VALUES (?, ?, ?, ?, NOW())
          ON DUPLICATE KEY UPDATE read_at = VALUES(read_at), updated_at = NOW()
        `, [
          normalizedMediaId,
          normalizedChapterId,
          normalizedUserId,
          toMysqlDateTime(readAt, toMysqlDateTime(nowIso()))
        ]);
        await connection.query(`
          INSERT INTO media_title_state (media_id, discord_user_id, started_at, completed_at, updated_at)
          VALUES (?, ?, ?, ?, NOW())
          ON DUPLICATE KEY UPDATE started_at = VALUES(started_at), completed_at = VALUES(completed_at), updated_at = NOW()
        `, [
          normalizedMediaId,
          normalizedUserId,
          toMysqlDateTime(startedAt, toMysqlDateTime(nowIso())),
          toMysqlDateTime(payload.completedAt)
        ]);
        return this.getReadStateByUser(normalizedUserId, normalizedMediaId);
      });
    },
    async markChapterUnread(payload = {}) {
      const normalizedUserId = normalizeString(payload.discordUserId);
      const normalizedMediaId = normalizeString(payload.mediaId);
      const normalizedChapterId = normalizeString(payload.chapterId);
      const startedAt = payload.startedAt || nowIso();
      return withTransaction(async (connection) => {
        await connection.query(`
          DELETE FROM media_chapter_reads
          WHERE media_id = ? AND chapter_id = ? AND discord_user_id = ?
        `, [
          normalizedMediaId,
          normalizedChapterId,
          normalizedUserId
        ]);
        await connection.query(`
          INSERT INTO media_title_state (media_id, discord_user_id, started_at, completed_at, updated_at)
          VALUES (?, ?, ?, NULL, NOW())
          ON DUPLICATE KEY UPDATE started_at = VALUES(started_at), completed_at = NULL, updated_at = NOW()
        `, [
          normalizedMediaId,
          normalizedUserId,
          toMysqlDateTime(startedAt, toMysqlDateTime(nowIso()))
        ]);
        return this.getReadStateByUser(normalizedUserId, normalizedMediaId);
      });
    },
    async previewContentReset() {
      const [[requestRows], [requestWorkLockRows], [progressRows], [titleReadStateRows], [chapterReadStateRows], [followingRows], [bookmarkRows], [ravenTitleRows], [ravenChapterRows], [ravenMetadataMatchRows], [ravenDownloadTaskRows], [ravenJobRows], [ravenJobTaskRows]] = await Promise.all([
        pool.query("SELECT COUNT(*) AS count FROM requests"),
        pool.query("SELECT COUNT(*) AS count FROM request_work_locks"),
        pool.query("SELECT COUNT(*) AS count FROM media_progress"),
        pool.query("SELECT COUNT(*) AS count FROM media_title_state"),
        pool.query("SELECT COUNT(*) AS count FROM media_chapter_reads"),
        pool.query("SELECT COUNT(*) AS count FROM settings WHERE setting_key LIKE 'moon.following.%'"),
        pool.query("SELECT COUNT(*) AS count FROM settings WHERE setting_key LIKE 'moon.reader.bookmarks.%'"),
        pool.query("SELECT COUNT(*) AS count FROM raven_titles"),
        pool.query("SELECT COUNT(*) AS count FROM raven_chapters"),
        pool.query("SELECT COUNT(*) AS count FROM raven_metadata_matches"),
        pool.query("SELECT COUNT(*) AS count FROM raven_download_tasks"),
        pool.query(`SELECT COUNT(*) AS count FROM vault_jobs WHERE ${CONTENT_RESET_JOB_SQL}`),
        pool.query(`
          SELECT COUNT(*) AS count
          FROM vault_job_tasks tasks
          INNER JOIN vault_jobs jobs ON jobs.job_id = tasks.job_id
          WHERE jobs.job_id IN (SELECT job_id FROM vault_jobs WHERE ${CONTENT_RESET_JOB_SQL})
        `)
      ]);
      return {
        driver: "mysql",
        counts: {
          ...await previewFullResetExtras(pool),
          requests: Number(requestRows[0]?.count || 0),
          requestWorkLocks: Number(requestWorkLockRows[0]?.count || 0),
          progress: Number(progressRows[0]?.count || 0),
          titleReadStates: Number(titleReadStateRows[0]?.count || 0),
          chapterReadStates: Number(chapterReadStateRows[0]?.count || 0),
          followingSettings: Number(followingRows[0]?.count || 0),
          bookmarkSettings: Number(bookmarkRows[0]?.count || 0),
          ravenTitles: Number(ravenTitleRows[0]?.count || 0),
          ravenChapters: Number(ravenChapterRows[0]?.count || 0),
          ravenMetadataMatches: Number(ravenMetadataMatchRows[0]?.count || 0),
          ravenDownloadTasks: Number(ravenDownloadTaskRows[0]?.count || 0),
          ravenJobs: Number(ravenJobRows[0]?.count || 0),
          ravenJobTasks: Number(ravenJobTaskRows[0]?.count || 0)
        }
      };
    },
    async executeContentReset() {
      const preview = await this.previewContentReset();
      await conversionRepository.transaction(async (tx) => {
        const connection = tx.raw;
        await clearFullResetExtras(connection);
        await connection.query("DELETE FROM requests");
        await connection.query("DELETE FROM request_work_locks");
        await connection.query("DELETE FROM media_progress");
        await connection.query("DELETE FROM media_title_state");
        await connection.query("DELETE FROM media_chapter_reads");
        for (const prefix of CONTENT_RESET_SETTING_PREFIXES) {
          await connection.query("DELETE FROM settings WHERE setting_key LIKE ?", [`${prefix}%`]);
        }
        await connection.query("DELETE FROM raven_chapters");
        await connection.query("DELETE FROM raven_metadata_matches");
        await connection.query("DELETE FROM raven_download_tasks");
        await connection.query("DELETE FROM raven_titles");
        await connection.query(`
          DELETE tasks
          FROM vault_job_tasks tasks
          INNER JOIN vault_jobs jobs ON jobs.job_id = tasks.job_id
          WHERE jobs.job_id IN (SELECT job_id FROM vault_jobs WHERE ${CONTENT_RESET_JOB_SQL})
        `);
        await connection.query(`DELETE FROM vault_jobs WHERE ${CONTENT_RESET_JOB_SQL}`);
      });
      return {
        driver: "mysql",
        counts: preview.counts
      };
    },
    async listRavenTitles() {
      const [titleRows] = await pool.query("SELECT * FROM raven_titles ORDER BY title ASC");
      if (!titleRows.length) {
        return [];
      }
      const [chapterRows] = await pool.query("SELECT * FROM raven_chapters");
      const chaptersByTitle = new Map();
      for (const row of chapterRows) {
        if (!chaptersByTitle.has(row.title_id)) {
          chaptersByTitle.set(row.title_id, []);
        }
        chaptersByTitle.get(row.title_id).push(toRavenChapter(row));
      }
      return titleRows.map((row) => toRavenTitle(row, chaptersByTitle.get(row.title_id) || []));
    },
    async listRavenTitleCards(query = {}) {
      const q = normalizeScalarString(query.q || query.query).toLowerCase();
      const type = normalizeTypeSlug(query.type || "", "");
      const exactIds = normalizeCardIds(query.ids);
      const resolvedExactIds = exactIds.length
        ? Array.from(new Set((await Promise.all(exactIds.map((id) => resolveMysqlRavenTitleId(id)))).filter(Boolean)))
        : [];
      const whereClauses = [];
      const whereParams = [];
      const cardColumns = `
        raven_titles.title_id, title, media_type, library_type_label, library_type_slug, status_name, latest_chapter,
        cover_accent, summary, release_label, chapter_count, chapters_downloaded, author_name,
        tags_json, aliases_json, metadata_provider, metadata_matched_at, source_url, cover_url,
        quality_status, clean_chapter_count, partial_chapter_count, missing_content_count, quality_summary,
        ingest_status, ingested_chapter_count, ingest_error, updated_at
      `;
      const toTitleCardRow = (row) => {
        const currentChapterRows = Number.parseInt(String(row.current_chapter_rows || 0), 10) || 0;
        const currentReadyChapters = Number.parseInt(String(row.current_ready_chapter_count || 0), 10) || 0;
        const currentFailedChapters = Number.parseInt(String(row.current_failed_chapter_count || 0), 10) || 0;
        const currentRunningChapters = Number.parseInt(String(row.current_running_chapter_count || 0), 10) || 0;
        const derivedIngestStatus = currentChapterRows > 0
          ? currentFailedChapters > 0
            ? "failed"
            : currentRunningChapters > 0
              ? "running"
              : currentReadyChapters >= currentChapterRows
                ? "ready"
                : "pending"
          : row.ingest_status;
        return toRavenTitleCard({
        id: row.title_id,
        title: row.title,
        mediaType: row.media_type,
        libraryTypeLabel: row.library_type_label,
        libraryTypeSlug: row.library_type_slug,
        status: row.status_name,
        latestChapter: row.latest_chapter,
        coverAccent: row.cover_accent,
        summary: row.summary,
        releaseLabel: row.release_label,
        chapterCount: row.chapter_count,
        chaptersDownloaded: row.chapters_downloaded,
        author: row.author_name,
        tags: parseJsonColumn(row.tags_json, []),
        aliases: parseJsonColumn(row.aliases_json, []),
        metadataProvider: row.metadata_provider,
        metadataMatchedAt: row.metadata_matched_at ? row.metadata_matched_at.toISOString() : null,
        sourceUrl: row.source_url,
        coverUrl: row.cover_url,
        qualityStatus: row.quality_status,
        cleanChapterCount: row.clean_chapter_count,
        partialChapterCount: row.partial_chapter_count,
        missingContentCount: row.missing_content_count,
        qualitySummary: row.quality_summary,
        ingestStatus: derivedIngestStatus,
        ingestedChapterCount: currentChapterRows > 0 ? currentReadyChapters : row.ingested_chapter_count,
        ingestError: currentChapterRows > 0 ? row.current_ingest_error || row.ingest_error : row.ingest_error,
        updatedAt: row.updated_at ? row.updated_at.toISOString() : null
        });
      };

      if (type) {
        whereClauses.push("LOWER(COALESCE(NULLIF(library_type_slug, ''), media_type)) = ?");
        whereParams.push(type);
      }
      if (resolvedExactIds.length) {
        whereClauses.push(`title_id IN (${resolvedExactIds.map(() => "?").join(", ")})`);
        whereParams.push(...resolvedExactIds);
      }
      if (q) {
        const pattern = `%${q}%`;
        whereClauses.push(`(
          LOWER(title) LIKE ?
          OR LOWER(COALESCE(library_type_label, '')) LIKE ?
          OR LOWER(COALESCE(library_type_slug, '')) LIKE ?
          OR LOWER(media_type) LIKE ?
          OR LOWER(status_name) LIKE ?
          OR LOWER(COALESCE(author_name, '')) LIKE ?
          OR LOWER(CAST(tags_json AS CHAR)) LIKE ?
          OR LOWER(CAST(aliases_json AS CHAR)) LIKE ?
        )`);
        whereParams.push(pattern, pattern, pattern, pattern, pattern, pattern, pattern, pattern);
      }

      const baseWhereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
      const [titleRows] = await pool.query(`
        SELECT ${cardColumns}
        FROM raven_titles
        ${baseWhereSql}
      `, whereParams);
      const titleIds = Array.from(new Set(titleRows.map((row) => normalizeScalarString(row.title_id)).filter(Boolean)));
      const chapterStatsByTitleId = new Map();
      const latestErrorByTitleId = new Map();
      if (titleIds.length) {
        const titlePlaceholders = titleIds.map(() => "?").join(", ");
        const [chapterStatsRows] = await pool.query(`
          SELECT title_id,
            COUNT(*) AS current_chapter_rows,
            SUM(CASE WHEN ingest_status = 'ready' AND (LOWER(COALESCE(ingest_revision, '')) LIKE 'avif-%'
              OR (LOWER(COALESCE(ingest_revision, '')) REGEXP '^webp-[a-f0-9]{16}$'
                AND JSON_EXTRACT(ingest_segments_json, '$.segmentsReady') = TRUE
                AND CAST(JSON_UNQUOTE(JSON_EXTRACT(ingest_segments_json, '$.sourcePageCount')) AS UNSIGNED) = page_count
                AND ingested_page_count = page_count AND page_count > 0
                AND CAST(JSON_UNQUOTE(JSON_EXTRACT(ingest_segments_json, '$.expectedSegmentCount')) AS UNSIGNED) >= page_count
                AND JSON_EXTRACT(ingest_segments_json, '$.ingestedSegmentCount') = JSON_EXTRACT(ingest_segments_json, '$.expectedSegmentCount')))
              THEN 1 ELSE 0 END) AS current_ready_chapter_count,
            SUM(CASE WHEN ingest_status = 'failed' THEN 1 ELSE 0 END) AS current_failed_chapter_count,
            SUM(CASE WHEN ingest_status = 'running' THEN 1 ELSE 0 END) AS current_running_chapter_count
          FROM raven_chapters
          WHERE title_id IN (${titlePlaceholders})
          GROUP BY title_id
        `, titleIds);
        for (const row of chapterStatsRows) {
          chapterStatsByTitleId.set(normalizeScalarString(row.title_id), row);
        }
        const [latestErrorRows] = await pool.query(`
          SELECT rc.title_id, rc.ingest_error
          FROM raven_chapters rc
          INNER JOIN (
            SELECT title_id, MAX(updated_at) AS latest_updated_at
            FROM raven_chapters
            WHERE title_id IN (${titlePlaceholders})
              AND ingest_status = 'failed'
              AND COALESCE(ingest_error, '') <> ''
            GROUP BY title_id
          ) latest ON latest.title_id = rc.title_id AND latest.latest_updated_at = rc.updated_at
          WHERE rc.ingest_status = 'failed'
            AND COALESCE(rc.ingest_error, '') <> ''
          ORDER BY rc.updated_at DESC
        `, titleIds);
        for (const row of latestErrorRows) {
          const titleId = normalizeScalarString(row.title_id);
          if (!latestErrorByTitleId.has(titleId)) {
            latestErrorByTitleId.set(titleId, row.ingest_error);
          }
        }
      }
      const rowsWithChapterStats = titleRows.map((row) => {
        const titleId = normalizeScalarString(row.title_id);
        return {
          ...row,
          ...(chapterStatsByTitleId.get(titleId) || {}),
          current_ingest_error: latestErrorByTitleId.get(titleId) || ""
        };
      });
      return buildRavenTitleCardPage(rowsWithChapterStats.map(toTitleCardRow), {
        ...query,
        ids: resolvedExactIds.length ? resolvedExactIds : exactIds
      });
    },
    async listReaderTargets({discordUserId = "", titleIds = []} = {}) {
      const normalizedUserId = normalizeString(discordUserId);
      const normalizedTitleIds = normalizeReaderTargetIds(titleIds);
      if (!normalizedUserId || !normalizedTitleIds.length) {
        return {};
      }
      const resolvedTitleIds = [];
      for (const titleId of normalizedTitleIds) {
        resolvedTitleIds.push(await resolveMysqlRavenTitleId(titleId));
      }
      const uniqueResolvedTitleIds = Array.from(new Set(resolvedTitleIds));
      const titlePlaceholders = uniqueResolvedTitleIds.map(() => "?").join(", ");
      const [[progressRows], [chapterReadRows], [chapterRows]] = await Promise.all([
        pool.query(
          `SELECT * FROM media_progress WHERE discord_user_id = ? AND media_id IN (${titlePlaceholders})`,
          [normalizedUserId, ...uniqueResolvedTitleIds]
        ),
        pool.query(
          `SELECT * FROM media_chapter_reads WHERE discord_user_id = ? AND media_id IN (${titlePlaceholders})`,
          [normalizedUserId, ...uniqueResolvedTitleIds]
        ),
        pool.query(
          `SELECT * FROM raven_chapters WHERE title_id IN (${titlePlaceholders})`,
          uniqueResolvedTitleIds
        )
      ]);
      const chaptersByTitle = new Map();
      for (const row of chapterRows) {
        if (!chaptersByTitle.has(row.title_id)) {
          chaptersByTitle.set(row.title_id, []);
        }
        chaptersByTitle.get(row.title_id).push(toRavenChapter(row));
      }
      const resolvedTargets = buildReaderTargets({
        titleIds: uniqueResolvedTitleIds,
        progress: progressRows.map((row) => ({
          mediaId: row.media_id,
          discordUserId: row.discord_user_id,
          chapterLabel: row.chapter_label,
          positionRatio: Number(row.position_ratio),
          bookmark: parseJsonColumn(row.bookmark_json, null),
          updatedAt: row.updated_at ? row.updated_at.toISOString() : null
        })),
        chapterReads: chapterReadRows.map((row) => ({
          mediaId: row.media_id,
          chapterId: row.chapter_id,
          discordUserId: row.discord_user_id,
          readAt: row.read_at ? row.read_at.toISOString() : null,
          updatedAt: row.updated_at ? row.updated_at.toISOString() : null
        })),
        chaptersByTitle
      });
      return Object.fromEntries(normalizedTitleIds.map((titleId, index) => [titleId, resolvedTargets[resolvedTitleIds[index]] || null]));
    },
    async getRavenTitle(titleId) {
      const resolvedTitleId = await resolveMysqlRavenTitleId(titleId);
      const [titleRows] = await pool.query("SELECT * FROM raven_titles WHERE title_id = ? LIMIT 1", [resolvedTitleId]);
      if (!titleRows[0]) {
        return null;
      }
      const [chapterRows] = await pool.query("SELECT * FROM raven_chapters WHERE title_id = ?", [resolvedTitleId]);
      return toRavenTitle(titleRows[0], chapterRows.map(toRavenChapter));
    },
    async getRavenTitleSummary(titleId, {discordUserId = ""} = {}) {
      const normalizedTitleId = await resolveMysqlRavenTitleId(titleId);
      const normalizedUserId = normalizeString(discordUserId);
      const [titleRows] = await pool.query("SELECT * FROM raven_titles WHERE title_id = ? LIMIT 1", [normalizedTitleId]);
      if (!titleRows[0]) {
        return null;
      }
      const pendingReads = [
        pool.query("SELECT * FROM raven_chapters WHERE title_id = ?", [normalizedTitleId])
      ];
      if (normalizedUserId) {
        pendingReads.push(
          pool.query("SELECT * FROM media_progress WHERE discord_user_id = ? AND media_id = ? LIMIT 1", [normalizedUserId, normalizedTitleId]),
          pool.query("SELECT * FROM media_title_state WHERE discord_user_id = ? AND media_id = ? LIMIT 1", [normalizedUserId, normalizedTitleId]),
          pool.query("SELECT * FROM media_chapter_reads WHERE discord_user_id = ? AND media_id = ?", [normalizedUserId, normalizedTitleId])
        );
      }
      const [chapterResult, progressResult, titleStateResult, chapterReadResult] = await Promise.all(pendingReads);
      const progressRow = normalizedUserId ? progressResult[0][0] || null : null;
      const titleStateRow = normalizedUserId ? titleStateResult[0][0] || null : null;
      const chapterReadRows = normalizedUserId ? chapterReadResult[0] : [];
      return buildRavenTitleSummaryPayload({
        title: toRavenTitle(titleRows[0], []),
        chapters: chapterResult[0].map(toRavenChapter),
        progress: progressRow ? {
          mediaId: progressRow.media_id,
          discordUserId: progressRow.discord_user_id,
          chapterLabel: progressRow.chapter_label,
          positionRatio: Number(progressRow.position_ratio),
          bookmark: parseJsonColumn(progressRow.bookmark_json, null),
          updatedAt: progressRow.updated_at ? progressRow.updated_at.toISOString() : null
        } : null,
        titleState: titleStateRow ? {
          mediaId: titleStateRow.media_id,
          discordUserId: titleStateRow.discord_user_id,
          startedAt: titleStateRow.started_at ? titleStateRow.started_at.toISOString() : null,
          completedAt: titleStateRow.completed_at ? titleStateRow.completed_at.toISOString() : null,
          updatedAt: titleStateRow.updated_at ? titleStateRow.updated_at.toISOString() : null
        } : null,
        chapterReads: chapterReadRows.map((row) => ({
          mediaId: row.media_id,
          chapterId: row.chapter_id,
          discordUserId: row.discord_user_id,
          readAt: row.read_at ? row.read_at.toISOString() : null,
          updatedAt: row.updated_at ? row.updated_at.toISOString() : null
        }))
      });
    },
    async listRavenTitleChapters(titleId, query = {}) {
      const normalizedTitleId = await resolveMysqlRavenTitleId(titleId);
      const normalizedUserId = normalizeString(query.discordUserId);
      const [titleRows] = await pool.query("SELECT title_id FROM raven_titles WHERE title_id = ? LIMIT 1", [normalizedTitleId]);
      if (!titleRows[0]) {
        return null;
      }
      const pendingReads = [
        pool.query("SELECT * FROM raven_chapters WHERE title_id = ?", [normalizedTitleId])
      ];
      if (normalizedUserId) {
        pendingReads.push(pool.query(
          "SELECT * FROM media_chapter_reads WHERE discord_user_id = ? AND media_id = ?",
          [normalizedUserId, normalizedTitleId]
        ));
      }
      const [chapterResult, chapterReadResult] = await Promise.all(pendingReads);
      return buildTitleChapterPage({
        titleId: normalizedTitleId,
        chapters: chapterResult[0].map(toRavenChapter),
        chapterReads: normalizedUserId ? chapterReadResult[0].map((row) => ({
          mediaId: row.media_id,
          chapterId: row.chapter_id,
          discordUserId: row.discord_user_id,
          readAt: row.read_at ? row.read_at.toISOString() : null,
          updatedAt: row.updated_at ? row.updated_at.toISOString() : null
        })) : [],
        query
      });
    },
    async upsertRavenTitle(title) {
      const requestedTitleId = normalizeString(title.id);
      const catalogKey = ravenCatalogKeyFor(title);
      const canonicalTitleId = await findMysqlCanonicalRavenTitleId(title);
      if (requestedTitleId && canonicalTitleId && requestedTitleId !== canonicalTitleId) {
        await rememberRavenTitleAlias(requestedTitleId, canonicalTitleId, "catalog-key-upsert", {catalogKey});
      }
      let normalizedTitle = {
        ...title,
        id: canonicalTitleId || requestedTitleId
      };
      if (requestedTitleId && canonicalTitleId && requestedTitleId !== canonicalTitleId) {
        const [existingRows] = await pool.query("SELECT * FROM raven_titles WHERE title_id = ? LIMIT 1", [canonicalTitleId]);
        if (existingRows[0]) {
          const existingTitle = toRavenTitle(existingRows[0], []);
          normalizedTitle = {
            ...normalizedTitle,
            title: normalizeScalarString(existingTitle.title, normalizedTitle.title),
            mediaType: normalizeScalarString(existingTitle.mediaType, normalizedTitle.mediaType),
            libraryTypeLabel: normalizeScalarString(existingTitle.libraryTypeLabel, normalizedTitle.libraryTypeLabel),
            libraryTypeSlug: normalizeScalarString(existingTitle.libraryTypeSlug, normalizedTitle.libraryTypeSlug),
            status: normalizeScalarString(existingTitle.status, normalizedTitle.status),
            latestChapter: normalizeScalarString(normalizedTitle.latestChapter, existingTitle.latestChapter),
            coverAccent: normalizeScalarString(existingTitle.coverAccent, normalizedTitle.coverAccent),
            summary: normalizeScalarString(existingTitle.summary, normalizedTitle.summary),
            releaseLabel: normalizeScalarString(existingTitle.releaseLabel, normalizedTitle.releaseLabel),
            chapterCount: Math.max(Number(existingTitle.chapterCount || 0), Number(normalizedTitle.chapterCount || 0)),
            chaptersDownloaded: Math.max(Number(existingTitle.chaptersDownloaded || 0), Number(normalizedTitle.chaptersDownloaded || 0)),
            author: normalizeScalarString(existingTitle.author, normalizedTitle.author),
            tags: Array.from(new Set([...(existingTitle.tags || []), ...(normalizedTitle.tags || [])])),
            aliases: Array.from(new Set([...(existingTitle.aliases || []), ...(normalizedTitle.aliases || [])])),
            relations: Array.isArray(existingTitle.relations) && existingTitle.relations.length ? existingTitle.relations : normalizedTitle.relations,
            metadataProvider: normalizeScalarString(existingTitle.metadataProvider, normalizedTitle.metadataProvider),
            metadataMatchedAt: normalizeScalarString(existingTitle.metadataMatchedAt, normalizedTitle.metadataMatchedAt),
            sourceUrl: normalizeScalarString(existingTitle.sourceUrl, normalizedTitle.sourceUrl),
            coverUrl: normalizeScalarString(existingTitle.coverUrl, normalizedTitle.coverUrl),
            workingRoot: normalizeScalarString(existingTitle.workingRoot, normalizedTitle.workingRoot),
            downloadRoot: normalizeScalarString(existingTitle.downloadRoot, normalizedTitle.downloadRoot)
          };
        }
      }
      await pool.query(`
        INSERT INTO raven_titles (
          title_id, title, media_type, library_type_label, library_type_slug, status_name, latest_chapter, cover_accent, summary, release_label,
          chapter_count, chapters_downloaded, author_name, tags_json, aliases_json, relations_json,
          metadata_provider, metadata_matched_at, source_url, cover_url, working_root, download_root, catalog_key,
          quality_status, clean_chapter_count, partial_chapter_count, missing_content_count, quality_summary,
          ingest_status, ingested_chapter_count, ingest_error, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          title = VALUES(title),
          media_type = VALUES(media_type),
          library_type_label = VALUES(library_type_label),
          library_type_slug = VALUES(library_type_slug),
          status_name = VALUES(status_name),
          latest_chapter = VALUES(latest_chapter),
          cover_accent = VALUES(cover_accent),
          summary = VALUES(summary),
          release_label = VALUES(release_label),
          chapter_count = VALUES(chapter_count),
          chapters_downloaded = VALUES(chapters_downloaded),
          author_name = VALUES(author_name),
          tags_json = VALUES(tags_json),
          aliases_json = VALUES(aliases_json),
          relations_json = VALUES(relations_json),
          metadata_provider = VALUES(metadata_provider),
          metadata_matched_at = VALUES(metadata_matched_at),
          source_url = VALUES(source_url),
          cover_url = VALUES(cover_url),
          working_root = VALUES(working_root),
          download_root = VALUES(download_root),
          catalog_key = VALUES(catalog_key),
          quality_status = VALUES(quality_status),
          clean_chapter_count = VALUES(clean_chapter_count),
          partial_chapter_count = VALUES(partial_chapter_count),
          missing_content_count = VALUES(missing_content_count),
          quality_summary = VALUES(quality_summary),
          ingest_status = VALUES(ingest_status),
          ingested_chapter_count = VALUES(ingested_chapter_count),
          ingest_error = VALUES(ingest_error),
          updated_at = NOW()
      `, [
        normalizedTitle.id,
        normalizedTitle.title,
        normalizedTitle.mediaType || "manga",
        normalizedTitle.libraryTypeLabel || normalizedTitle.mediaType || "manga",
        normalizedTitle.libraryTypeSlug || normalizedTitle.mediaType || "manga",
        normalizedTitle.status || "active",
        normalizedTitle.latestChapter || "",
        normalizedTitle.coverAccent || "#4f8f88",
        normalizedTitle.summary || "",
        normalizedTitle.releaseLabel || "",
        Number.parseInt(String(normalizedTitle.chapterCount || 0), 10) || 0,
        Number.parseInt(String(normalizedTitle.chaptersDownloaded || 0), 10) || 0,
        normalizedTitle.author || "",
        JSON.stringify(Array.isArray(normalizedTitle.tags) ? normalizedTitle.tags : []),
        JSON.stringify(Array.isArray(normalizedTitle.aliases) ? normalizedTitle.aliases : []),
        JSON.stringify(Array.isArray(normalizedTitle.relations) ? normalizedTitle.relations : []),
        normalizedTitle.metadataProvider || null,
        toMysqlDateTime(normalizedTitle.metadataMatchedAt),
        normalizedTitle.sourceUrl || null,
        normalizedTitle.coverUrl || null,
        normalizedTitle.workingRoot || null,
        normalizedTitle.downloadRoot || null,
        catalogKey || null,
        normalizeRavenQualityStatus(normalizedTitle.qualityStatus),
        Number.parseInt(String(normalizedTitle.cleanChapterCount || 0), 10) || 0,
        Number.parseInt(String(normalizedTitle.partialChapterCount || 0), 10) || 0,
        Number.parseInt(String(normalizedTitle.missingContentCount || 0), 10) || 0,
        normalizedTitle.qualitySummary || null,
        normalizeRavenIngestStatus(normalizedTitle.ingestStatus),
        Number.parseInt(String(normalizedTitle.ingestedChapterCount || 0), 10) || 0,
        normalizedTitle.ingestError || null
      ]);
      return this.getRavenTitle(normalizedTitle.id);
    },
    async replaceRavenChapters(titleId, chapters) {
      return withTransaction(async (connection) => {
        const canonicalTitleId = await resolveMysqlRavenTitleId(titleId, connection);
        await connection.query("SELECT title_id FROM raven_titles WHERE title_id=? FOR UPDATE", [canonicalTitleId]);
        const [previousRows] = await connection.query("SELECT * FROM raven_chapters WHERE title_id = ? FOR UPDATE", [canonicalTitleId]);
        const [[clock]] = await connection.query("SELECT UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS now_ms");
        const previous = new Map(previousRows.map(row => [row.chapter_id, toRavenChapter(row)]));
        await connection.query("DELETE FROM raven_chapters WHERE title_id = ?", [canonicalTitleId]);
        for (const chapter of sortRavenChapters(Array.isArray(chapters) ? chapters : [])) {
          const normalizedChapter = normalizeRavenChapter(mergeRavenSegmentFields(chapter, previous.get(chapter.id)));
          const checkpointAt = ravenChapterCheckpointAt(normalizedChapter, previous.get(chapter.id), Number(clock.now_ms));
          await connection.query(`
            INSERT INTO raven_chapters (
              title_id, chapter_id, label_name, chapter_number, page_count, release_date, is_available, archive_path, source_url,
              quality_status, expected_page_count, missing_page_count, missing_pages_json, quality_notes_json,
              ingest_status, ingest_revision, ingested_page_count, ingested_at, ingest_error, ingest_manifest_path, ingest_segments_json, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `, [
            canonicalTitleId,
            normalizedChapter.id,
            normalizedChapter.label || normalizedChapter.id,
            normalizedChapter.chapterNumber || null,
            Number.parseInt(String(normalizedChapter.pageCount || 0), 10) || 0,
            normalizedChapter.releaseDate || null,
            normalizedChapter.available === false ? 0 : 1,
            normalizedChapter.archivePath || null,
            normalizedChapter.sourceUrl || null,
            normalizeRavenQualityStatus(normalizedChapter.qualityStatus),
            Number.parseInt(String(normalizedChapter.expectedPageCount || 0), 10) || 0,
            Number.parseInt(String(normalizedChapter.missingPageCount || 0), 10) || 0,
            JSON.stringify(normalizedChapter.missingPages),
            JSON.stringify(normalizedChapter.qualityNotes),
            normalizeRavenIngestStatus(normalizedChapter.ingestStatus),
            normalizedChapter.ingestRevision || null,
            Number.parseInt(String(normalizedChapter.ingestedPageCount || 0), 10) || 0,
            toMysqlDateTime(normalizedChapter.ingestedAt),
            normalizedChapter.ingestError || null,
            normalizedChapter.ingestManifestPath || null,
            JSON.stringify(normalizeRavenSegments(normalizedChapter)),
            toMysqlDateTime(checkpointAt)
          ]);
        }
        const [rows] = await connection.query("SELECT * FROM raven_chapters WHERE title_id = ?", [canonicalTitleId]);
        return rows.map(toRavenChapter);
      });
    },
    async upsertRavenChapter(titleId, chapter) {
      return withTransaction(async (connection) => {
        const canonicalTitleId = await resolveMysqlRavenTitleId(titleId, connection);
        await connection.query("SELECT title_id FROM raven_titles WHERE title_id=? FOR UPDATE", [canonicalTitleId]);
        const [previousRows] = await connection.query("SELECT * FROM raven_chapters WHERE title_id = ? AND chapter_id = ? LIMIT 1 FOR UPDATE", [canonicalTitleId, chapter.id]);
        const [[clock]] = await connection.query("SELECT UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3))*1000 AS now_ms");
        const normalizedChapter = normalizeRavenChapter(mergeRavenSegmentFields(chapter, previousRows[0] ? toRavenChapter(previousRows[0]) : {}));
        const checkpointAt = ravenChapterCheckpointAt(normalizedChapter, previousRows[0] ? toRavenChapter(previousRows[0]) : null, Number(clock.now_ms));
        await connection.query(`
          INSERT INTO raven_chapters (
            title_id, chapter_id, label_name, chapter_number, page_count, release_date, is_available, archive_path, source_url,
            quality_status, expected_page_count, missing_page_count, missing_pages_json, quality_notes_json,
            ingest_status, ingest_revision, ingested_page_count, ingested_at, ingest_error, ingest_manifest_path, ingest_segments_json, updated_at
          )
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            label_name = VALUES(label_name),
            chapter_number = VALUES(chapter_number),
            page_count = VALUES(page_count),
            release_date = VALUES(release_date),
            is_available = VALUES(is_available),
            archive_path = VALUES(archive_path),
            source_url = VALUES(source_url),
            quality_status = VALUES(quality_status),
            expected_page_count = VALUES(expected_page_count),
            missing_page_count = VALUES(missing_page_count),
            missing_pages_json = VALUES(missing_pages_json),
            quality_notes_json = VALUES(quality_notes_json),
            ingest_status = VALUES(ingest_status),
            ingest_revision = VALUES(ingest_revision),
            ingested_page_count = VALUES(ingested_page_count),
            ingested_at = VALUES(ingested_at),
            ingest_error = VALUES(ingest_error),
            ingest_manifest_path = VALUES(ingest_manifest_path),
            ingest_segments_json = VALUES(ingest_segments_json),
            updated_at = VALUES(updated_at)
        `, [
          canonicalTitleId,
          normalizedChapter.id,
          normalizedChapter.label || normalizedChapter.id,
          normalizedChapter.chapterNumber || null,
          Number.parseInt(String(normalizedChapter.pageCount || 0), 10) || 0,
          normalizedChapter.releaseDate || null,
          normalizedChapter.available === false ? 0 : 1,
          normalizedChapter.archivePath || null,
          normalizedChapter.sourceUrl || null,
          normalizeRavenQualityStatus(normalizedChapter.qualityStatus),
          Number.parseInt(String(normalizedChapter.expectedPageCount || 0), 10) || 0,
          Number.parseInt(String(normalizedChapter.missingPageCount || 0), 10) || 0,
          JSON.stringify(normalizedChapter.missingPages),
          JSON.stringify(normalizedChapter.qualityNotes),
          normalizeRavenIngestStatus(normalizedChapter.ingestStatus),
          normalizedChapter.ingestRevision || null,
          Number.parseInt(String(normalizedChapter.ingestedPageCount || 0), 10) || 0,
          toMysqlDateTime(normalizedChapter.ingestedAt),
          normalizedChapter.ingestError || null,
          normalizedChapter.ingestManifestPath || null,
          JSON.stringify(normalizeRavenSegments(normalizedChapter)),
          toMysqlDateTime(checkpointAt)
        ]);
        const [rows] = await connection.query(
          "SELECT * FROM raven_chapters WHERE title_id = ? AND chapter_id = ? LIMIT 1",
          [canonicalTitleId, normalizedChapter.id]
        );
        return rows[0] ? toRavenChapter(rows[0]) : normalizedChapter;
      });
    },
    async previewRavenTitleDuplicates(filters = {}) {
      const titles = await listMysqlRavenDuplicateTitleCandidates(filters);
      const groups = await addMysqlRavenDuplicateChapterCounts(
        filterRavenDuplicateTitleGroups(groupRavenDuplicateTitles(titles, filters), filters)
          .map(({titles: _titles, ...group}) => group)
      );
      return {
        driver: "mysql",
        groups,
        duplicateGroupCount: groups.length,
        duplicateTitleCount: groups.reduce((sum, group) => sum + group.duplicateIds.length, 0)
      };
    },
    async mergeRavenTitleDuplicates(filters = {}) {
      const preview = await this.previewRavenTitleDuplicates(filters);
      if (filters.dryRun !== false && filters.apply !== true) {
        return {...preview, dryRun: true, mergedGroups: []};
      }
      const titleIds = preview.groups.flatMap((group) => [
        group.canonicalId,
        ...(Array.isArray(group.duplicateIds) ? group.duplicateIds : [])
      ]);
      const allTitles = await loadMysqlRavenTitlesWithChapters(titleIds);
      const grouped = filterRavenDuplicateTitleGroups(groupRavenDuplicateTitles(allTitles, filters), filters);
      const result = await withTransaction(async (connection) => {
        const mergedGroups = [];
        const replaceUserScopedTitleIds = (value, duplicateId, canonicalId) => {
          if (Array.isArray(value)) {
            const seen = new Set();
            const next = [];
            for (const item of value.map((entry) => replaceUserScopedTitleIds(entry, duplicateId, canonicalId))) {
              const key = JSON.stringify(item);
              if (!seen.has(key)) {
                seen.add(key);
                next.push(item);
              }
            }
            return next;
          }
          if (!value || typeof value !== "object") {
            return value;
          }
          const next = {...value};
          for (const key of ["titleId", "mediaId"]) {
            if (normalizeScalarString(next[key]) === duplicateId) {
              next[key] = canonicalId;
            }
          }
          return next;
        };
        for (const group of grouped) {
          const merged = mergeRavenDuplicateTitleGroup(group.titles);
          if (!merged.canonicalId) {
            continue;
          }
          const catalogKey = ravenCatalogKeyFor(merged.title);
          await connection.query(`
            UPDATE raven_titles
            SET title = ?, media_type = ?, library_type_label = ?, library_type_slug = ?, status_name = ?,
              latest_chapter = ?, cover_accent = ?, summary = ?, release_label = ?, chapter_count = ?,
              chapters_downloaded = ?, author_name = ?, tags_json = ?, aliases_json = ?, relations_json = ?,
              metadata_provider = ?, metadata_matched_at = ?, source_url = ?, cover_url = ?, working_root = ?,
              download_root = ?, catalog_key = ?, quality_status = ?, clean_chapter_count = ?, partial_chapter_count = ?,
              missing_content_count = ?, quality_summary = ?, ingest_status = ?, ingested_chapter_count = ?,
              ingest_error = ?, updated_at = NOW()
            WHERE title_id = ?
          `, [
            merged.title.title,
            merged.title.mediaType || "manga",
            merged.title.libraryTypeLabel || merged.title.mediaType || "manga",
            merged.title.libraryTypeSlug || merged.title.mediaType || "manga",
            merged.title.status || "active",
            merged.title.latestChapter || "",
            merged.title.coverAccent || "#4f8f88",
            merged.title.summary || "",
            merged.title.releaseLabel || "",
            Number.parseInt(String(merged.title.chapterCount || 0), 10) || 0,
            Number.parseInt(String(merged.title.chaptersDownloaded || 0), 10) || 0,
            merged.title.author || "",
            JSON.stringify(Array.isArray(merged.title.tags) ? merged.title.tags : []),
            JSON.stringify(Array.isArray(merged.title.aliases) ? merged.title.aliases : []),
            JSON.stringify(Array.isArray(merged.title.relations) ? merged.title.relations : []),
            merged.title.metadataProvider || null,
            toMysqlDateTime(merged.title.metadataMatchedAt),
            merged.title.sourceUrl || null,
            merged.title.coverUrl || null,
            merged.title.workingRoot || null,
            merged.title.downloadRoot || null,
            catalogKey || null,
            normalizeRavenQualityStatus(merged.title.qualityStatus),
            Number.parseInt(String(merged.title.cleanChapterCount || 0), 10) || 0,
            Number.parseInt(String(merged.title.partialChapterCount || 0), 10) || 0,
            Number.parseInt(String(merged.title.missingContentCount || 0), 10) || 0,
            merged.title.qualitySummary || null,
            normalizeRavenIngestStatus(merged.title.ingestStatus),
            Number.parseInt(String(merged.title.ingestedChapterCount || 0), 10) || 0,
            merged.title.ingestError || null,
            merged.canonicalId
          ]);
          await connection.query("DELETE FROM raven_chapters WHERE title_id = ?", [merged.canonicalId]);
          for (const chapter of merged.chapters) {
            const normalizedChapter = normalizeRavenChapter(chapter);
            await connection.query(`
              INSERT INTO raven_chapters (
                title_id, chapter_id, label_name, chapter_number, page_count, release_date, is_available, archive_path, source_url,
                quality_status, expected_page_count, missing_page_count, missing_pages_json, quality_notes_json,
                ingest_status, ingest_revision, ingested_page_count, ingested_at, ingest_error, ingest_manifest_path, ingest_segments_json, updated_at
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
            `, [
              merged.canonicalId,
              normalizedChapter.id,
              normalizedChapter.label || normalizedChapter.id,
              normalizedChapter.chapterNumber || null,
              Number.parseInt(String(normalizedChapter.pageCount || 0), 10) || 0,
              normalizedChapter.releaseDate || null,
              normalizedChapter.available === false ? 0 : 1,
              normalizedChapter.archivePath || null,
              normalizedChapter.sourceUrl || null,
              normalizeRavenQualityStatus(normalizedChapter.qualityStatus),
              Number.parseInt(String(normalizedChapter.expectedPageCount || 0), 10) || 0,
              Number.parseInt(String(normalizedChapter.missingPageCount || 0), 10) || 0,
              JSON.stringify(normalizedChapter.missingPages),
              JSON.stringify(normalizedChapter.qualityNotes),
              normalizeRavenIngestStatus(normalizedChapter.ingestStatus),
              normalizedChapter.ingestRevision || null,
              Number.parseInt(String(normalizedChapter.ingestedPageCount || 0), 10) || 0,
              toMysqlDateTime(normalizedChapter.ingestedAt),
              normalizedChapter.ingestError || null,
              normalizedChapter.ingestManifestPath || null,
            JSON.stringify(normalizeRavenSegments(normalizedChapter))
            ]);
          }
          for (const duplicateId of group.duplicateIds) {
            await rememberRavenTitleAlias(duplicateId, merged.canonicalId, "duplicate-merge", {catalogKey}, connection);
            const [progressRows] = await connection.query("SELECT * FROM media_progress WHERE media_id = ?", [duplicateId]);
            for (const row of progressRows) {
              await connection.query(`
                INSERT INTO media_progress (media_id, discord_user_id, chapter_label, position_ratio, bookmark_json, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                  chapter_label = VALUES(chapter_label),
                  position_ratio = VALUES(position_ratio),
                  bookmark_json = VALUES(bookmark_json),
                  updated_at = GREATEST(updated_at, VALUES(updated_at))
              `, [
                merged.canonicalId,
                row.discord_user_id,
                row.chapter_label,
                row.position_ratio,
                row.bookmark_json,
                row.updated_at
              ]);
            }
            await connection.query("DELETE FROM media_progress WHERE media_id = ?", [duplicateId]);
            const [titleStateRows] = await connection.query("SELECT * FROM media_title_state WHERE media_id = ?", [duplicateId]);
            for (const row of titleStateRows) {
              await connection.query(`
                INSERT INTO media_title_state (media_id, discord_user_id, started_at, completed_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                  started_at = COALESCE(started_at, VALUES(started_at)),
                  completed_at = COALESCE(completed_at, VALUES(completed_at)),
                  updated_at = GREATEST(updated_at, VALUES(updated_at))
              `, [
                merged.canonicalId,
                row.discord_user_id,
                row.started_at,
                row.completed_at,
                row.updated_at
              ]);
            }
            await connection.query("DELETE FROM media_title_state WHERE media_id = ?", [duplicateId]);
            const [chapterReadRows] = await connection.query("SELECT * FROM media_chapter_reads WHERE media_id = ?", [duplicateId]);
            for (const row of chapterReadRows) {
              const nextChapterId = merged.chapterIdMap.get(row.chapter_id) || row.chapter_id;
              await connection.query(`
                INSERT INTO media_chapter_reads (media_id, chapter_id, discord_user_id, read_at, updated_at)
                VALUES (?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                  read_at = LEAST(media_chapter_reads.read_at, VALUES(read_at)),
                  updated_at = GREATEST(media_chapter_reads.updated_at, VALUES(updated_at))
              `, [merged.canonicalId, nextChapterId, row.discord_user_id, row.read_at, row.updated_at]);
            }
            await connection.query("DELETE FROM media_chapter_reads WHERE media_id = ?", [duplicateId]);
            const [metadataRows] = await connection.query("SELECT * FROM raven_metadata_matches WHERE title_id = ? LIMIT 1", [duplicateId]);
            const [canonicalMetadataRows] = await connection.query("SELECT * FROM raven_metadata_matches WHERE title_id = ? LIMIT 1", [merged.canonicalId]);
            if (metadataRows[0] && !canonicalMetadataRows[0]) {
              await connection.query(`
                INSERT INTO raven_metadata_matches (title_id, provider_id, provider_series_id, details_json, updated_at)
                VALUES (?, ?, ?, ?, NOW())
                ON DUPLICATE KEY UPDATE
                  provider_id = VALUES(provider_id),
                  provider_series_id = VALUES(provider_series_id),
                  details_json = VALUES(details_json),
                  updated_at = NOW()
              `, [merged.canonicalId, metadataRows[0].provider_id, metadataRows[0].provider_series_id, JSON.stringify(parseJsonColumn(metadataRows[0].details_json, {}))]);
            }
            await connection.query("DELETE FROM raven_metadata_matches WHERE title_id = ?", [duplicateId]);
            const [settingRows] = await connection.query(`
              SELECT setting_key, setting_value FROM settings
              WHERE setting_key LIKE 'moon.following.%' OR setting_key LIKE 'moon.reader.bookmarks.%'
            `);
            for (const row of settingRows) {
              const current = parseJsonColumn(row.setting_value, null);
              const next = replaceUserScopedTitleIds(current, duplicateId, merged.canonicalId);
              if (JSON.stringify(current) !== JSON.stringify(next)) {
                await connection.query("UPDATE settings SET setting_value = ?, updated_at = NOW() WHERE setting_key = ?", [
                  JSON.stringify(next),
                  row.setting_key
                ]);
              }
            }
            await connection.query("DELETE FROM raven_titles WHERE title_id = ?", [duplicateId]);
          }
          mergedGroups.push({
            catalogKey: group.catalogKey,
            canonicalId: merged.canonicalId,
            duplicateIds: group.duplicateIds,
            chapterCount: merged.chapters.length
          });
        }
        const audit = {
          mergedAt: nowIso(),
          filters,
          mergedGroups
        };
        await connection.query(`
          INSERT INTO settings (setting_key, setting_value, updated_at)
          VALUES ('raven.titleDuplicateMergeAudit', ?, NOW())
          ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_at = NOW()
        `, [JSON.stringify(audit)]);
        return {
          driver: "mysql",
          dryRun: false,
          mergedGroups,
          mergedGroupCount: mergedGroups.length,
          duplicateTitleCount: mergedGroups.reduce((sum, group) => sum + group.duplicateIds.length, 0)
        };
      });
      return result;
    },
    async listRavenDownloadTasks() {
      const [rows] = await pool.query("SELECT * FROM raven_download_tasks ORDER BY queued_at DESC");
      return rows.map((row) => ({
        taskId: row.task_id,
        titleId: row.title_id,
        titleName: row.title_name,
        titleUrl: row.title_url,
        providerId: row.provider_id,
        requestId: row.request_id == null ? "" : String(row.request_id),
        requestType: row.request_type,
        requestedBy: row.requested_by,
        status: row.status_name,
        message: row.message_text,
        percent: row.percent_value,
        details: parseJsonColumn(row.details_json, {}),
        queuedAt: row.queued_at.toISOString(),
        updatedAt: row.updated_at.toISOString()
      }));
    },
    async upsertRavenDownloadTask(task) {
      const updatedAt = toMysqlDateTime(task.updatedAt, toMysqlDateTime(nowIso()));
      await pool.query(`
        INSERT INTO raven_download_tasks (
          task_id, title_id, title_name, title_url, provider_id, request_id, request_type, requested_by, status_name, message_text, percent_value, details_json, queued_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          title_id = VALUES(title_id),
          title_name = VALUES(title_name),
          title_url = VALUES(title_url),
          provider_id = VALUES(provider_id),
          request_id = VALUES(request_id),
          request_type = VALUES(request_type),
          requested_by = VALUES(requested_by),
          status_name = VALUES(status_name),
          message_text = VALUES(message_text),
          percent_value = VALUES(percent_value),
          details_json = VALUES(details_json),
          queued_at = VALUES(queued_at),
          updated_at = VALUES(updated_at)
      `, [
        task.taskId,
        task.titleId || null,
        task.titleName,
        task.titleUrl,
        task.providerId || null,
        task.requestId || null,
        task.requestType || "manga",
        task.requestedBy || "scriptarr",
        task.status || "queued",
        task.message || "",
        Number.parseInt(String(task.percent || 0), 10) || 0,
        JSON.stringify(task.details || {}),
        toMysqlDateTime(task.queuedAt, toMysqlDateTime(nowIso())),
        updatedAt
      ]);
      const [rows] = await pool.query("SELECT * FROM raven_download_tasks WHERE task_id = ? LIMIT 1", [task.taskId]);
      const row = rows[0];
      return {
        taskId: row.task_id,
        titleId: row.title_id,
        titleName: row.title_name,
        titleUrl: row.title_url,
        providerId: row.provider_id,
        requestId: row.request_id == null ? "" : String(row.request_id),
        requestType: row.request_type,
        requestedBy: row.requested_by,
        status: row.status_name,
        message: row.message_text,
        percent: row.percent_value,
        details: parseJsonColumn(row.details_json, {}),
        queuedAt: row.queued_at.toISOString(),
        updatedAt: row.updated_at.toISOString()
      };
    },
    async deleteRavenDownloadTask(taskId) {
      const [result] = await pool.query("DELETE FROM raven_download_tasks WHERE task_id = ?", [taskId]);
      return {removed: Number(result.affectedRows || 0)};
    },
    async getRavenMetadataMatch(titleId) {
      const canonicalTitleId = await resolveMysqlRavenTitleId(titleId);
      const [rows] = await pool.query("SELECT * FROM raven_metadata_matches WHERE title_id = ? LIMIT 1", [canonicalTitleId]);
      const row = rows[0];
      return row
        ? {
          titleId: row.title_id,
          provider: row.provider_id,
          providerSeriesId: row.provider_series_id,
          details: parseJsonColumn(row.details_json, {}),
          updatedAt: row.updated_at.toISOString()
        }
        : null;
    },
    async setRavenMetadataMatch(titleId, value) {
      const canonicalTitleId = await resolveMysqlRavenTitleId(titleId);
      await pool.query(`
        INSERT INTO raven_metadata_matches (title_id, provider_id, provider_series_id, details_json, updated_at)
        VALUES (?, ?, ?, ?, NOW())
        ON DUPLICATE KEY UPDATE
          provider_id = VALUES(provider_id),
          provider_series_id = VALUES(provider_series_id),
          details_json = VALUES(details_json),
          updated_at = NOW()
      `, [
        canonicalTitleId,
        value.provider || "",
        value.providerSeriesId || "",
        JSON.stringify(value.details || {})
      ]);
      return this.getRavenMetadataMatch(canonicalTitleId);
    },
    async listJobs(filters = {}) {
      const params = [];
      const clauses = [];
      if (filters.ownerService) {
        clauses.push("owner_service = ?");
        params.push(filters.ownerService);
      }
      if (filters.kind) {
        clauses.push("job_kind = ?");
        params.push(filters.kind);
      }
      if (filters.status) {
        clauses.push("status_name = ?");
        params.push(filters.status);
      }
      const whereSql = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      const [rows] = await pool.query(
        `SELECT * FROM vault_jobs${whereSql} ORDER BY updated_at DESC, created_at DESC`,
        params
      );
      return rows.map(toVaultJob);
    },
    async getJob(jobId) {
      const [rows] = await pool.query("SELECT * FROM vault_jobs WHERE job_id = ? LIMIT 1", [jobId]);
      return rows[0] ? toVaultJob(rows[0]) : null;
    },
    async upsertJob(job) {
      const normalized = normalizeVaultJob(job);
      await pool.query(`
        INSERT INTO vault_jobs (
          job_id, job_kind, owner_service, status_name, label_text, requested_by, payload_json, result_json,
          created_at, started_at, finished_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          job_kind = VALUES(job_kind),
          owner_service = VALUES(owner_service),
          status_name = VALUES(status_name),
          label_text = VALUES(label_text),
          requested_by = VALUES(requested_by),
          payload_json = VALUES(payload_json),
          result_json = VALUES(result_json),
          created_at = VALUES(created_at),
          started_at = VALUES(started_at),
          finished_at = VALUES(finished_at),
          updated_at = VALUES(updated_at)
      `, [
        normalized.jobId,
        normalized.kind,
        normalized.ownerService,
        normalized.status,
        normalized.label || null,
        normalized.requestedBy || null,
        JSON.stringify(normalized.payload || {}),
        JSON.stringify(normalized.result || {}),
        toMysqlDateTime(normalized.createdAt, toMysqlDateTime(nowIso())),
        toMysqlDateTime(normalized.startedAt),
        toMysqlDateTime(normalized.finishedAt),
        toMysqlDateTime(normalized.updatedAt, toMysqlDateTime(nowIso()))
      ]);
      return this.getJob(normalized.jobId);
    },
    async listJobTasks(filters = {}) {
      const params = [];
      const clauses = [];
      if (filters.jobId) {
        clauses.push("job_id = ?");
        params.push(filters.jobId);
      }
      if (filters.status) {
        clauses.push("status_name = ?");
        params.push(filters.status);
      }
      const whereSql = clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "";
      const [rows] = await pool.query(
        `SELECT * FROM vault_job_tasks${whereSql} ORDER BY sort_order ASC, updated_at ASC, created_at ASC`,
        params
      );
      return rows.map(toVaultJobTask);
    },
    async upsertJobTask(jobId, task) {
      const normalized = normalizeVaultJobTask(jobId, task);
      await pool.query(`
        INSERT INTO vault_job_tasks (
          task_id, job_id, task_key, label_text, status_name, message_text, percent_value, sort_order,
          payload_json, result_json, created_at, started_at, finished_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON DUPLICATE KEY UPDATE
          job_id = VALUES(job_id),
          task_key = VALUES(task_key),
          label_text = VALUES(label_text),
          status_name = VALUES(status_name),
          message_text = VALUES(message_text),
          percent_value = VALUES(percent_value),
          sort_order = VALUES(sort_order),
          payload_json = VALUES(payload_json),
          result_json = VALUES(result_json),
          created_at = VALUES(created_at),
          started_at = VALUES(started_at),
          finished_at = VALUES(finished_at),
          updated_at = VALUES(updated_at)
      `, [
        normalized.taskId,
        normalized.jobId,
        normalized.taskKey || null,
        normalized.label || null,
        normalized.status,
        normalized.message || null,
        normalized.percent,
        normalized.sortOrder,
        JSON.stringify(normalized.payload || {}),
        JSON.stringify(normalized.result || {}),
        toMysqlDateTime(normalized.createdAt, toMysqlDateTime(nowIso())),
        toMysqlDateTime(normalized.startedAt),
        toMysqlDateTime(normalized.finishedAt),
        toMysqlDateTime(normalized.updatedAt, toMysqlDateTime(nowIso()))
      ]);
      const [rows] = await pool.query("SELECT * FROM vault_job_tasks WHERE task_id = ? LIMIT 1", [normalized.taskId]);
      return rows[0] ? toVaultJobTask(rows[0]) : null;
    }
  };
};

export const createStore = (config = {}) => createCachedStore(config.driver === "mysql" ? createMysqlStore(config) : createMemoryStore(config));
