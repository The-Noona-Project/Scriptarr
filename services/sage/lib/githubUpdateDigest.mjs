/**
 * @file GitHub commit digest creation for Noona Discord update posts.
 */
import {sageFetch as fetch} from "./httpTransport.mjs";

export const GITHUB_UPDATE_DIGEST_SETTING_KEY = "portal.githubUpdateDigest";

export const GITHUB_UPDATE_REPOSITORY = Object.freeze({
  owner: "The-Noona-Project",
  repo: "Scriptarr"
});

const MAX_COMMITS_PER_DIGEST = 8;
const SUMMARY_RETRY_MS = 5 * 60 * 1000;

const normalizeString = (value, fallback = "") => {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || fallback;
};
const normalizeArray = (value) => Array.isArray(value) ? value : [];
const normalizeObject = (value, fallback = null) => value && typeof value === "object" && !Array.isArray(value) ? value : fallback;
const nowIso = () => new Date().toISOString();

/** Describe announcement recovery without exposing provider errors or drafts.
 * @param {object} state Durable digest state.
 * @param {number} now Current time.
 * @returns {object} Observational retry status.
 */
export const githubAnnouncementStatus = (state = {}, now = Date.now()) => {
  const news = state.news;
  if (news) {
    const next = news.lease?.until || news.nextRetryAt;
    return {status: news.draft?.deliveryError ? "blocked" : news.draft?.phase || (news.reason ? "blocked" : news.status || "current"),
      verifiedRanges: news.releases?.length || 0, lastReceipt: state.latestPosted?.messageId, discovered: news.discovered,
      reason: news.reason || news.draft?.deliveryError || "", nextRetryAt: next || news.draft?.nextRetryAt,
      retryDue: !!next && Date.parse(next) <= now, lastCheckedAt: state.lastCheckedAt,
      postedAt: state.lastPostedAt, incident: news.incident?.status, staffDelivery: news.incident?.deliveryError};
  }
  const pending = state.pending;
  if (pending?.status !== "pending-summary") return {status: pending?.status || "current", retryDue: false};
  const legacyRetry = Date.parse(pending.updatedAt || pending.createdAt || "") + SUMMARY_RETRY_MS;
  const deadline = Date.parse(pending.nextRetryAt || "");
  const nextRetry = Number.isFinite(deadline) ? deadline : Number.isFinite(legacyRetry) ? legacyRetry : now;
  const reason = /rejected: ([a-z-]+)/.exec(pending.error || "")?.[1] || "provider-unavailable";
  return {status: "pending-summary", reason, retryCount: Number(pending.retryCount) || 0,
    nextRetryAt: new Date(nextRetry).toISOString(), retryDue: nextRetry <= now};
};

const shortSha = (value) => normalizeString(value).slice(0, 12);

const updateNotificationId = (sha) => `update:${shortSha(sha)}`;

const FALLBACK_SUMMARY_PATTERNS = Object.freeze([
  /read-only fallback mode/i,
  /currently off/i,
  /api key (has not been set|is not configured)/i,
  /configured for openai, but the api key/i,
  /add an openai api key or switch to localai/i,
  /\b(localai|openai|oracle|ai provider)\b.*\b(unavailable|disabled|not configured|quiet|off)\b/i,
  /\b(unavailable|disabled|not configured|quiet|off)\b.*\b(localai|openai|oracle|ai provider)\b/i
]);

const INTERNAL_CODENAME_PATTERNS = Object.freeze([
  /\b(?:Moon|Raven|Sage|Vault|Portal|Warden|Oracle|LocalAI)\b/
]);

