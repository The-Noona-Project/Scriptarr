import {
  DOWNLOAD_ALL_ALLOWED_KEYS,
  DOWNLOAD_ALL_PATTERN,
  DOWNLOAD_ALL_TOKEN_PATTERN,
  DOWNLOAD_ALL_TYPE_ALIASES
} from "./constants.mjs";

const normalizeString = (value) => typeof value === "string" ? value.trim() : "";
const toCount = (value, fallback = 0) => {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export const isDownloadAllHelpRequest = (content) => {
  const trimmed = normalizeString(content);
  const commandMatch = trimmed.match(DOWNLOAD_ALL_PATTERN);
  if (!commandMatch) {
    return false;
  }

  const remainder = normalizeString(trimmed.slice(commandMatch[0].length)).toLowerCase();
  return ["help", "--help", "-h", "?"].includes(remainder);
};

const normalizeBoolean = (value) => {
  const normalized = normalizeString(value).toLowerCase();
  if (!normalized) {
    return null;
  }
  if (["true", "yes", "1", "on"].includes(normalized)) {
    return true;
  }
  if (["false", "no", "0", "off"].includes(normalized)) {
    return false;
  }
  return null;
};

const normalizeTitleGroup = (value) => {
  const normalized = normalizeString(value).toLowerCase();
  if (normalized === "all") {
    return "all";
  }
  return /^[a-z]$/.test(normalized) ? normalized : "";
};

const normalizeGroupSize = (value) => {
  const normalized = Number.parseInt(normalizeString(value), 10);
  if (!Number.isFinite(normalized)) {
    return 1;
  }
  return Math.min(25, Math.max(1, normalized));
};

const parseDownloadAllTokens = (raw) => {
  const parsed = new Map();
  const invalidSegments = [];
  let cursor = 0;

  for (const match of raw.matchAll(DOWNLOAD_ALL_TOKEN_PATTERN)) {
    const gap = raw.slice(cursor, match.index).trim();
    if (gap) {
      invalidSegments.push(gap);
    }
    cursor = match.index + match[0].length;

    const [, rawKey, doubleQuoted, singleQuoted, bare] = match;
    parsed.set(rawKey.toLowerCase(), normalizeString(doubleQuoted ?? singleQuoted ?? bare ?? ""));
  }

  const trailing = raw.slice(cursor).trim();
  if (trailing) {
    invalidSegments.push(trailing);
  }

  return {parsed, invalidSegments};
};

export const parseDownloadAllCommand = (content) => {
  const trimmed = normalizeString(content);
  const commandMatch = trimmed.match(DOWNLOAD_ALL_PATTERN);
  if (!commandMatch) {
    return {matched: false, valid: false, errors: []};
  }

  const remainder = trimmed.slice(commandMatch[0].length).trim();
  const {parsed, invalidSegments} = parseDownloadAllTokens(remainder);
  const errors = [];
  const unknownKeys = [...parsed.keys()].filter((key) => !DOWNLOAD_ALL_ALLOWED_KEYS.has(key));
  if (unknownKeys.length > 0) {
    errors.push(`Unknown fields: ${unknownKeys.join(", ")}`);
  }
  if (invalidSegments.length > 0) {
    errors.push(`Could not parse: ${invalidSegments.join(" | ")}`);
  }

  const type = DOWNLOAD_ALL_TYPE_ALIASES.get(normalizeString(parsed.get("type")).toLowerCase()) ?? null;
  if (!type) {
    errors.push("type must be one of: manga, manhwa, manhua, oel, all.");
  }
  const nsfw = normalizeBoolean(parsed.get("nsfw"));
  if (nsfw == null) {
    errors.push("nsfw must be true or false.");
  }
  const titlePrefix = normalizeTitleGroup(parsed.get("titlegroup"));
  if (!titlePrefix) {
    errors.push("titlegroup must be one letter a-z or all.");
  }
  const groupsize = normalizeGroupSize(parsed.get("groupsize"));
  const titleLimit = parsed.has("titlelimit") ? Number(parsed.get("titlelimit")) : undefined;
  if (titleLimit !== undefined && (!/^[1-9][0-9]*$/.test(parsed.get("titlelimit")) || !Number.isInteger(titleLimit) || titleLimit > 2147483647)) {
    errors.push("titlelimit must be a positive integer up to 2147483647.");
  }
  if (parsed.has("groupsize") && String(groupsize) !== normalizeString(parsed.get("groupsize"))) {
    errors.push("groupsize must be a whole number from 1 to 25.");
  }

  return {
    matched: true,
    valid: errors.length === 0,
    filters: type && nsfw != null && titlePrefix ? {type, nsfw, titlePrefix, batchesPerApproval: groupsize, ...(titleLimit !== undefined ? {titleLimit} : {})} : undefined,
    errors
  };
};

export const formatDownloadAllUsage = (errors = []) => {
  const lines = [
    "Use `/downloadall run type:manga nsfw:false titlegroup:a` in a DM with Noona.",
    "Use `type:all` or `titlegroup:all` for an async mega run that pauses after each batch.",
    "Manage mega runs with `/downloadall status runid:<id>`, `/downloadall continue runid:<id>`, or `/downloadall cancel runid:<id>`.",
    "Add `groupsize:5` to run five batch groups one at a time before Scriptarr pauses for approval.",
    "Add `titlelimit:30` to select up to 30 titles needing work per type/letter batch; groupsize does not limit titles.",
    "Use `/downloadall help` to show this guide again.",
    "Legacy fallback: `downloadall type:manga nsfw:false titlegroup:a`.",
    "Supported `type` values: manga, manhwa, manhua, oel, all.",
    "`nsfw` accepts true/false, yes/no, or 1/0.",
    "`titlegroup` is the title prefix Scriptarr should match: a-z or all."
  ];
  if (errors.length > 0) {
    lines.push("", `Problems: ${errors.join(" ")}`);
  }
  return lines.join("\n");
};

const formatTitleSection = (label, titles) => {
  const normalized = Array.isArray(titles)
    ? titles.map((entry) => normalizeString(entry)).filter(Boolean).slice(0, 10)
    : [];
  if (!normalized.length) {
    return null;
  }
  return `${label}:\n${normalized.map((title) => `- ${title}`).join("\n")}`;
};

export const formatBulkQueueSummary = (result = {}) => {
  const filters = result?.filters && typeof result.filters === "object" ? result.filters : {};
  const lines = [
    "Scriptarr bulk queue finished.",
    `Status: ${normalizeString(result?.status) || "unknown"}`,
    `Message: ${normalizeString(result?.message) || "No summary returned."}`,
    `Filters: type=${normalizeString(filters.type) || "unknown"}, nsfw=${String(filters.nsfw)}, titlegroup=${normalizeString(filters.titlePrefix) || "unknown"}`,
    `Pages scanned: ${Number.parseInt(String(result?.pagesScanned || 0), 10) || 0}`,
    `Matched: ${Number.parseInt(String(result?.matchedCount || 0), 10) || 0}`,
    `Queued: ${Number.parseInt(String(result?.queuedCount || 0), 10) || 0}`,
    `Append updates: ${Number.parseInt(String(result?.appendedCount || 0), 10) || 0}`,
    `Skipped active: ${Number.parseInt(String(result?.skippedActiveCount || 0), 10) || 0}`,
    `Skipped completed: ${Number.parseInt(String(result?.skippedCompletedCount || 0), 10) || 0}`,
    `Skipped already current: ${Number.parseInt(String(result?.skippedCurrentCount || 0), 10) || 0}`,
    `Skipped adult content: ${Number.parseInt(String(result?.skippedAdultContentCount || 0), 10) || 0}`,
    `Skipped no metadata: ${Number.parseInt(String(result?.skippedNoMetadataCount || 0), 10) || 0}`,
    `Skipped ambiguous metadata: ${Number.parseInt(String(result?.skippedAmbiguousMetadataCount || 0), 10) || 0}`,
    `Invalid source rows: ${Number.parseInt(String(result?.invalidSourceCount || 0), 10) || 0}`,
    `Failed: ${Number.parseInt(String(result?.failedCount || 0), 10) || 0}`
  ];

  return [
    lines.join("\n"),
    formatTitleSection("Queued titles (first 10)", result?.queuedTitles),
    formatTitleSection("Append updates (first 10)", result?.appendedTitles),
    formatTitleSection("Skipped active titles (first 10)", result?.skippedActiveTitles),
    formatTitleSection("Skipped completed titles (first 10)", result?.skippedCompletedTitles),
    formatTitleSection("Skipped already-current titles (first 10)", result?.skippedCurrentTitles),
    formatTitleSection("Skipped adult content titles (first 10)", result?.skippedAdultContentTitles),
    formatTitleSection("Skipped no metadata titles (first 10)", result?.skippedNoMetadataTitles),
    formatTitleSection("Skipped ambiguous metadata titles (first 10)", result?.skippedAmbiguousMetadataTitles),
    formatTitleSection("Failed titles (first 10)", result?.failedTitles)
  ].filter(Boolean).join("\n\n");
};

/** Resolve visible bulk failures from scoped durable batch evidence and summary counts.
 * @param {object} result Brokered run or notification payload.
 * @returns {{failedTitles: number, unresolvedPlans: number, pauseReason: string}} Displayed attention state.
 */
export const resolveBulkRunAttention = (result = {}) => {
  const counts = result.counts || {}, summary = result.summary || {};
  const batches = Array.isArray(result.batches) ? result.batches : [];
  const failedIds = new Set(batches.flatMap((batch) => [
    ...(Array.isArray(batch.result?.failedTaskIds) ? batch.result.failedTaskIds : []),
    ...Object.entries(batch.result?.observedStatuses || {}).filter(([, status]) => status === "failed").map(([id]) => id)
  ]));
  const unresolvedIds = new Set(batches.flatMap((batch) => Array.isArray(batch.result?.unresolvedPlanIds) ? batch.result.unresolvedPlanIds : []));
  const failedTitles = Math.max(toCount(summary.failedTitles ?? counts.failedTitleTaskCount ?? result.failedTitleTaskCount, 0), failedIds.size);
  const unresolvedPlans = Math.max(toCount(summary.unresolvedPlans ?? counts.unresolvedPlanCount ?? result.unresolvedPlanCount
    ?? counts.failedCount ?? result.failedCount, 0), unresolvedIds.size);
  const staleTitles = toCount(summary.staleTitles ?? counts.staleTitleTaskCount ?? result.staleTitleTaskCount, 0);
  const pauseReason = normalizeString(result.pauseReason || summary.pauseReason) || [
    unresolvedPlans ? `${unresolvedPlans} title plan(s) could not be prepared` : "",
    failedTitles ? `${failedTitles} title task(s) failed` : "",
    staleTitles ? `${staleTitles} title task(s) stalled` : ""
  ].filter(Boolean).join("; ");
  return {failedTitles, unresolvedPlans, pauseReason};
};

export const formatBulkRunSummary = (result = {}) => {
  const filters = result?.filters && typeof result.filters === "object" ? result.filters : {};
  const counts = result?.counts && typeof result.counts === "object" ? result.counts : {};
  const runId = normalizeString(result?.runId || result?.id);
  const currentBatch = result?.currentBatch && typeof result.currentBatch === "object" ? result.currentBatch : null;
  const status = normalizeString(result?.status) || "unknown";
  const batchesPerApproval = toCount(filters.batchesPerApproval || result?.batchesPerApproval, 1);
  const completedBatches = toCount(counts.completedBatches ?? result?.completedBatches, 0);
  const remainingBatches = toCount(counts.remainingBatches ?? result?.remainingBatches, 0);
  const queued = toCount(counts.queuedCount ?? result?.queuedCount, 0);
  const appended = toCount(counts.appendedCount ?? result?.appendedCount, 0);
  const completedTitles = toCount(counts.completedTitleTaskCount ?? result?.completedTitleTaskCount, 0);
  const skippedCompleted = toCount(counts.skippedCompletedCount ?? result?.skippedCompletedCount, 0);
  const skippedCurrent = toCount(counts.skippedCurrentCount ?? result?.skippedCurrentCount, 0);
  const skippedActive = toCount(counts.skippedActiveCount ?? result?.skippedActiveCount, 0);
  const skippedAdult = toCount(counts.skippedAdultContentCount ?? result?.skippedAdultContentCount, 0);
  const skippedNoMetadata = toCount(counts.skippedNoMetadataCount ?? result?.skippedNoMetadataCount, 0);
  const skippedAmbiguous = toCount(counts.skippedAmbiguousMetadataCount ?? result?.skippedAmbiguousMetadataCount, 0);
  const invalidSource = toCount(counts.invalidSourceCount ?? result?.invalidSourceCount, 0);
  const {failedTitles, unresolvedPlans, pauseReason} = resolveBulkRunAttention(result);
  const staleTitles = toCount(counts.staleTitleTaskCount ?? result?.staleTitleTaskCount, 0);
  const lines = [
    `Scriptarr downloadall ${status}.`,
    `Run ID: ${runId || "unknown"}`,
    `Message: ${normalizeString(result?.message) || "No summary returned."}`,
    "",
    "Scope",
    "- Provider: weebcentral",
    `- Type: ${normalizeString(filters.type) || "unknown"}`,
    `- NSFW: ${String(filters.nsfw)}`,
    `- Title group: ${normalizeString(filters.titlePrefix || filters.titlegroup) || "unknown"}`,
    `- Batch window: ${batchesPerApproval}`,
    ...(filters.titleLimit ? [`- Title limit: ${filters.titleLimit} per type/letter batch`, `- Selected: ${toCount(counts.selectedCount ?? result.selectedCount, 0)}`, `- Deferred by limit: ${toCount(counts.deferredByLimitCount ?? result.deferredByLimitCount, 0)}`] : []),
    "",
    "Progress",
    `- Batches: ${completedBatches} done / ${remainingBatches} remaining`,
    `- Title tasks completed: ${completedTitles}`,
    `- Queued titles: ${queued}`,
    `- Active titles: ${toCount(counts.runningTitleTaskCount, 0)}`,
    ...(counts.pipelineCounts ? [
      `- Downloading: ${toCount(counts.pipelineCounts.downloading, 0)}`,
      `- Waiting for conversion: ${toCount(counts.pipelineCounts["awaiting-conversion"], 0)}`,
      `- Converting: ${toCount(counts.pipelineCounts.converting, 0)} · Verifying: ${toCount(counts.pipelineCounts.verifying, 0)}`,
      ...(toCount(counts.pipelineCounts["legacy-processing"], 0) ? [`- Earlier task format (stage unavailable): ${toCount(counts.pipelineCounts["legacy-processing"], 0)}`] : [])
    ] : []),
    ...(toCount(counts.deferredTitleTaskCount, 0)>0?[status.toLowerCase()==="running"?"- Other approved titles are continuing; held failures remain incomplete.":"- Held failures still require recovery before this run can complete."]:[]),
    `- Append updates: ${appended}`,
    "",
    "Skipped",
    `- Completed titles: ${skippedCompleted}`,
    `- Already current: ${skippedCurrent}`,
    `- Already active: ${skippedActive}`,
    `- Adult or unverified content: ${skippedAdult}`,
    `- No metadata match: ${skippedNoMetadata}`,
    `- Ambiguous metadata: ${skippedAmbiguous}`,
    `- Unavailable source: ${toCount(counts.skippedUnavailableCount, 0)}`,
    `- Invalid source rows: ${invalidSource}`,
    "",
    "Needs attention",
    `- Unresolved title plans: ${unresolvedPlans}`,
    `- Failed title tasks: ${failedTitles}`,
    `- Held source failures: ${toCount(counts.deferredTitleTaskCount, 0)} (included in failed)`,
    `- Stale title tasks: ${staleTitles}`,
    ...(Array.isArray(result?.summary?.completionProblems) ? result.summary.completionProblems : Array.isArray(result?.completionProblems) ? result.completionProblems : [])
      .slice(0, 3).map(problem => `- ${String(problem.titleName || "Title").slice(0, 60)}: ${String(problem.message || "Chapter repair required.").slice(0, 180)}`.replace(/[@*_~`<>]/g, ""))
  ];
  if (currentBatch) {
    lines.push(
      "",
      `Current batch: type=${normalizeString(currentBatch.type) || "unknown"}, titlegroup=${normalizeString(currentBatch.titlePrefix || currentBatch.titlegroup) || "unknown"}`
    );
  }
  if (status.toLowerCase() === "paused") {
    lines.push(
      "",
      ...(pauseReason ? [`Pause reason: ${pauseReason}.`] : []),
      result.requiresApproval === false
        ? `Downloads will resume automatically when protected connectivity is stable. To stop this run, use /downloadall cancel runid:${runId || "<id>"}.`
        : `Next: react ✅ to continue the next ${batchesPerApproval} batch(es), react ❌ to cancel, or use /downloadall continue runid:${runId || "<id>"}.`
    );
  }
  const content = lines.join("\n");
  return content.length <= 2000 ? content : `${content.slice(0, 1900)}\n… Open the admin queue for full chapter diagnostics.`;
};

const resolveBulkQueueFailure = (result) => {
  if (!result || typeof result !== "object" || result.ok !== false) {
    return "";
  }
  return normalizeString(result.payload?.error)
    || normalizeString(result.payload?.message)
    || `The service returned ${normalizeString(result.status, "an error")}.`;
};

export const resolveDownloadAllAccess = ({
  settings = {},
  requestedBy = "",
  requireDm = false,
  isDirectMessage = true
} = {}) => {
  const commandSettings = settings?.commands && typeof settings.commands === "object"
    ? settings.commands.downloadall || {}
    : {};
  const superuserId = normalizeString(settings?.superuserId);
  const authorId = normalizeString(requestedBy);

  if (commandSettings.enabled === false) {
    return {
      allowed: false,
      reason: "disabled",
      message: "The Scriptarr downloadall command is currently disabled."
    };
  }

  if (requireDm && !isDirectMessage) {
    return {
      allowed: false,
      reason: "dm",
      message: "This command only works in a direct message with Noona."
    };
  }

  if (!superuserId || authorId !== superuserId) {
    return {
      allowed: false,
      reason: "owner",
      message: "This command is restricted to the configured Scriptarr owner."
    };
  }

  return {
    allowed: true,
    commandSettings,
    superuserId
  };
};

export const executeDownloadAll = async ({
  getSettings,
  sage,
  logger,
  onRuntimeEvent,
  requestedBy,
  requestId,
  filters,
  source = "unknown"
} = {}) => {
  const settings = typeof getSettings === "function" ? (getSettings() || {}) : {};
  const access = resolveDownloadAllAccess({
    settings,
    requestedBy,
    requireDm: false,
    isDirectMessage: true
  });
  if (!access.allowed) {
    const error = new Error(access.message);
    error.code = access.reason;
    throw error;
  }

  logger?.info?.("Portal downloadall started.", {
    requestedBy: normalizeString(requestedBy),
    filters,
    source
  });
  onRuntimeEvent?.({
    type: "downloadall-handled",
    source,
    requestedBy: normalizeString(requestedBy),
    filters,
    status: "started"
  });

  try {
    const {autoAdvance, ...selection} = filters || {};
    const payload = {
      providerId: "weebcentral",
      ...selection,
      groupsize: filters?.batchesPerApproval,
      ...(autoAdvance === true ? {autoAdvance: true} : {}),
      requestedBy: normalizeString(requestedBy),
      ...(requestId ? {requestId} : {})
    };
    const result = await sage.createBulkRun(payload);
    const failure = resolveBulkQueueFailure(result);
    if (failure) {
      throw new Error(failure);
    }
    logger?.info?.("Portal downloadall completed.", {
      requestedBy: normalizeString(requestedBy),
      status: result?.payload?.status || result?.status || "unknown",
      source
    });
    onRuntimeEvent?.({
      type: "downloadall-handled",
      source,
      requestedBy: normalizeString(requestedBy),
      filters,
      status: "completed"
    });
    return result;
  } catch (error) {
    logger?.warn?.("Portal downloadall failed.", {
      requestedBy: normalizeString(requestedBy),
      source,
      error: error?.message || String(error)
    });
    onRuntimeEvent?.({
      type: "downloadall-error",
      source,
      requestedBy: normalizeString(requestedBy),
      filters,
      message: error?.message || String(error)
    });
    throw error;
  }
};

export const executeDownloadAllRunAction = async ({
  getSettings,
  sage,
  requestedBy,
  requestId,
  runId,
  action = "status"
} = {}) => {
  const settings = typeof getSettings === "function" ? (getSettings() || {}) : {};
  const access = resolveDownloadAllAccess({
    settings,
    requestedBy,
    requireDm: false,
    isDirectMessage: true
  });
  if (!access.allowed) {
    const error = new Error(access.message);
    error.code = access.reason;
    throw error;
  }

  const normalizedRunId = normalizeString(runId);
  if (!normalizedRunId) {
    throw new Error("runid is required.");
  }

  if (action === "continue" || action === "resume") {
    return sage.continueBulkRun(normalizedRunId, {requestedBy: normalizeString(requestedBy), ...(requestId ? {requestId} : {})});
  }
  if (action === "cancel") {
    return sage.cancelBulkRun(normalizedRunId, {requestedBy: normalizeString(requestedBy), ...(requestId ? {requestId} : {})});
  }
  return sage.getBulkRunStatus(normalizedRunId);
};

export default {
  executeDownloadAll,
  executeDownloadAllRunAction,
  formatBulkQueueSummary,
  formatBulkRunSummary,
  formatDownloadAllUsage,
  isDownloadAllHelpRequest,
  parseDownloadAllCommand,
  resolveDownloadAllAccess
};