const RAW_UPDATE_COPY_PATTERNS = Object.freeze([
  /^\s*(?:\d+[\.)]\s*)?[a-f0-9]{7,40}\s+.+$/im,
  /^\s*(?:#{1,6}\s*)?\*\*[^*\n]*(?:scriptarr|update|exciting|new)[^*\n]*\*\*/im,
  /\([^)]+,\s*20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}/i,
  /\[\s*\d+\s*\/\s*\d+\s*chars?\s*\]/i,
  /^compare:\s*https?:\/\//im,
  /```/,
  /\p{Extended_Pictographic}/u,
  /\blong live noona\b/i,
  /^\s*to use the new\b/im,
  /^\s*\d+[\.)]\s+(?:install|set|run|open|click|use)\b/im,
  /\b(let me know if you have any questions|feel free to (?:reach out|ask)|ask me anything|hope this helps)\b/i,
  /^\s*(?:updates?|changes?|release notes?):\s*$/im
]);

const hasSummarySection = (summary, label) =>
  new RegExp(`\\*\\*\\s*${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:?\\s*\\*\\*`, "i").test(summary);

/**
 * Validate whether an Oracle reply is a real Noona update summary rather than
 * degraded provider copy or raw metadata that should stay queued for retry.
 *
 * @param {string} summary
 * @param {Record<string, unknown>} payload
 * @returns {{ok: boolean, reason: string}}
 */
export const validateGithubUpdateSummary = (summary, payload = {}) => {
  const normalized = normalizeString(summary);
  if (!normalized || payload?.degraded === true || payload?.disabled === true) {
    return {ok: false, reason: payload?.degraded === true || payload?.disabled === true ? "degraded-provider" : "missing-sections"};
  }
  if (!hasSummarySection(normalized, "What changed")) {
    return {ok: false, reason: "missing-sections"};
  }
  if ((normalized.match(/^\s*[-*•]\s+/gm) || []).length > 3) return {ok: false, reason: "too-many-bullets"};
  if (FALLBACK_SUMMARY_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return {ok: false, reason: "degraded-provider"};
  }
  if (INTERNAL_CODENAME_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return {ok: false, reason: "internal-codenames"};
  }
  if (RAW_UPDATE_COPY_PATTERNS.some((pattern) => pattern.test(normalized))) {
    const reason = /\p{Extended_Pictographic}/u.test(normalized) || /^\s*(?:#{1,6}\s*)?\*\*[^*\n]*(?:scriptarr|update|exciting|new)[^*\n]*\*\*/im.test(normalized)
      ? "headline-or-emoji"
      : /\b(let me know if you have any questions|feel free to (?:reach out|ask)|ask me anything|hope this helps)\b/i.test(normalized)
        ? "generic-closer"
        : "raw-metadata";
    return {ok: false, reason};
  }
  return {ok: true, reason: ""};
};

/**
 * Decide whether an Oracle reply is a real Noona update summary.
 *
 * @param {string} summary
 * @param {Record<string, unknown>} payload
 * @returns {boolean}
 */
export const isUsableGithubUpdateSummary = (summary, payload = {}) => {
  return validateGithubUpdateSummary(summary, payload).ok;
};

/**
 * Normalize the durable update digest setting stored in Vault.
 *
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
export const normalizeGithubUpdateDigestState = (value = {}) => {
  const source = normalizeObject(value, {}) || {};
  return {
    ...(source.news ? {news: source.news, revision: source.revision} : {}),
    key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
    repository: {
      owner: normalizeString(source.repository?.owner, GITHUB_UPDATE_REPOSITORY.owner),
      repo: normalizeString(source.repository?.repo, GITHUB_UPDATE_REPOSITORY.repo),
      branch: normalizeString(source.repository?.branch)
    },
    lastCheckedAt: normalizeString(source.lastCheckedAt),
    lastSeenSha: normalizeString(source.lastSeenSha),
    lastBaselineSha: normalizeString(source.lastBaselineSha),
    lastPostedSha: normalizeString(source.lastPostedSha),
    lastPostedAt: normalizeString(source.lastPostedAt),
    pending: normalizeObject(source.pending, null),
    latestPosted: normalizeObject(source.latestPosted, null),
    latestSkipped: normalizeObject(source.latestSkipped, null),
    updatedAt: normalizeString(source.updatedAt)
  };
};

/**
 * Build the next digest state when an operator skips a pending range without
 * posting it, preserving the latest SHA as the future comparison baseline.
 *
 * @param {Record<string, unknown>} value
 * @param {{reason?: string, skippedAt?: string}} [options]
 * @returns {{state: Record<string, unknown>, skipped: Record<string, unknown> | null}}
 */
export const buildSkippedGithubUpdateDigestState = (value = {}, {reason = "future-only", skippedAt = nowIso()} = {}) => {
  const state = normalizeGithubUpdateDigestState(value);
  const pending = normalizeObject(state.pending, null);
  if (!pending) {
    return {state, skipped: null};
  }
  const skipped = {
    ...pending,
    status: "skipped",
    skipReason: normalizeString(reason, "future-only"),
    skippedAt,
    updatedAt: skippedAt
  };
  const latestSha = normalizeString(pending.latestFullSha, normalizeString(pending.latestSha));
  return {
    skipped,
    state: normalizeGithubUpdateDigestState({
      ...state,
      lastBaselineSha: latestSha || state.lastBaselineSha || state.lastPostedSha || state.lastSeenSha,
      latestSkipped: skipped,
      pending: null,
      updatedAt: skippedAt
    })
  };
};

const readDigestState = async (vaultClient) =>
  normalizeGithubUpdateDigestState((await vaultClient.getSetting(GITHUB_UPDATE_DIGEST_SETTING_KEY))?.value);

const writeDigestState = async (vaultClient, state) =>
  vaultClient.setSetting(GITHUB_UPDATE_DIGEST_SETTING_KEY, {
    ...normalizeGithubUpdateDigestState(state),
    key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
    updatedAt: nowIso()
  });

/** Fetch one GitHub API page while preserving rate limit hints. */
export const fetchGithubJson = async ({fetchImpl, token, path}) => {
  const response = await fetchImpl(`https://api.github.com${path}`, {
    headers: {
      "Accept": "application/vnd.github+json",
      "User-Agent": "Scriptarr-Sage",
      ...(token ? {"Authorization": `Bearer ${token}`} : {})
    },
    signal: AbortSignal.timeout(10000)
  });
  const text = await response.text();
  let payload;
  try {payload = text ? JSON.parse(text) : null;} catch (error) {if (response.ok) throw error;}
  if (!response.ok) {
    const message = normalizeString(payload?.message, `GitHub returned ${response.status}.`);
    const error = new Error(message);
    const header = name => response.headers?.get?.(name);
    const retry = header("retry-after");
    const after = Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
    const reset = header("x-ratelimit-remaining") === "0" ? Number(header("x-ratelimit-reset")) * 1000 - Date.now() : 0;
    error.retryAfterMs = Math.max(0, after || 0, reset || 0);
    error.status = response.status;
    throw error;
  }
  return payload;
};

const toCommitDigestRow = (entry = {}) => {
  const fullSha = normalizeString(entry.sha);
  const commit = normalizeObject(entry.commit, {}) || {};
  const author = normalizeObject(commit.author, {}) || {};
  const githubAuthor = normalizeObject(entry.author, {}) || {};
  const title = normalizeString(commit.message).split(/\r?\n/g)[0]?.trim() || "Untitled commit";
  return {
    sha: shortSha(fullSha),
    fullSha,
    title: title.slice(0, 180),
    author: normalizeString(githubAuthor.login, normalizeString(author.name, "Unknown")),
    date: normalizeString(author.date),
    url: normalizeString(entry.html_url)
  };
};

const fetchDefaultBranch = async ({fetchImpl, token}) => {
  const repo = await fetchGithubJson({
    fetchImpl,
    token,
    path: `/repos/${encodeURIComponent(GITHUB_UPDATE_REPOSITORY.owner)}/${encodeURIComponent(GITHUB_UPDATE_REPOSITORY.repo)}`
  });
  return normalizeString(repo.default_branch, "main");
};

const fetchLatestCommit = async ({fetchImpl, token, branch}) => {
  const commits = await fetchGithubJson({
    fetchImpl,
    token,
    path: `/repos/${encodeURIComponent(GITHUB_UPDATE_REPOSITORY.owner)}/${encodeURIComponent(GITHUB_UPDATE_REPOSITORY.repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=1`
  });
  return toCommitDigestRow(normalizeArray(commits)[0]);
};

const fetchCommitsSince = async ({fetchImpl, token, branch, baselineSha}) => {
  const compare = await fetchGithubJson({
    fetchImpl,
    token,
    path: `/repos/${encodeURIComponent(GITHUB_UPDATE_REPOSITORY.owner)}/${encodeURIComponent(GITHUB_UPDATE_REPOSITORY.repo)}/compare/${encodeURIComponent(baselineSha)}...${encodeURIComponent(branch)}`
  });
  const meaningful = normalizeArray(compare.commits).filter(entry => !/^Merge (?:pull request|branch)\b/i.test(normalizeString(entry.commit?.message)));
  const commits = meaningful.slice(-MAX_COMMITS_PER_DIGEST).map(toCommitDigestRow);
  return {
    commits,
    aheadBy: Number.parseInt(String(compare.ahead_by || commits.length), 10) || commits.length,
    compareUrl: normalizeString(compare.html_url),
    truncated: normalizeArray(compare.commits).length > MAX_COMMITS_PER_DIGEST
  };
};

const simplifyCommitTitleForPrompt = (title) =>
  normalizeString(title, "Scriptarr changed")
    .replace(/\s*\([^)]*\)\s*$/g, "")
    .replace(/\s+/g, " ")
    .replace(/\b(Moon|Raven|Sage|Vault|Portal|Warden|Oracle|LocalAI)\b/g, name => ({
      Moon: "website", Raven: "downloads", Sage: "request handling", Vault: "catalogue storage",
      Portal: "Discord bot", Warden: "service updates", Oracle: "AI", LocalAI: "AI"
    })[name])
    .trim()
    .slice(0, 140);

const buildOracleMessage = ({branch, baseSha, compareUrl, commits, truncated}) => [
  "Write only the Discord embed description for a public Scriptarr update post from Noona.",
  "Voice: warm, specific, lightly playful, and practical. No support-ticket closer. No LONG LIVE NOONA sign-off.",
  "Hard format: one short friendly sentence, then **What changed** with 2-3 short bullets. Stay under 130 words.",
  "Describe benefits in completed sentences, not imperative commit titles. Every benefit must come from the supplied change hints; do not reuse unrelated past features.",
  "Do not include a Try it section or tell readers to configure, verify, migrate, clear, or repair anything. These are updates, not tasks for readers.",
  "Do not add a headline, title, emoji, greeting, or celebration line before the friendly sentence.",
  "Use reader/admin outcomes, not implementation chores. If a commit is only docs or plumbing, say the docs/admin area got clearer instead of inventing setup steps.",
  "Do not name internal services. Use site, library, reader, downloads, Discord, updates, AI, or admin settings outcomes.",
  "Do not include raw SHAs, authors, dates, compare links, repository names, numbered commit rows, markdown code fences, character counts, or 'ask me anything' lines.",
  "Do not turn a commit title into a how-to guide unless the title explicitly says a user-facing workflow changed.",
  "The Discord bot renders traceability and links separately, so output only the polished summary body.",
  truncated ? `Note: this digest includes the newest ${MAX_COMMITS_PER_DIGEST} commits from a larger range.` : "",
  "Reader/admin-facing change hints:",
  ...commits.slice(-3).map((commit) => `- ${simplifyCommitTitleForPrompt(commit.title)}`)
].filter(Boolean).join("\n");

const requestOracleSummary = async ({config, serviceJson, branch, baseSha, compareUrl, commits, truncated}) => {
  let correction = "";
  for (let attempt = 0; attempt < 2; attempt++) {
  const result = await serviceJson(config.oracleBaseUrl, "/api/chat", {
    method: "POST",
      timeoutMs: 240000,
    body: {
      message: buildOracleMessage({branch, baseSha, compareUrl, commits, truncated}) + correction,
      context: {
        source: "github-update-check",
        personaStyle: "Noona is warm, playful, specific, and clear. For update summaries, she translates commit titles into useful reader/admin outcomes and never repeats raw commit metadata or support-ticket closers.",
        repository: GITHUB_UPDATE_REPOSITORY,
        branch,
        compareUrl
      }
    }
  });
  const reply = normalizeString(result?.payload?.reply || result?.payload?.text || result?.payload?.summary)
    .replace(/^\s*(?:#{1,4}\s*)?What changed\s*:?\s*$/gim, "**What changed**")
    .replace(/\s*(\*\*What changed:?\*\*)\s*/i, "\n\n$1\n").trim();
  if (!result?.ok) {
    throw new Error(normalizeString(result?.payload?.error, "Oracle did not return an update summary."));
  }
  const validation = validateGithubUpdateSummary(reply, normalizeObject(result?.payload, {}) || {});
  if (!validation.ok) {
    if (attempt === 0 && validation.reason !== "degraded-provider") {
      correction = `\nThe previous draft was rejected (${validation.reason}). Rewrite it; do not repeat the rejected wording.\n`
        + (validation.reason === "internal-codenames" ? "Replace every internal service name with its reader-facing purpose: website, downloads, request handling, catalogue storage, Discord, updates, or AI.\n" : "")
        + "Required layout (replace placeholders with supported facts):\nA short sentence.\n**What changed**\n- First reader benefit.\n- Second reader benefit.";
      continue;
    }
    throw new Error(`Oracle update summary rejected: ${validation.reason}.`);
  }
  return reply.slice(0, 1800);
  }
};

const toPendingDigest = ({
  status,
  branch,
  baseSha,
  latestSha,
  compareUrl,
  commits,
  aheadBy,
  truncated,
  summary = "",
  error = "",
  previousPending = null
}) => {
  const previousAttempts = Number.parseInt(String(previousPending?.retryCount || 0), 10) || 0;
  const createdAt = normalizeString(previousPending?.createdAt, nowIso());
  return {
    id: updateNotificationId(latestSha),
    status,
    repository: `${GITHUB_UPDATE_REPOSITORY.owner}/${GITHUB_UPDATE_REPOSITORY.repo}`,
    branch,
    baseSha: shortSha(baseSha),
    baseFullSha: normalizeString(baseSha),
    latestSha: shortSha(latestSha),
    latestFullSha: normalizeString(latestSha),
    compareUrl,
    commitCount: commits.length,
    aheadBy,
    truncated: Boolean(truncated),
    commits,
    summary,
    error,
    retryCount: error ? previousAttempts + 1 : previousAttempts,
    nextRetryAt: error ? new Date(Date.now() + Math.min(30, 5 * 2 ** Math.min(previousAttempts, 3)) * 60 * 1000).toISOString() : "",
    createdAt,
    updatedAt: nowIso()
  };
};

/**
 * Create the Sage-side GitHub update digest service.
 *
 * @param {{
 *   config: Record<string, unknown>,
 *   vaultClient: {getSetting: Function, setSetting: Function},
 *   serviceJson: Function,
 *   fetchImpl?: typeof fetch,
 *   token?: string,
 *   logger?: {warn?: Function}
 * }} options
 * @returns {{checkForNewCommits: Function, retryPendingSummary: Function}} Serialized discovery and summary recovery.
 */
export const createGithubUpdateDigestService = ({
  config,
  vaultClient,
  serviceJson,
  fetchImpl = fetch,
  token = process.env.SCRIPTARR_GITHUB_TOKEN || process.env.GITHUB_TOKEN || "",
  logger
}) => {
  let inFlight = null;
  const checkForNewCommits = async ({retryOnly = false} = {}) => {
    const checkedAt = nowIso();
    const state = await readDigestState(vaultClient);
    const existingPending = normalizeObject(state.pending, null);
    if (retryOnly && !githubAnnouncementStatus(state).retryDue) return {status: existingPending?.status || "current", retrySkipped: true};
    if (
      existingPending?.status === "ready"
      && normalizeString(existingPending.latestSha)
      && normalizeString(existingPending.summary)
    ) {
      return {
        status: "ready",
        notificationId: existingPending.id,
        commitCount: existingPending.commitCount,
        message: "Existing GitHub update digest is waiting for Discord delivery."
      };
    }
    const branch = retryOnly ? normalizeString(existingPending?.branch, state.repository.branch)
      : await fetchDefaultBranch({fetchImpl, token});
    const baselineSha = normalizeString(
      state.lastBaselineSha,
      normalizeString(
        state.lastPostedSha,
        normalizeString(existingPending?.baseFullSha, normalizeString(existingPending?.baseSha, normalizeString(state.lastSeenSha)))
      )
    );

    if (!baselineSha && !normalizeObject(state.pending, null)) {
      const latest = await fetchLatestCommit({fetchImpl, token, branch});
      await writeDigestState(vaultClient, {
        ...state,
        repository: {
          ...state.repository,
          branch
        },
        lastCheckedAt: checkedAt,
        lastSeenSha: normalizeString(latest.fullSha || latest.sha),
        pending: null
      });
      return {
        status: "initialized",
        repository: `${GITHUB_UPDATE_REPOSITORY.owner}/${GITHUB_UPDATE_REPOSITORY.repo}`,
        branch,
        latestSha: latest.sha,
        message: "Initialized GitHub update baseline."
      };
    }

    let comparison = !retryOnly && baselineSha
      ? await fetchCommitsSince({fetchImpl, token, branch, baselineSha})
      : {
        commits: normalizeArray(state.pending?.commits),
        aheadBy: Number.parseInt(String(state.pending?.aheadBy || state.pending?.commitCount || 0), 10) || 0,
        compareUrl: normalizeString(state.pending?.compareUrl),
        truncated: Boolean(state.pending?.truncated)
      };

    if (!comparison.commits.length && existingPending?.status === "pending-summary" && normalizeArray(existingPending.commits).length) {
      comparison = {
        commits: normalizeArray(existingPending.commits),
        aheadBy: Number.parseInt(String(existingPending.aheadBy || existingPending.commitCount || 0), 10) || 0,
        compareUrl: normalizeString(existingPending.compareUrl),
        truncated: Boolean(existingPending.truncated)
      };
    }

    if (!comparison.commits.length) {
      await writeDigestState(vaultClient, {
        ...state,
        repository: {
          ...state.repository,
          branch
        },
        lastCheckedAt: checkedAt,
        pending: null
      });
      return {
        status: "current",
        repository: `${GITHUB_UPDATE_REPOSITORY.owner}/${GITHUB_UPDATE_REPOSITORY.repo}`,
        branch,
        message: "No unposted GitHub commits found."
      };
    }

    const latestCommit = comparison.commits[comparison.commits.length - 1];
    const latestFullSha = normalizeString(latestCommit.fullSha, latestCommit.sha);
    try {
      const summary = await requestOracleSummary({
        config,
        serviceJson,
        branch,
        baseSha: baselineSha || existingPending?.baseSha,
        compareUrl: comparison.compareUrl,
        commits: comparison.commits,
        truncated: comparison.truncated
      });
      const pending = toPendingDigest({
        status: "ready",
        branch,
        baseSha: baselineSha || existingPending?.baseSha,
        latestSha: latestFullSha,
        compareUrl: comparison.compareUrl,
        commits: comparison.commits,
        aheadBy: comparison.aheadBy,
        truncated: comparison.truncated,
        summary,
        previousPending: existingPending
      });
      await writeDigestState(vaultClient, {
        ...state,
        repository: {
          ...state.repository,
          branch
        },
        lastCheckedAt: checkedAt,
        pending
      });
      return {
        status: "ready",
        notificationId: pending.id,
        commitCount: pending.commitCount,
        compareUrl: pending.compareUrl,
        message: "GitHub update digest is ready for Discord delivery."
      };
    } catch (error) {
      const pending = toPendingDigest({
        status: "pending-summary",
        branch,
        baseSha: baselineSha || existingPending?.baseSha,
        latestSha: latestFullSha,
        compareUrl: comparison.compareUrl,
        commits: comparison.commits,
        aheadBy: comparison.aheadBy,
        truncated: comparison.truncated,
        error: error instanceof Error ? error.message : String(error),
        previousPending: existingPending
      });
      await writeDigestState(vaultClient, {
        ...state,
        repository: {
          ...state.repository,
          branch
        },
        lastCheckedAt: checkedAt,
        pending
      });
      logger?.warn?.("GitHub update digest summary is pending Oracle retry.", {error});
      return {
        status: "pending-summary",
        notificationId: pending.id,
        commitCount: pending.commitCount,
        error: pending.error,
        message: "GitHub update commits were found, but the AI summary is queued for retry."
      };
    }
  };

  // Share one attempt across scheduler ticks and manual checks; never replace a ready draft with an older failure.
  const serialized = (options) => {
    if (!inFlight) inFlight = checkForNewCommits(options).finally(() => {inFlight = null;});
    return inFlight;
  };
  return {checkForNewCommits: () => serialized(), retryPendingSummary: () => serialized({retryOnly: true})};
};

export default {
  GITHUB_UPDATE_DIGEST_SETTING_KEY,
  GITHUB_UPDATE_REPOSITORY,
  buildSkippedGithubUpdateDigestState,
  createGithubUpdateDigestService,
  isUsableGithubUpdateSummary,
  normalizeGithubUpdateDigestState,
  validateGithubUpdateSummary
};
