/**
 * @file Scriptarr Sage module: services/sage/tests/sageApp.test.mjs.
 */
import {sageTransport} from "../lib/httpTransport.mjs";
const originalSageFetch = sageTransport.fetch;
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

process.env.NODE_ENV = "test";
process.env.SCRIPTARR_VAULT_DRIVER = "memory";
process.env.SCRIPTARR_SERVICE_TOKENS = JSON.stringify({
  "scriptarr-sage": "sage-dev-token",
  "scriptarr-moon": "moon-dev-token",
  "scriptarr-vault": "vault-dev-token",
  "scriptarr-portal": "portal-dev-token",
  "scriptarr-oracle": "oracle-dev-token",
  "scriptarr-raven": "raven-dev-token",
  "scriptarr-warden": "warden-dev-token"
});
process.env.SCRIPTARR_SERVICE_TOKEN = "sage-dev-token";
process.env.SUPERUSER_ID = "owner-1";

const {createVaultApp} = await import("../../vault/lib/createVaultApp.mjs");
const {createSageApp} = await import("../lib/createSageApp.mjs");
const {WebSocket} = await import("ws");

const originalFetch = globalThis.fetch;

const closeServer = (server) => new Promise((resolve, reject) => {
  server?.closeIdleConnections?.();
  server?.closeAllConnections?.();
  server?.close((error) => error ? reject(error) : resolve());
});

/**
 * Stop a test WebSocket server after terminating any accepted clients.
 *
 * @param {import("ws").WebSocketServer} webSocketServer
 * @returns {Promise<void>}
 */
const closeWebSocketServer = (webSocketServer) => new Promise((resolve, reject) => {
  for (const client of webSocketServer?.clients || []) {
    client.terminate();
  }
  webSocketServer?.close((error) => error ? reject(error) : resolve());
});

/**
 * Poll until a condition passes or the timeout expires.
 *
 * @param {() => boolean} condition
 * @param {number} [timeoutMs]
 * @returns {Promise<void>}
 */
const waitForCondition = async (condition, timeoutMs = 1000) => {
  const startedAt = Date.now();
  while (!condition()) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for test condition.");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/**
 * Open a WebSocket and resolve only after the connection is established.
 *
 * @param {string} url
 * @param {Record<string, unknown>} [options]
 * @returns {Promise<WebSocket>}
 */
const openWebSocket = (url, options = {}) => new Promise((resolve, reject) => {
  const socket = new WebSocket(url, options);
  socket.once("open", () => resolve(socket));
  socket.once("error", reject);
});

/**
 * Read one JSON WebSocket message.
 *
 * @param {WebSocket} socket
 * @param {number} [timeoutMs]
 * @returns {Promise<Record<string, unknown>>}
 */
const readWebSocketJson = (socket, timeoutMs = 4000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    cleanup();
    reject(new Error("Timed out waiting for WebSocket message."));
  }, timeoutMs);
  const cleanup = () => {
    clearTimeout(timer);
    socket.off("message", onMessage);
    socket.off("error", onError);
  };
  const onError = (error) => {
    cleanup();
    reject(error);
  };
  const onMessage = (message) => {
    cleanup();
    try {
      resolve(JSON.parse(Buffer.isBuffer(message) ? message.toString("utf8") : String(message || "")));
    } catch (error) {
      reject(error);
    }
  };
  socket.once("message", onMessage);
  socket.once("error", onError);
});

/**
 * Wait for a WebSocket to close.
 *
 * @param {WebSocket} socket
 * @param {number} [timeoutMs]
 * @returns {Promise<number>}
 */
const waitForWebSocketClose = (socket, timeoutMs = 2500) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    cleanup();
    reject(new Error("Timed out waiting for WebSocket close."));
  }, timeoutMs);
  const cleanup = () => {
    clearTimeout(timer);
    socket.off("close", onClose);
    socket.off("error", onError);
  };
  const onError = (error) => {
    cleanup();
    reject(error);
  };
  const onClose = (code) => {
    cleanup();
    resolve(code);
  };
  socket.once("close", onClose);
  socket.once("error", onError);
});

/**
 * Read a test proxy request body into a buffer for forwarding.
 *
 * @param {http.IncomingMessage} request
 * @returns {Promise<Buffer>}
 */
const readRequestBody = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  request.on("data", (chunk) => {
    chunks.push(Buffer.from(chunk));
  });
  request.on("end", () => resolve(Buffer.concat(chunks)));
  request.on("error", reject);
});

/**
 * Create a Vault proxy that forwards every request except reader-target
 * lookups, which mimic the HTML error returned by an older prod Vault image.
 *
 * @param {{targetBaseUrl: string}} options
 * @returns {{server: http.Server, calls: {readerTargets: number, forwarded: number}}}
 */
const createVaultReaderTargetFailureProxy = ({targetBaseUrl}) => {
  const calls = {
    readerTargets: 0,
    forwarded: 0
  };
  const server = http.createServer((request, response) => {
    if (request.url?.startsWith("/api/service/reader-targets/")) {
      calls.readerTargets += 1;
      response.writeHead(500, {"Content-Type": "text/html"});
      response.end("<!DOCTYPE html><title>Error</title><h1>Reader targets unavailable</h1>");
      return;
    }

    readRequestBody(request)
      .then(async (body) => {
        calls.forwarded += 1;
        const headers = {};
        for (const [key, value] of Object.entries(request.headers || {})) {
          if (key.toLowerCase() !== "host" && value != null) {
            headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
          }
        }
        const upstream = await originalFetch(`${targetBaseUrl}${request.url || "/"}`, {
          method: request.method,
          headers,
          body: ["GET", "HEAD"].includes(String(request.method || "GET").toUpperCase()) ? undefined : body
        });
        const responseHeaders = {};
        upstream.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        response.writeHead(upstream.status, responseHeaders);
        response.end(await upstream.text());
      })
      .catch((error) => {
        response.writeHead(500, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          error: error instanceof Error ? error.message : String(error)
        }));
      });
  });

  return {server, calls};
};

/**
 * Create a Vault proxy that forwards normal calls and fails one selected route.
 *
 * @param {{targetBaseUrl: string, shouldFail: (request: http.IncomingMessage) => boolean}} options
 * @returns {{server: http.Server, calls: {failed: number, forwarded: number, bootstrapStatus: number, upsertDiscordUser: number, updateDiscordUserProfile: number, getUserByDiscordId: number, createSession: number, events: number}}}
 */
const createVaultRouteFailureProxy = ({targetBaseUrl, shouldFail}) => {
  const calls = {
    failed: 0,
    forwarded: 0,
    bootstrapStatus: 0,
    upsertDiscordUser: 0,
    updateDiscordUserProfile: 0,
    getUserByDiscordId: 0,
    createSession: 0,
    events: 0
  };
  const server = http.createServer((request, response) => {
    if (request.url === "/api/public/bootstrap-status") {
      calls.bootstrapStatus += 1;
    }
    if (request.method === "POST" && request.url === "/api/service/users/upsert-discord") {
      calls.upsertDiscordUser += 1;
    }
    if (request.method === "PATCH" && request.url?.startsWith("/api/service/users/") && request.url.endsWith("/profile")) {
      calls.updateDiscordUserProfile += 1;
    }
    if (request.url?.startsWith("/api/service/users/by-discord/")) {
      calls.getUserByDiscordId += 1;
    }
    if (request.method === "POST" && request.url === "/api/service/sessions") {
      calls.createSession += 1;
    }
    if (request.method === "POST" && request.url === "/api/service/events") {
      calls.events += 1;
    }
    if (shouldFail(request)) {
      calls.failed += 1;
      response.writeHead(500, {"Content-Type": "application/json"});
      response.end(JSON.stringify({error: "Forced Vault route failure."}));
      request.resume();
      return;
    }

    readRequestBody(request)
      .then(async (body) => {
        calls.forwarded += 1;
        const headers = {};
        for (const [key, value] of Object.entries(request.headers || {})) {
          if (key.toLowerCase() !== "host" && value != null) {
            headers[key] = Array.isArray(value) ? value.join(", ") : String(value);
          }
        }
        const upstream = await originalFetch(`${targetBaseUrl}${request.url || "/"}`, {
          method: request.method,
          headers,
          body: ["GET", "HEAD"].includes(String(request.method || "GET").toUpperCase()) ? undefined : body
        });
        const responseHeaders = {};
        upstream.headers.forEach((value, key) => {
          responseHeaders[key] = value;
        });
        response.writeHead(upstream.status, responseHeaders);
        response.end(await upstream.text());
      })
      .catch((error) => {
        response.writeHead(500, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          error: error instanceof Error ? error.message : String(error)
        }));
      });
  });

  return {server, calls};
};

/**
 * Add the ingest metadata required for a Raven chapter to be reader-ready.
 *
 * @param {Record<string, unknown>} chapter
 * @returns {Record<string, unknown>}
 */
const readyIngestChapter = (chapter) => ({
  ...chapter,
  ingestStatus: chapter.ingestStatus || "ready",
  ingestRevision: chapter.ingestRevision || `avif-${chapter.id || "chapter"}`,
  ingestedPageCount: chapter.ingestedPageCount ?? chapter.pageCount ?? 0,
  ingestedAt: chapter.ingestedAt || "2026-04-22T00:00:00.000Z",
  ingestManifestPath: chapter.ingestManifestPath || `/downloads/ingested/test/${chapter.id || "chapter"}/manifest.json`
});

const defaultLibraryTitle = Object.freeze({
  id: "dan-da-dan",
  title: "Dandadan",
  mediaType: "webtoon",
  libraryTypeLabel: "Webtoon",
  libraryTypeSlug: "webtoon",
  status: "watching",
  latestChapter: "166",
  coverAccent: "#ff6a3d",
  coverUrl: "https://images.example/dandadan.jpg",
  summary: "Aliens and yokai.",
  releaseLabel: "2021",
  chapterCount: 166,
  chaptersDownloaded: 6,
  author: "Yukinobu Tatsu",
  tags: ["action"],
  aliases: ["Dan Da Dan"],
  metadataProvider: "mangadex",
  metadataMatchedAt: "2026-04-18T00:00:00.000Z",
  relations: [],
  chapters: [readyIngestChapter({
    id: "dandadan-c166",
    label: "Chapter 166",
    chapterNumber: "166",
    pageCount: 3,
    releaseDate: "2026-04-14",
    available: true
  }), readyIngestChapter({
    id: "dandadan-c167",
    label: "Chapter 167",
    chapterNumber: "167",
    pageCount: 2,
    releaseDate: "2026-04-21",
    available: true
  })]
});

const ownerSmokeLibraryTitle = Object.freeze({
  ...defaultLibraryTitle,
  id: "mob-psycho-100",
  title: "Mob Psycho 100",
  aliases: ["Mob Psycho Hyaku"],
  coverUrl: "https://images.example/mob-psycho-100.jpg",
  chapters: defaultLibraryTitle.chapters.map((chapter, index) => ({
    ...chapter,
    id: `mob-psycho-100-c${index + 1}`,
    label: `Chapter ${index + 1}`,
    chapterNumber: String(index + 1)
  }))
});

const descendingReaderTitle = Object.freeze({
  ...defaultLibraryTitle,
  id: "tomb-raider-king",
  title: "Tomb Raider King",
  mediaType: "manhwa",
  libraryTypeLabel: "Manhwa",
  libraryTypeSlug: "manhwa",
  latestChapter: "253",
  chapterCount: 3,
  chaptersDownloaded: 3,
  chapters: [readyIngestChapter({
    id: "tomb-raider-king-c253",
    label: "Chapter 253",
    chapterNumber: "253",
    pageCount: 24,
    releaseDate: "2026-04-21",
    available: true
  }), readyIngestChapter({
    id: "tomb-raider-king-c252",
    label: "Chapter 252",
    chapterNumber: "252",
    pageCount: 71,
    releaseDate: "2026-04-20",
    available: true
  }), readyIngestChapter({
    id: "tomb-raider-king-c251",
    label: "Chapter 251",
    chapterNumber: "251",
    pageCount: 48,
    releaseDate: "2026-04-19",
    available: true
  })]
});

const defaultIntakePayload = Object.freeze({
  query: "dandadan",
  requestType: "webtoon",
  selectedMetadata: {
    provider: "mangadex",
    providerSeriesId: "md-1",
    title: "Dandadan",
    type: "webtoon"
  },
  selectedDownload: {
    providerId: "weebcentral",
    titleName: "Dandadan",
    titleUrl: "https://weebcentral.com/series/dan-da-dan",
    requestType: "webtoon",
    libraryTypeLabel: "Webtoon",
    libraryTypeSlug: "webtoon"
  }
});

/**
 * Create a small dependency stub for Sage's Raven, Warden, Portal, and Oracle
 * calls so the Moon v3 broker routes can be tested in isolation.
 *
 * @param {{libraryTitles?: Array<Record<string, unknown>>, libraryDelayMs?: number, downloadTasks?: Array<Record<string, unknown>>, downloadTasksStatus?: number, ingestTasks?: Array<Record<string, unknown>>, ingestOverview?: Record<string, unknown>, ingestRunSummaries?: Record<string, Array<Record<string, unknown>>>, ingestRunResult?: Record<string, unknown>, ingestRunRestartResult?: Record<string, unknown>, importResult?: Record<string, unknown>, downloadRuntimeReloadStatus?: number, syncLinkedRequestOnQueue?: boolean, readerChapterTransientMisses?: Record<string, number>, readerMissingChaptersAsHtml?: boolean, readerPageFetchFails?: boolean, readerPageHangs?: boolean, publicSearchResultCount?: number}} [options]
 * @returns {Promise<{server: http.Server, calls: Record<string, number>}>}
 */
const createDependencyStub = ({
  libraryTitles = [defaultLibraryTitle],
  libraryDelayMs = 0,
  downloadTasks = [],
  downloadTasksStatus = 200,
  ingestTasks = [],
  ingestOverview = null,
  ingestRunSummaries = {},
  ingestRunResult = null,
  ingestRunRestartResult = null,
  importResult = null,
  downloadRuntimeReloadStatus = 200,
  syncLinkedRequestOnQueue = false,
  readerChapterTransientMisses = {},
  readerMissingChaptersAsHtml = false,
  readerPageFetchFails = false,
  readerPageHangs = false,
  publicSearchResultCount = 1
} = {}) => {
  const calls = {
    health: 0,
    bootstrap: 0,
    runtime: 0,
    queue: 0,
    bulkQueue: 0,
    bulkRunCreate: 0,
    bulkRunStatus: 0,
    bulkRunContinue: 0,
    bulkRunCancel: 0,
    vpnTest: 0,
    downloadRuntimeReload: 0,
    contentResetPreview: 0,
    contentResetExecute: 0,
    logs: 0,
    updatesList: 0,
    updatesCheck: 0,
    updatesInstall: 0,
    modelOptions: 0,
    localAiProfile: 0,
    localAiConfig: 0,
    localAiInstall: 0,
    localAiStart: 0,
    releaseNotificationTest: 0,
    updateNotificationTest: 0,
    library: 0,
    libraryCard: 0,
    metadataIdentify: 0,
    metadataSearchUrls: [],
    ingestTasks: 0,
    ingestOverview: 0,
    ingestRunSummaries: 0,
    ingestRunCreate: 0,
    ingestRunRestart: 0,
    ingestRunActions: [],
    ingestRunBodies: [],
    ingestRetry: 0,
    importLibrary: 0,
    downloadRetry: 0,
    readerPageAborted: 0,
    readerPageAccepts: []
  };
  let currentLibraryTitles = [...libraryTitles];
  let currentDownloadTasks = [...downloadTasks];
  const currentIngestTasks = [...ingestTasks];
  const libraryById = new Map();
  const syncLibraryIndex = () => {
    libraryById.clear();
    for (const title of currentLibraryTitles) {
      libraryById.set(title.id, title);
    }
  };
  syncLibraryIndex();
  const buildReaderManifest = (title) => ({
    title,
    chapters: title.chapters || []
  });
  const buildReaderChapterPayload = (title, chapterId) => {
    const chapters = title.chapters || [];
    const chapterIndex = chapters.findIndex((entry) => entry.id === chapterId);
    const chapter = chapters[chapterIndex];

    if (!chapter) {
      return null;
    }

    return {
      title,
      chapter,
      previousChapterId: chapters[chapterIndex - 1]?.id || null,
      nextChapterId: chapters[chapterIndex + 1]?.id || null,
      pages: Array.from({length: chapter.pageCount || 1}, (_value, index) => ({
        index,
        label: `Page ${index + 1}`,
        src: `https://reader.invalid/${title.id}/${chapter.id}/${index}.svg`
      }))
    };
  };

  const server = http.createServer((request, response) => {
    if (request.url === "/health") {
      calls.health += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        ok: true,
        service: "scriptarr-warden-health",
        dockerSocketAvailable: true,
        ingest: {
          hardware: ingestOverview?.summary?.hardware || {profile: "nvidia-avif", state: "ready", encoder: "ffmpeg/av1_nvenc"}
        }
      }));
      return;
    }

    if (request.url === "/api/commands") {
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        commands: [
          {name: "ding", description: "Bot health"},
          {name: "request", description: "Create a request"},
          {name: "subscribe", description: "Follow a title"}
        ]
      }));
      return;
    }

    if (request.url === "/api/runtime/discord/reload" && request.method === "POST") {
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        ok: true,
        mode: "ready",
        connected: true,
        registeredGuildId: "guild-123"
      }));
      return;
    }

    if (request.url === "/api/onboarding/test" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const payload = JSON.parse(body || "{}");
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          ok: true,
          channelId: payload?.settings?.onboarding?.channelId || "",
          rendered: payload?.rendered || "Welcome to Scriptarr, CaptainPax!"
        }));
      });
      return;
    }

    if (request.url === "/api/notifications/release/test" && request.method === "POST") {
      calls.releaseNotificationTest += 1;
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const payload = JSON.parse(body || "{}");
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          ok: true,
          channelId: payload?.notification?.channelId || "",
          notification: payload?.notification || {}
        }));
      });
      return;
    }

    if (request.url === "/api/notifications/update/test" && request.method === "POST") {
      calls.updateNotificationTest += 1;
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const payload = JSON.parse(body || "{}");
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          ok: true,
          channelId: payload?.notification?.channelId || "",
          notification: payload?.notification || {}
        }));
      });
      return;
    }

    if (request.url === "/api/bootstrap") {
      calls.bootstrap += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        services: [{name: "scriptarr-moon", image: "scriptarr-moon:latest", containerName: "scriptarr-moon"}],
        managedNetworkName: "scriptarr-network-bootstrap",
        mysql: {
          mode: "external"
        }
      }));
      return;
    }

    if (request.url === "/api/runtime") {
      calls.runtime += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        stackMode: "test",
        managedNetworkName: "scriptarr-network-runtime",
        mysql: {
          mode: "selfhost"
        },
        warden: {
          dockerSocketAvailable: true,
          attachedToManagedNetwork: true
        },
        managedServices: [
          {name: "scriptarr-raven", running: true, status: "running", health: "healthy"},
          {name: "scriptarr-portal", running: true, status: "running", health: "healthy"},
          {name: "scriptarr-oracle", running: true, status: "running", health: "healthy"}
        ]
      }));
      return;
    }

    if (request.url?.startsWith("/api/logs")) {
      calls.logs += 1;
      const url = new URL(`http://stub${request.url}`);
      const selectedService = url.searchParams.get("service") || "scriptarr-warden";
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        services: [
          {name: "scriptarr-warden", label: "Warden", containerName: "scriptarr-warden"},
          {name: "scriptarr-moon", label: "Moon", containerName: "scriptarr-moon"}
        ],
        selectedService,
        selectedContainer: selectedService,
        entries: [{
          id: "line-1",
          timestamp: "2026-04-25T10:00:00.000Z",
          level: url.searchParams.get("level") || "info",
          message: `stub log ${url.searchParams.get("q") || ""}`.trim()
        }],
        generatedAt: "2026-04-25T10:01:00.000Z",
        redacted: true,
        lines: Number(url.searchParams.get("lines") || 250)
      }));
      return;
    }

    if (request.url === "/api/updates") {
      calls.updatesList += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        checkedAt: "2026-04-25T10:02:00.000Z",
        services: [{
          name: "scriptarr-moon",
          image: "scriptarr-moon:latest",
          runningImageLabel: "old-image",
          localImageLabel: "new-image",
          updateAvailable: true,
          running: true,
          health: "healthy"
        }],
        job: null
      }));
      return;
    }

    if (request.url === "/api/updates/check" && request.method === "POST") {
      calls.updatesCheck += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        checkedAt: "2026-04-25T10:03:00.000Z",
        services: [{
          name: "scriptarr-moon",
          image: "scriptarr-moon:latest",
          runningImageLabel: "old-image",
          localImageLabel: "new-image",
          updateAvailable: true,
          running: true,
          health: "healthy"
        }],
        job: null
      }));
      return;
    }

    if (request.url === "/api/updates/install" && request.method === "POST") {
      calls.updatesInstall += 1;
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const payload = JSON.parse(body || "{}");
        response.writeHead(202, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          checkedAt: "2026-04-25T10:04:00.000Z",
          services: [{
            name: "scriptarr-moon",
            image: "scriptarr-moon:latest",
            runningImageLabel: "old-image",
            localImageLabel: "new-image",
            updateAvailable: true,
            running: true,
            health: "healthy"
          }],
          job: {
            jobId: "update-test",
            status: "running",
            requestedServices: payload.services || [],
            tasks: [{
              taskId: "update-test_pull-images",
              label: "Pull candidate images",
              status: "running",
              percent: 10,
              message: "Checking images."
            }]
          }
        }));
      });
      return;
    }

    if (request.url === "/api/status") {
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        ok: true,
        source: "oracle-status-broker"
      }));
      return;
    }

    if (request.url.startsWith("/api/models")) {
      calls.modelOptions += 1;
      const url = new URL(request.url, "http://scriptarr.test");
      const provider = url.searchParams.get("provider") === "localai" ? "localai" : "openai";
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        provider,
        selectedModel: provider === "localai" ? "Hermes-3-Llama-3.1-8B-Q4_K_S.gguf" : "gpt-4.1-mini",
        models: provider === "localai"
          ? [{id: "Hermes-3-Llama-3.1-8B-Q4_K_S.gguf", label: "Hermes 3 Llama 3.1 8B Q4_K_S"}]
          : [{id: "gpt-4.1-mini", label: "gpt-4.1-mini"}],
        source: "live",
        ok: true,
        error: null
      }));
      return;
    }

    if (request.url === "/api/chat" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          ok: true,
          reply: `stubbed:${JSON.parse(body || "{}").message || ""}`
        }));
      });
      return;
    }

    if (request.url?.startsWith("/v1/library")) {
      const url = new URL(request.url, "http://scriptarr.test");
      if (url.pathname === "/v1/library") {
        const sendLibraryResponse = () => {
          if (response.destroyed || response.writableEnded) {
            return;
          }
          if (url.searchParams.get("view") === "card") {
            calls.libraryCard += 1;
            const pageSize = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get("pageSize") || "60", 10) || 60));
            const cursor = Math.max(0, Number.parseInt(url.searchParams.get("cursor") || "0", 10) || 0);
            const exactIds = Array.from(new Set(String(url.searchParams.get("ids") || "")
              .split(",")
              .map((entry) => entry.trim())
              .filter(Boolean)));
            const requestedType = String(url.searchParams.get("type") || "").trim().toLowerCase();
            const cardTitles = currentLibraryTitles
              .filter((title) => !requestedType || String(title.libraryTypeSlug || title.mediaType || "").toLowerCase() === requestedType)
              .filter((title) => !exactIds.length || exactIds.includes(title.id)).map((title) => ({
              id: title.id,
              title: title.title,
              mediaType: title.mediaType,
              libraryTypeLabel: title.libraryTypeLabel,
              libraryTypeSlug: title.libraryTypeSlug,
              status: title.status,
              latestChapter: title.latestChapter,
              coverAccent: title.coverAccent,
              coverUrl: title.coverUrl,
              summary: title.summary,
              releaseLabel: title.releaseLabel,
              chapterCount: title.chapterCount,
              chaptersDownloaded: title.chaptersDownloaded,
              ingestStatus: title.ingestStatus || "pending",
              ingestedChapterCount: title.ingestedChapterCount || 0,
              ingestError: title.ingestError || "",
              author: title.author,
              tags: title.tags || [],
              aliases: title.aliases || [],
              metadataProvider: title.metadataProvider || "",
              metadataMatchedAt: title.metadataMatchedAt || "",
              sourceUrl: title.sourceUrl || "",
              updatedAt: title.updatedAt || "2026-04-25T00:00:00.000Z"
            })).sort((left, right) => exactIds.length ? exactIds.indexOf(left.id) - exactIds.indexOf(right.id) : 0);
            const page = cardTitles.slice(cursor, cursor + pageSize);
            response.writeHead(200, {"Content-Type": "application/json"});
            response.end(JSON.stringify({
              titles: page,
              counts: {total: cardTitles.length, byLetter: {D: cardTitles.length}, byType: {[requestedType || "webtoon"]: cardTitles.length}},
              pageInfo: {
                cursor: String(cursor),
                nextCursor: cursor + page.length < cardTitles.length ? String(cursor + page.length) : "",
                hasMore: cursor + page.length < cardTitles.length,
                pageSize,
                total: cardTitles.length
              }
            }));
            return;
          }
          calls.library += 1;
          response.writeHead(200, {"Content-Type": "application/json"});
          response.end(JSON.stringify({titles: currentLibraryTitles}));
        };
        if (libraryDelayMs > 0) {
          setTimeout(sendLibraryResponse, libraryDelayMs);
          return;
        }
        sendLibraryResponse();
        return;
      }
    }

    if (request.url?.endsWith("/repair-options") && request.url.startsWith("/v1/library/")) {
      const titleId = decodeURIComponent(String(request.url).replace("/v1/library/", "").replace("/repair-options", ""));
      const title = libraryById.get(titleId);
      if (!title) {
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "Title not found."}));
        return;
      }
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        titleId,
        currentSourceUrl: title.sourceUrl || "",
        options: [{
          providerId: "weebcentral",
          providerName: "WeebCentral",
          titleName: title.title,
          titleUrl: `https://weebcentral.com/series/${title.id}`,
          chapterCount: Number(title.chapterCount || 0) + 2,
          coverageLabel: `1-${Number(title.chapterCount || 0) + 2} (${Number(title.chapterCount || 0) + 2} chapters)`,
          matchScore: 120,
          warnings: []
        }]
      }));
      return;
    }

    if (request.url?.endsWith("/replace-source") && request.url.startsWith("/v1/library/") && request.method === "POST") {
      const titleId = decodeURIComponent(String(request.url).replace("/v1/library/", "").replace("/replace-source", ""));
      const title = libraryById.get(titleId);
      if (!title) {
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "Title not found."}));
        return;
      }
      response.writeHead(202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        taskId: "replacement-task-1",
        status: "queued",
        titleId
      }));
      return;
    }

    if (request.url?.startsWith("/v1/library/")) {
      const titleId = decodeURIComponent(String(request.url).replace("/v1/library/", ""));
      const title = libraryById.get(titleId);
      if (!title) {
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "Title not found."}));
        return;
      }
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify(title));
      return;
    }

    if (request.url?.startsWith("/v1/reader/") && !request.url.includes("/page/")) {
      const parts = String(request.url).split("/").filter(Boolean);
      const titleId = decodeURIComponent(parts[2] || "");
      const chapterId = parts[3] ? decodeURIComponent(parts[3]) : "";
      const title = libraryById.get(titleId);

      if (!title) {
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "Title not found."}));
        return;
      }

      if (!chapterId) {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify(buildReaderManifest(title)));
        return;
      }

      const transientMissKey = `${titleId}/${chapterId}`;
      if (readerChapterTransientMisses[transientMissKey] > 0) {
        readerChapterTransientMisses[transientMissKey] -= 1;
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "Reader chapter not found."}));
        return;
      }

      const payload = buildReaderChapterPayload(title, chapterId);
      if (!payload) {
        if (readerMissingChaptersAsHtml) {
          response.writeHead(404, {"Content-Type": "text/html"});
          response.end("<h1>Chapter not found</h1>");
        } else {
          response.writeHead(404, {"Content-Type": "application/json"});
          response.end(JSON.stringify({error: "Chapter not found."}));
        }
        return;
      }

      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify(payload));
      return;
    }

    if (request.url?.startsWith("/v1/reader/") && request.url.includes("/page/") && request.url.endsWith("/status")) {
      const parts = String(request.url).split("/").filter(Boolean);
      const pageIndex = Number.parseInt(parts[5] || "0", 10) || 0;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        ok: false,
        status: 422,
        pageIndex,
        contentTypeFamily: "image",
        contentLength: 0,
        cacheable: false,
        failureCode: "decode_or_corrupt",
        source: "archive",
        rawPath: "/downloaded/secret.cbz"
      }));
      return;
    }

    if (request.url?.startsWith("/v1/reader/") && request.url.includes("/page/")) {
      calls.readerPageAccepts.push(request.headers.accept || "");
      if (readerPageFetchFails) {
        request.socket.destroy();
        return;
      }
      if (readerPageHangs) {
        request.on("close", () => {
          calls.readerPageAborted += 1;
        });
        return;
      }
      response.writeHead(200, {
        "Content-Type": "image/avif",
        "ETag": "\"raven-reader-page\""
      });
      response.end("reader-page-avif-bytes");
      return;
    }

    if (request.url === "/v1/downloads/tasks") {
      response.writeHead(downloadTasksStatus, {"Content-Type": "application/json"});
      response.end(JSON.stringify(downloadTasksStatus >= 400
        ? {error: "Raven tasks unavailable."}
        : currentDownloadTasks));
      return;
    }

    if (request.url === "/v1/ingest/tasks") {
      calls.ingestTasks += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify(currentIngestTasks));
      return;
    }

    if (request.url === "/v1/ingest" || request.url === "/v1/ingest/overview") {
      calls.ingestOverview += 1;
      const readyCount = currentLibraryTitles.filter((title) => title.ingestStatus === "ready").length;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify(ingestOverview || {
        summary: {
          total: currentLibraryTitles.length,
          ready: readyCount,
          failed: currentLibraryTitles.filter((title) => title.ingestStatus === "failed").length,
          pending: Math.max(0, currentLibraryTitles.length - readyCount)
        },
        hardware: {
          profile: "nvidia-avif",
          state: "ready",
          encoder: "ffmpeg/av1_nvenc"
        },
        runs: {
          active: ingestRunSummaries.active || [],
          recent: ingestRunSummaries.recent || []
        },
        titles: currentLibraryTitles.map((title) => ({
          id: title.id,
          title: title.title,
          libraryTypeSlug: title.libraryTypeSlug,
          chapterCount: title.chapterCount,
          ingestStatus: title.ingestStatus || "pending",
          ingestedChapterCount: title.ingestedChapterCount || 0,
          ingestError: title.ingestError || ""
        }))
      }));
      return;
    }

    if (request.url?.startsWith("/v1/ingest/runs") && request.method === "GET") {
      calls.ingestRunSummaries += 1;
      const url = new URL(request.url, "http://127.0.0.1");
      const status = url.searchParams.get("status") || "active";
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify(ingestRunSummaries[status] || []));
      return;
    }

    if ((request.url === "/v1/ingest/runs/restart-active" || request.url === "/v1/ingest/runs/clean-restart") && request.method === "POST") {
      calls.ingestRunRestart += 1;
      readRequestBody(request).then((buffer) => {
        const payload = JSON.parse(buffer.toString() || "{}");
        calls.ingestRunBodies.push(payload);
        response.writeHead(202, {"Content-Type": "application/json"});
        response.end(JSON.stringify(ingestRunRestartResult || {
          supersededCount: 1,
          startedCount: 2,
          runs: [{
            runId: "ingestrun_restart_webtoon",
            status: "queued",
            libraryTypeSlug: "webtoon",
            libraryTypeLabel: "Webtoon",
            counts: {totalTitles: 2, completedTitles: 0, failedTitles: 0, remainingTitles: 2},
            runtime: {schedulerState: "waiting", workerActive: false, needsRecovery: false, queuedPosition: 1}
          }, {
            runId: "ingestrun_restart_manhwa",
            status: "queued",
            libraryTypeSlug: "manhwa",
            libraryTypeLabel: "Manhwa",
            counts: {totalTitles: 1, completedTitles: 0, failedTitles: 0, remainingTitles: 1},
            runtime: {schedulerState: "waiting", workerActive: false, needsRecovery: false, queuedPosition: 2}
          }],
          message: "Restarted durable AVIF ingest runs across 2 library type(s)."
        }));
      }).catch((error) => {
        response.writeHead(500, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: error instanceof Error ? error.message : String(error)}));
      });
      return;
    }

    if (request.url?.match(/^\/v1\/ingest\/runs\/[^/]+\/(resume|cancel)$/) && request.method === "POST") {
      const [, runId, action] = request.url.match(/^\/v1\/ingest\/runs\/([^/]+)\/(resume|cancel)$/);
      calls.ingestRunActions.push({runId: decodeURIComponent(runId), action});
      response.writeHead(action === "cancel" ? 200 : 202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        runId: decodeURIComponent(runId),
        status: action === "cancel" ? "cancelled" : "queued",
        libraryTypeSlug: "oel",
        libraryTypeLabel: "OEL",
        counts: {totalTitles: 4, completedTitles: 1, failedTitles: 0, remainingTitles: 3},
        runtime: {schedulerState: action === "cancel" ? "terminal" : "waiting", workerActive: false, needsRecovery: false, queuedPosition: 1},
        current: {taskId: "task-1", titleId: "title-1", titleName: "Age Matters", status: "queued"}
      }));
      return;
    }

    if (request.url === "/v1/ingest/runs" && request.method === "POST") {
      calls.ingestRunCreate += 1;
      readRequestBody(request).then((buffer) => {
        const payload = JSON.parse(buffer.toString() || "{}");
        calls.ingestRunBodies.push(payload);
        response.writeHead(202, {"Content-Type": "application/json"});
        response.end(JSON.stringify(ingestRunResult || {
          runId: "ingest-run-1",
          status: "running",
          message: "Library ingest run started.",
          filters: {
            libraryTypeSlug: payload.libraryTypeSlug || "",
            type: payload.type || "",
            requestedBy: payload.requestedBy || ""
          }
        }));
      }).catch((error) => {
        response.writeHead(500, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: error instanceof Error ? error.message : String(error)}));
      });
      return;
    }

    if (request.url === "/v1/imports" && request.method === "POST") {
      calls.importLibrary += 1;
      readRequestBody(request).then(() => {
        response.writeHead(202, {"Content-Type": "application/json"});
        response.end(JSON.stringify(importResult || {
          importedChapters: 1,
          ingestStatus: "ready",
          title: {
            id: "manual-import-title",
            title: "Manual Import Title",
            libraryTypeSlug: "manga"
          }
        }));
      }).catch((error) => {
        response.writeHead(500, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: error instanceof Error ? error.message : String(error)}));
      });
      return;
    }

    if (request.url?.startsWith("/v1/ingest/") && request.url.endsWith("/retry") && request.method === "POST") {
      calls.ingestRetry += 1;
      const titleId = decodeURIComponent(String(request.url).replace("/v1/ingest/", "").replace("/retry", ""));
      response.writeHead(202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        id: titleId,
        title: "Manual Import Title",
        ingestStatus: "running"
      }));
      return;
    }

    if (request.url?.startsWith("/v1/downloads/tasks/") && request.url.endsWith("/retry") && request.method === "POST") {
      calls.downloadRetry += 1;
      const taskId = decodeURIComponent(String(request.url).replace("/v1/downloads/tasks/", "").replace("/retry", ""));
      response.writeHead(202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        taskId,
        status: "queued"
      }));
      return;
    }

    if (request.url === "/v1/vpn/test" && request.method === "POST") {
      calls.vpnTest += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        ok: true,
        vpn: {
          state: "armed",
          enabled: true,
          connected: false,
          protected: false,
          runtimeCapable: true,
          settingsFresh: true,
          region: "us_california"
        }
      }));
      return;
    }

    if (request.url === "/v1/downloads/runtime/reload" && request.method === "POST") {
      calls.downloadRuntimeReload += 1;
      response.writeHead(downloadRuntimeReloadStatus, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        error: downloadRuntimeReloadStatus >= 400 ? "Raven reload failed." : undefined,
        activeTitleDownloads: 4,
        queue: {
          activeSlots: 4,
          totalSlots: 4,
          runningSlots: 0
        }
      }));
      return;
    }

    if (request.url === "/v1/system/content-reset/preview") {
      calls.contentResetPreview += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        counts: {
          downloadingFolders: 3,
          downloadedFolders: 7,
          activeTasks: currentDownloadTasks.length
        }
      }));
      return;
    }

    if (request.url === "/v1/system/content-reset" && request.method === "POST") {
      calls.contentResetExecute += 1;
      currentLibraryTitles = [];
      currentDownloadTasks = [];
      syncLibraryIndex();
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        counts: {
          downloadingFolders: 3,
          downloadedFolders: 7,
          activeTasks: 0
        }
      }));
      return;
    }

    if (request.url?.startsWith("/v1/intake/search?query=")) {
      const query = new URL(`http://stub${request.url}`).searchParams.get("query") || "";
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        query,
        results: Array.from({length: publicSearchResultCount}, (_value, index) => ({
          metadataProviderId: "mangadex",
          providerSeriesId: `md-${index + 1}`,
          canonicalTitle: index === 0 ? "Dandadan" : `Dandadan ${index + 1}`,
          aliases: ["Dan Da Dan"],
          type: "webtoon",
          metadata: {
            provider: "mangadex",
            providerSeriesId: `md-${index + 1}`,
            title: index === 0 ? "Dandadan" : `Dandadan ${index + 1}`,
            summary: "Aliens and yokai.",
            aliases: ["Dan Da Dan"],
            type: "webtoon"
          },
          download: {
            providerId: "weebcentral",
            providerName: "WeebCentral",
            titleName: "Dandadan",
            titleUrl: "https://weebcentral.com/series/dan-da-dan",
            requestType: "webtoon",
            libraryTypeLabel: "Webtoon",
            libraryTypeSlug: "webtoon"
          },
          availability: "available",
          titleUrl: "https://weebcentral.com/series/dan-da-dan"
        }))
      }));
      return;
    }

    if (request.url?.startsWith("/v1/metadata/search?name=")) {
      const query = new URL(`http://stub${request.url}`).searchParams.get("name") || "";
      calls.metadataSearchUrls.push(request.url);
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify([{
        provider: "mangadex",
        providerSeriesId: "md-1",
        title: "Dandadan",
        url: "https://mangadex.org/title/md-1",
        summary: "Aliens and yokai.",
        coverUrl: "https://images.example/dandadan.jpg",
        aliases: ["Dan Da Dan"],
        type: "webtoon",
        typeSlug: "webtoon"
      }]));
      return;
    }

    if (request.url?.startsWith("/v1/metadata/series-details")) {
      const url = new URL(`http://stub${request.url}`);
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        provider: url.searchParams.get("provider") || "mangadex",
        providerSeriesId: url.searchParams.get("providerSeriesId") || "md-1",
        title: "Dandadan",
        summary: "Aliens and yokai.",
        coverUrl: "https://images.example/dandadan.jpg",
        aliases: ["Dan Da Dan"],
        tags: ["action"],
        type: "webtoon",
        typeSlug: "webtoon",
        status: "watching"
      }));
      return;
    }

    if (request.url === "/v1/metadata/identify" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        calls.metadataIdentify += 1;
        const payload = JSON.parse(body || "{}");
        currentLibraryTitles = currentLibraryTitles.map((title) => title.id === payload.libraryId ? {
          ...title,
          metadataProvider: payload.provider,
          metadataMatchedAt: "2026-04-26T12:00:00.000Z",
          summary: title.summary || "Aliens and yokai.",
          coverUrl: title.coverUrl || "https://images.example/dandadan.jpg",
          aliases: title.aliases?.length ? title.aliases : ["Dan Da Dan"],
          tags: title.tags?.length ? title.tags : ["action"]
        } : title);
        syncLibraryIndex();
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          ok: true,
          provider: payload.provider,
          providerSeriesId: payload.providerSeriesId,
          libraryId: payload.libraryId,
          message: "Raven applied the selected metadata match."
        }));
      });
      return;
    }

    if (request.url === "/v1/intake/download-options" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        const payload = JSON.parse(body || "{}");
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          query: payload.query || "",
          availability: "available",
          selectedMetadata: payload.selectedMetadata || {},
          results: [{
            providerId: "weebcentral",
            providerName: "WeebCentral",
            titleName: "Dandadan",
            titleUrl: "https://weebcentral.com/series/dan-da-dan",
            requestType: "webtoon",
            libraryTypeLabel: "Webtoon",
            libraryTypeSlug: "webtoon",
            coverUrl: "https://images.example/dandadan.jpg"
          }]
        }));
      });
      return;
    }

    if (request.url === "/v1/downloads/queue" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", async () => {
        try {
          calls.queue += 1;
          const payload = JSON.parse(body || "{}");
          const taskId = "task-queued-1";
          if (syncLinkedRequestOnQueue && payload.requestId) {
            const syncResponse = await fetch(`${process.env.SCRIPTARR_VAULT_BASE_URL}/api/service/requests/${encodeURIComponent(payload.requestId)}`, {
              method: "PATCH",
              headers: {
                "Content-Type": "application/json",
                "Authorization": `Bearer ${process.env.SCRIPTARR_SERVICE_TOKEN}`
              },
              body: JSON.stringify({
                status: "queued",
                actor: "scriptarr-raven",
                eventType: "queued",
                eventMessage: "Queued for Raven download.",
                detailsMerge: {
                  availability: "available",
                  selectedMetadata: payload.selectedMetadata || null,
                  selectedDownload: payload.selectedDownload || null,
                  jobId: taskId,
                  taskId
                }
              })
            });
            if (!syncResponse.ok) {
              throw new Error(`linked request sync failed: ${syncResponse.status}`);
            }
          }
          response.writeHead(202, {"Content-Type": "application/json"});
          response.end(JSON.stringify({
            taskId,
            jobId: taskId,
            status: "queued",
            titleName: payload.titleName,
            titleUrl: payload.titleUrl,
            requestId: payload.requestId || ""
          }));
        } catch (error) {
          response.writeHead(500, {"Content-Type": "application/json"});
          response.end(JSON.stringify({
            error: error instanceof Error ? error.message : String(error)
          }));
        }
      });
      return;
    }

    if (request.url === "/v1/downloads/bulk-queue" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        calls.bulkQueue += 1;
        const payload = JSON.parse(body || "{}");
        response.writeHead(202, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          status: "queued",
          message: "Queued 1 title(s) for download.",
          filters: {
            providerId: payload.providerId || "",
            type: payload.type || "",
            nsfw: payload.nsfw === true,
            titlePrefix: payload.titlePrefix || ""
          },
          pagesScanned: 1,
          matchedCount: 1,
          queuedCount: 1,
          skippedActiveCount: 0,
          failedCount: 0,
          queuedTitles: ["Dandadan"],
          skippedActiveTitles: [],
          failedTitles: []
        }));
      });
      return;
    }

    if (request.url === "/v1/downloads/bulk-runs" && request.method === "POST") {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk;
      });
      request.on("end", () => {
        calls.bulkRunCreate += 1;
        const payload = JSON.parse(body || "{}");
        response.writeHead(202, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          runId: "bulk-run-1",
          status: "paused",
          message: "First batch queued.",
          filters: {
            providerId: payload.providerId || "",
            type: payload.type || "",
            nsfw: payload.nsfw === true,
            titlePrefix: payload.titlePrefix || ""
          },
          counts: {
            completedBatches: 1,
            remainingBatches: 4,
            queued: 10,
            skipped: 0,
            failed: 0
          }
        }));
      });
      return;
    }

    if (request.url === "/v1/downloads/bulk-runs/bulk-run-1" && request.method === "GET") {
      calls.bulkRunStatus += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        runId: "bulk-run-1",
        status: "paused",
        message: "Waiting for owner continuation.",
        approvalId: "approval-test-1"
      }));
      return;
    }

    if (request.url === "/v1/downloads/bulk-runs/bulk-run-1/continue" && request.method === "POST") {
      calls.bulkRunContinue += 1;
      response.writeHead(202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        runId: "bulk-run-1",
        status: "paused",
        message: "Next batch queued."
      }));
      return;
    }

    if (request.url === "/v1/downloads/bulk-runs/bulk-run-1/cancel" && request.method === "POST") {
      calls.bulkRunCancel += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        runId: "bulk-run-1",
        status: "cancelled",
        message: "Mega run cancelled."
      }));
      return;
    }

    if (request.url === "/api/localai/status") {
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({installed: false, running: false}));
      return;
    }

    if (request.url === "/api/localai/profile") {
      calls.localAiProfile += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({
        selectedProfile: "embedded",
        profiles: [{
          key: "embedded",
          label: "Embedded Oracle",
          image: "scriptarr-oracle"
        }, {
          key: "nvidia",
          label: "NVIDIA",
          image: "scriptarr-oracle"
        }],
        embedded: true
      }));
      return;
    }

    if (request.url === "/api/localai/config" && request.method === "PUT") {
      request.on("end", () => {
        calls.localAiConfig += 1;
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({ok: true, selectedProfile: "cpu"}));
      });
      request.resume();
      return;
    }

    if (request.url === "/api/localai/actions/install" && request.method === "POST") {
      calls.localAiInstall += 1;
      response.writeHead(202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({ok: true, status: "installing"}));
      return;
    }

    if (request.url === "/api/localai/actions/start" && request.method === "POST") {
      calls.localAiStart += 1;
      response.writeHead(202, {"Content-Type": "application/json"});
      response.end(JSON.stringify({ok: true, status: "starting"}));
      return;
    }

    response.writeHead(404, {"Content-Type": "application/json"});
    response.end(JSON.stringify({error: "Not found"}));
  });

  return Promise.resolve({server, calls});
};

const installDiscordFetchStub = (identity = {
  id: "owner-1",
  username: "Owner",
  global_name: "Owner",
  avatar: null
}, {tokenStatus = 200, userStatus = 200, tokenPayload = {access_token: "discord-access-token"}} = {}) => {
  const calls = {
    discordToken: 0,
    discordUser: 0
  };
  sageTransport.fetch = async (input, init) => {
    const url = String(input);

    if (url === "https://discord.com/api/oauth2/token") {
      calls.discordToken += 1;
      return new Response(JSON.stringify(tokenStatus >= 400 ? {error: "invalid_grant"} : tokenPayload), {
        status: tokenStatus,
        headers: {"Content-Type": "application/json"}
      });
    }

    if (url === "https://discord.com/api/users/@me") {
      calls.discordUser += 1;
      return new Response(JSON.stringify(identity), {
        status: userStatus,
        headers: {"Content-Type": "application/json"}
      });
    }

    if (url === "https://api.github.com/repos/The-Noona-Project/Scriptarr") {
      return new Response(JSON.stringify({default_branch: "main"}), {
        status: 200,
        headers: {"Content-Type": "application/json"}
      });
    }

    if (url.startsWith("https://api.github.com/repos/The-Noona-Project/Scriptarr/compare/")) {
      return new Response(JSON.stringify({
        ahead_by: 0,
        html_url: "https://github.com/The-Noona-Project/Scriptarr/compare/base...main",
        commits: []
      }), {
        status: 200,
        headers: {"Content-Type": "application/json"}
      });
    }

    if (url.startsWith("https://api.github.com/repos/The-Noona-Project/Scriptarr/commits")) {
      return new Response(JSON.stringify([{
        sha: "testbaseline1234567890",
        html_url: "https://github.com/The-Noona-Project/Scriptarr/commit/testbaseline1234567890",
        author: {login: "Noona"},
        commit: {
          message: "Test baseline",
          author: {
            name: "Noona",
            date: "2026-05-16T00:00:00.000Z"
          }
        }
      }]), {
        status: 200,
        headers: {"Content-Type": "application/json"}
      });
    }

    return originalFetch(input, init);
  };
  return calls;
};

const restoreFetch = () => {
  sageTransport.fetch = originalSageFetch;
};

const signInViaDiscord = async (baseUrl, query = "") => {
  if (query) {
    return fetch(`${baseUrl}/api/auth/discord/callback?code=test-oauth-code&${query}`).then((response) => response.json());
  }
  const authUrlPayload = await fetch(`${baseUrl}/api/auth/discord/url`).then((response) => response.json());
  const state = new URL(authUrlPayload.oauthUrl).searchParams.get("state");
  return fetch(`${baseUrl}/api/auth/discord/callback?code=test-oauth-code&state=${encodeURIComponent(state)}`).then((response) => response.json());
};

const seedVaultRavenTitle = async (vaultPort, title) => fetch(`http://127.0.0.1:${vaultPort}/api/service/raven/titles/${encodeURIComponent(title.id)}`, {
  method: "PUT",
  headers: {
    "Content-Type": "application/json",
    "Authorization": "Bearer vault-dev-token"
  },
  body: JSON.stringify(title)
});

test.afterEach(() => {
  restoreFetch();
});

test("sage carries a sanitized returnTo path through Discord OAuth state", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const authUrlPayload = await fetch(`${baseUrl}/api/auth/discord/url?returnTo=${encodeURIComponent("/browse?q=moon")}`)
    .then((response) => response.json());
  const oauthUrl = new URL(authUrlPayload.oauthUrl);
  const state = oauthUrl.searchParams.get("state");

  assert.equal(authUrlPayload.returnTo, "/browse?q=moon");
  assert.ok(state);

  for (const unsafeReturnTo of ["/\\evil.example", "/%5Cevil.example", "/%2F%2Fevil.example", "/api/moon/chrome/bootstrap", "/login"]) {
    const unsafePayload = await fetch(`${baseUrl}/api/auth/discord/url?returnTo=${encodeURIComponent(unsafeReturnTo)}`)
      .then((response) => response.json());
    assert.equal(unsafePayload.returnTo, "/");
  }

  const missingStateResponse = await fetch(`${baseUrl}/api/auth/discord/callback?code=test-oauth-code`);
  assert.equal(missingStateResponse.status, 403);
  assert.match((await missingStateResponse.json()).error, /OAuth state/i);

  const ownerClaim = await signInViaDiscord(baseUrl, `state=${encodeURIComponent(state)}`);
  assert.equal(ownerClaim.returnTo, "/browse?q=moon");
  const bootstrapStatus = await fetch(`${baseUrl}/api/auth/bootstrap-status`).then((response) => response.json());
  assert.equal(bootstrapStatus.ownerClaimed, true);
  assert.equal(Object.hasOwn(bootstrapStatus, "superuserId"), false);
  assert.equal(Object.hasOwn(bootstrapStatus, "ownerDiscordUserId"), false);
  const authEvents = await fetch(`${baseUrl.replace(String(sagePort), String(vaultPort))}/api/service/events?domain=auth`, {
    headers: {"Authorization": "Bearer sage-dev-token"}
  }).then((response) => response.json());
  assert.equal(authEvents[0].targetType, "session");
  assert.match(authEvents[0].targetId, /^session:[a-f0-9]{16}$/);
  assert.notEqual(authEvents[0].targetId, ownerClaim.token);
  const logoutResponse = await fetch(`${baseUrl}/api/auth/logout`, {
    method: "POST",
    headers: {"Authorization": `Bearer ${ownerClaim.token}`}
  });
  assert.equal(logoutResponse.status, 200);
  const authEventsAfterLogout = await fetch(`${baseUrl.replace(String(sagePort), String(vaultPort))}/api/service/events?domain=auth`, {
    headers: {"Authorization": "Bearer sage-dev-token"}
  }).then((response) => response.json());
  const logoutEvent = authEventsAfterLogout.find((event) => event.eventType === "logout");
  assert.match(logoutEvent.targetId, /^session:[a-f0-9]{16}$/);
  assert.notEqual(logoutEvent.targetId, ownerClaim.token);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage reports Discord callback token exchange failures with the failing auth phase", async () => {
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const discordCalls = installDiscordFetchStub(undefined, {tokenStatus: 500});

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const baseUrl = `http://127.0.0.1:${sageServer.address().port}`;

  try {
    const authUrlPayload = await fetch(`${baseUrl}/api/auth/discord/url`).then((response) => response.json());
    const state = new URL(authUrlPayload.oauthUrl).searchParams.get("state");
    const response = await fetch(`${baseUrl}/api/auth/discord/callback?code=test-oauth-code&state=${encodeURIComponent(state)}`);
    const payload = await response.json();

    assert.equal(response.status, 502);
    assert.equal(payload.phase, "discord-token");
    assert.equal(payload.error, "Discord token exchange failed. Please try again.");
    assert.equal(discordCalls.discordToken, 1);
    assert.equal(discordCalls.discordUser, 0);
  } finally {
    await closeServer(sageServer);
  }
});

test("sage completes Discord login when auth event persistence fails after session creation", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultBaseUrl = `http://127.0.0.1:${vaultServer.address().port}`;
  const vaultProxy = createVaultRouteFailureProxy({
    targetBaseUrl: vaultBaseUrl,
    shouldFail: (request) => request.method === "POST" && request.url === "/api/service/events"
  });
  vaultProxy.server.listen(0);

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultProxy.server.address().port}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const discordCalls = installDiscordFetchStub();
  const callbackLogs = [];
  const logger = {
    info(message, payload) {
      callbackLogs.push({level: "info", message, payload});
    },
    warn(message, payload) {
      callbackLogs.push({level: "warn", message, payload});
    },
    error(message, payload) {
      callbackLogs.push({level: "error", message, payload});
    }
  };

  const {app: sageApp} = await createSageApp({logger});
  const sageServer = sageApp.listen(0);
  const baseUrl = `http://127.0.0.1:${sageServer.address().port}`;

  try {
    const ownerClaim = await signInViaDiscord(baseUrl);
    assert.ok(ownerClaim.token);
    assert.equal(ownerClaim.user.role, "owner");
    assert.equal(discordCalls.discordToken, 1);
    assert.equal(discordCalls.discordUser, 1);
    assert.equal(vaultProxy.calls.bootstrapStatus, 1);
    assert.equal(vaultProxy.calls.getUserByDiscordId, 0);
    assert.equal(vaultProxy.calls.upsertDiscordUser, 1);
    assert.equal(vaultProxy.calls.createSession, 1);
    assert.equal(vaultProxy.calls.events, 1);
    assert.equal(vaultProxy.calls.failed, 1);

    const statusResponse = await fetch(`${baseUrl}/api/auth/status`, {
      headers: {"Authorization": `Bearer ${ownerClaim.token}`}
    });
    assert.equal(statusResponse.status, 200);
    const status = await statusResponse.json();
    assert.equal(status.user.discordUserId, "owner-1");

    const loggedPhaseEntries = callbackLogs
      .filter((entry) => entry.message === "Discord callback phase completed." || entry.message === "Discord callback phase failed.")
      .map((entry) => ({
        phase: entry.payload.phase,
        status: entry.message.endsWith("completed.") ? "completed" : "failed"
      }));
    assert.deepEqual(loggedPhaseEntries.map((entry) => entry.phase), [
      "discord-token",
      "discord-user",
      "vault-user",
      "vault-session",
      "auth-event"
    ]);
    assert.equal(loggedPhaseEntries.at(-1).status, "failed");
    const vaultUserSteps = callbackLogs
      .filter((entry) => entry.message === "Discord callback vault-user step completed.")
      .map((entry) => entry.payload.step);
    assert.deepEqual(vaultUserSteps, ["vault-bootstrap", "vault-owner-upsert"]);
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultProxy.server);
    await closeServer(vaultServer);
  }
});

test("sage creates existing-user sessions before fail-soft profile refresh", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultBaseUrl = `http://127.0.0.1:${vaultServer.address().port}`;
  const vaultProxy = createVaultRouteFailureProxy({
    targetBaseUrl: vaultBaseUrl,
    shouldFail: (request) => request.method === "PATCH" && request.url?.startsWith("/api/service/users/") && request.url.endsWith("/profile")
  });
  vaultProxy.server.listen(0);

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultProxy.server.address().port}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();
  const callbackLogs = [];
  const logger = {
    info(message, payload) {
      callbackLogs.push({level: "info", message, payload});
    },
    warn(message, payload) {
      callbackLogs.push({level: "warn", message, payload});
    },
    error(message, payload) {
      callbackLogs.push({level: "error", message, payload});
    }
  };

  const {app: sageApp} = await createSageApp({logger});
  const sageServer = sageApp.listen(0);
  const baseUrl = `http://127.0.0.1:${sageServer.address().port}`;

  try {
    const ownerClaim = await signInViaDiscord(baseUrl);
    assert.ok(ownerClaim.token);
    assert.equal(ownerClaim.user.role, "owner");

    const existingLogin = await signInViaDiscord(baseUrl);
    assert.ok(existingLogin.token);
    assert.equal(existingLogin.user.discordUserId, "owner-1");

    await waitForCondition(() => vaultProxy.calls.updateDiscordUserProfile === 1 && vaultProxy.calls.failed === 1);
    assert.equal(vaultProxy.calls.upsertDiscordUser, 1);
    assert.equal(vaultProxy.calls.getUserByDiscordId, 1);
    assert.equal(vaultProxy.calls.createSession, 2);

    const statusResponse = await fetch(`${baseUrl}/api/auth/status`, {
      headers: {"Authorization": `Bearer ${existingLogin.token}`}
    });
    assert.equal(statusResponse.status, 200);

    const vaultUserSteps = callbackLogs
      .filter((entry) => entry.message === "Discord callback vault-user step completed.")
      .map((entry) => entry.payload.step);
    assert.deepEqual(vaultUserSteps, [
      "vault-bootstrap",
      "vault-owner-upsert",
      "vault-bootstrap",
      "vault-existing-user"
    ]);
    assert.equal(
      callbackLogs.some((entry) => entry.message === "Discord callback phase failed." && entry.payload.phase === "vault-profile-update"),
      true
    );
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultProxy.server);
    await closeServer(vaultServer);
  }
});

test("sage reader session normalizes adjacent chapters to reading order", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: [descendingReaderTitle]});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);

  const readerSession = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/tomb-raider-king/chapter/tomb-raider-king-c252/session`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(readerSession.previousChapterId, "tomb-raider-king-c251");
  assert.equal(readerSession.nextChapterId, "tomb-raider-king-c253");
  assert.equal(readerSession.pageCount, 71);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage reader session recovers equivalent numeric chapter ids from the manifest", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;
  const paddedReaderTitle = {
    ...defaultLibraryTitle,
    id: "padded-reader-title",
    title: "Padded Reader Title",
    mediaType: "manga",
    libraryTypeLabel: "Manga",
    libraryTypeSlug: "manga",
    latestChapter: "2",
    chapterCount: 2,
    chaptersDownloaded: 2,
    chapters: [readyIngestChapter({
      id: "padded-reader-title-c002",
      label: "Chapter 2",
      chapterNumber: "2",
      pageCount: 9,
      releaseDate: "2026-04-22",
      available: true
    }), readyIngestChapter({
      id: "padded-reader-title-c001",
      label: "Chapter 1",
      chapterNumber: "1",
      pageCount: 7,
      releaseDate: "2026-04-21",
      available: true
    })]
  };

  const dependencyStub = await createDependencyStub({
    libraryTitles: [paddedReaderTitle],
    readerChapterTransientMisses: {
      "padded-reader-title/padded-reader-title-c002": 2
    },
    readerMissingChaptersAsHtml: true
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`
  };

  const readerSessionResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/padded-reader-title/chapter/padded-reader-title-c1/session`, {
    headers
  });
  const readerSession = await readerSessionResponse.json();
  assert.equal(readerSessionResponse.status, 200);
  assert.equal(readerSession.chapter.id, "padded-reader-title-c001");
  assert.equal(readerSession.pageCount, 7);
  assert.match(readerSession.pageBase, /padded-reader-title-c001\/page$/);

  const readerPages = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/padded-reader-title/chapter/padded-reader-title-c1/pages?cursor=0&pageSize=1&rev=${readerSession.pageRevision}`, {
    headers
  }).then((response) => response.json());
  assert.match(readerPages.pages[0].src, /padded-reader-title-c001\/page\/0\?rev=/);

  const transientSessionResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/padded-reader-title/chapter/padded-reader-title-c002/session`, {
    headers
  });
  const transientSession = await transientSessionResponse.json();
  assert.equal(transientSessionResponse.status, 200);
  assert.equal(transientSession.chapter.id, "padded-reader-title-c002");
  assert.equal(transientSession.pageCount, 9);

  const missingSessionResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/padded-reader-title/chapter/padded-reader-title-c999/session`, {
    headers
  });
  assert.equal(missingSessionResponse.status, 404);
  assert.match(missingSessionResponse.headers.get("cache-control") || "", /no-store/);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage keeps reader page responses bounded when Raven drops the image fetch", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryTitles: [ownerSmokeLibraryTitle],
    readerPageFetchFails: true
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);

  const readerPageResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/page/1`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  });
  assert.equal(readerPageResponse.status, 502);
  assert.match(readerPageResponse.headers.get("cache-control") || "", /no-store/);
  assert.deepEqual(await readerPageResponse.json(), {error: "Reader page stream failed."});

  const healthResponse = await fetch(`${baseUrl}/health`);
  assert.equal(healthResponse.status, 200);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage times out Raven reader page streams without wedging the route", async () => {
  const previousTimeout = process.env.SCRIPTARR_RAVEN_READER_PAGE_TIMEOUT_MS;
  process.env.SCRIPTARR_RAVEN_READER_PAGE_TIMEOUT_MS = "50";
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryTitles: [ownerSmokeLibraryTitle],
    readerPageHangs: true
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);

  try {
    const readerPageResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/page/1`, {
      headers: {
        "Authorization": `Bearer ${ownerClaim.token}`
      }
    });
    assert.equal(readerPageResponse.status, 502);
    assert.match(readerPageResponse.headers.get("cache-control") || "", /no-store/);
    assert.deepEqual(await readerPageResponse.json(), {error: "Reader page stream failed."});
    await waitForCondition(() => dependencyStub.calls.readerPageAborted === 1);
    assert.equal(dependencyStub.calls.readerPageAborted, 1);

    const healthResponse = await fetch(`${baseUrl}/health`);
    assert.equal(healthResponse.status, 200);
  } finally {
    if (previousTimeout == null) {
      delete process.env.SCRIPTARR_RAVEN_READER_PAGE_TIMEOUT_MS;
    } else {
      process.env.SCRIPTARR_RAVEN_READER_PAGE_TIMEOUT_MS = previousTimeout;
    }
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage signs in the first owner through the Discord callback and moderates requests", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: [ownerSmokeLibraryTitle]});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);

  assert.ok(ownerClaim.token);
  assert.equal(ownerClaim.user.role, "owner");

  const request = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      query: "dandadan",
      requestType: "webtoon",
      notes: "Need the latest chapters.",
      selectedMetadata: {
        provider: "mangadex",
        providerSeriesId: "md-1",
        title: "Dandadan"
      }
    })
  }).then((response) => response.json());

  assert.equal(request.status, "pending");
  assert.equal(request.details.selectedDownload, null);

  const reviewOptions = await fetch(`${baseUrl}/api/moon-v3/admin/requests/download-options`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      query: "dandadan",
      selectedMetadata: request.details.selectedMetadata
    })
  }).then((response) => response.json());
  assert.equal(reviewOptions.results.length, 1);

  const reviewed = await fetch(`${baseUrl}/api/moon-v3/admin/requests/${request.id}/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      expectedRevision: request.revision,
      comment: "Sent to Raven after moderation.",
      selectedMetadata: request.details.selectedMetadata,
      selectedDownload: reviewOptions.results[0]
    })
  }).then((response) => response.json());

  assert.equal(reviewed.request.status, "queued");
  assert.equal(reviewed.request.details.selectedDownload.providerId, "weebcentral");
  assert.equal(dependencyStub.calls.queue, 1);

  const denyCandidate = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      query: "not a match",
      requestType: "manga",
      notes: "This should be denied.",
      selectedMetadata: {
        provider: "mangadex",
        providerSeriesId: "md-deny",
        title: "Wrong Match"
      }
    })
  }).then((response) => response.json());

  const blankDenial = await fetch(`${baseUrl}/api/moon-v3/admin/requests/${denyCandidate.id}/deny`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({expectedRevision:denyCandidate.revision,comment: ""})
  });
  assert.equal(blankDenial.status, 400);

  const denied = await fetch(`${baseUrl}/api/moon-v3/admin/requests/${denyCandidate.id}/deny`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({expectedRevision:denyCandidate.revision,comment: "Wrong edition."})
  }).then((response) => response.json());
  assert.equal(denied.status, "denied");
  assert.equal(denied.moderatorComment, "Wrong edition.");
  assert.equal(denied.timeline.some((entry) => entry.type === "denied" && entry.message === "Wrong edition."), true);

  const adminRequests = await fetch(`${baseUrl}/api/moon-v3/admin/requests`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(adminRequests.counts.total, 2);
  assert.equal(adminRequests.counts.queued, 1);
  assert.equal(adminRequests.counts.closed, 1);
  assert.equal(adminRequests.counts.needsReview, 0);
  assert.equal(typeof adminRequests.requests[0].revision, "number");
  const requestEvents = await fetch(`${baseUrl}/api/moon-v3/admin/events?domain=requests`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(requestEvents.events.some((event) =>
    event.eventType === "request-denied"
    && event.targetId === String(denyCandidate.id)
  ), true);

  const oracleSettings = await fetch(`${baseUrl}/api/admin/settings/oracle`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(oracleSettings.provider, "openai");
  assert.equal(oracleSettings.enabled, false);

  const moonLibrary = await fetch(`${baseUrl}/api/moon-v3/user/library`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  const libraryCardCallsAfterFullLibrary = dependencyStub.calls.libraryCard;

  assert.equal(moonLibrary.titles[0].title, ownerSmokeLibraryTitle.title);
  const coverSourceDenied = await fetch(`${baseUrl}/api/moon-v3/user/library/cover/${ownerSmokeLibraryTitle.id}/source`);
  assert.equal(coverSourceDenied.status, 401);
  await seedVaultRavenTitle(vaultPort, ownerSmokeLibraryTitle);
  const coverSourceResponse = await fetch(`${baseUrl}/api/moon-v3/user/library/cover/${ownerSmokeLibraryTitle.id}/source`, {
    headers: {"Authorization": `Bearer ${ownerClaim.token}`}
  });
  assert.equal(coverSourceResponse.status, 200);
  assert.equal(coverSourceResponse.headers.get("cache-control"), "no-store");
  assert.equal((await coverSourceResponse.json()).coverUrl, ownerSmokeLibraryTitle.coverUrl);

  await seedVaultRavenTitle(vaultPort, ownerSmokeLibraryTitle);
  await fetch(`http://127.0.0.1:${vaultPort}/api/service/progress`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer vault-dev-token"
    },
    body: JSON.stringify({
      mediaId: ownerSmokeLibraryTitle.id,
      discordUserId: "owner-1",
      chapterLabel: ownerSmokeLibraryTitle.chapters[0].label,
      positionRatio: 0.5,
      bookmark: {
        chapterId: ownerSmokeLibraryTitle.chapters[0].id,
        pageIndex: 8
      }
    })
  });

  const moonCardLibrary = await fetch(`${baseUrl}/api/moon-v3/user/library?view=card&pageSize=1`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(moonCardLibrary.titles[0].title, ownerSmokeLibraryTitle.title);
  assert.equal(Object.hasOwn(moonCardLibrary.titles[0], "chapters"), false);
  assert.equal(Object.hasOwn(moonCardLibrary.titles[0], "downloadRoot"), false);
  assert.equal(moonCardLibrary.titles[0].readerTarget.kind, "continue");
  assert.equal(moonCardLibrary.titles[0].readerTarget.chapterId, ownerSmokeLibraryTitle.chapters[0].id);
  assert.equal(moonCardLibrary.titles[0].readerTarget.pageIndex, 8);
  assert.equal(moonCardLibrary.pageInfo.pageSize, 1);
  assert.equal(dependencyStub.calls.library, 0);
  assert.equal(dependencyStub.calls.libraryCard, libraryCardCallsAfterFullLibrary);

  const overview = await fetch(`${baseUrl}/api/moon-v3/admin/overview`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(overview.counts.titles, 1);

  const adminStatus = await fetch(`${baseUrl}/api/admin/status`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(adminStatus.services.warden.service, "scriptarr-warden-health");
  assert.equal(adminStatus.summaries.warden.bootstrap.managedNetworkName, "scriptarr-network-bootstrap");
  assert.equal(adminStatus.summaries.warden.runtime.managedNetworkName, "scriptarr-network-runtime");

  const progress = await fetch(`${baseUrl}/api/reader/progress`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      mediaId: ownerSmokeLibraryTitle.id,
      chapterLabel: ownerSmokeLibraryTitle.chapters[0].label,
      positionRatio: 0.5,
      bookmark: {
        chapterId: ownerSmokeLibraryTitle.chapters[0].id,
        pageIndex: 8
      }
    })
  }).then((response) => response.json());

  assert.equal(progress.mediaId, ownerSmokeLibraryTitle.id);

  const systemStatus = await fetch(`${baseUrl}/api/moon-v3/admin/system/status`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(systemStatus.services.warden.service, "scriptarr-warden-health");
  assert.equal(systemStatus.bootstrap, null);
  assert.equal(systemStatus.runtime, null);
  assert.equal(systemStatus.groups.some((group) => group.id === "oracle"), true);
  assert.equal(systemStatus.summary.notProbed > 0, true);
  assert.equal(systemStatus.contentReset, undefined);
  assert.equal(
    systemStatus.groups.find((group) => group.id === "raven").endpoints.find((endpoint) => endpoint.path === "/v1/library?view=card&pageSize=1").probeStatus,
    "pending"
  );
  const systemStatusRuntime = await fetch(`${baseUrl}/api/moon-v3/admin/system/status/runtime`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(systemStatusRuntime.bootstrap.managedNetworkName, "scriptarr-network-bootstrap");
  assert.equal(systemStatusRuntime.runtime.managedNetworkName, "scriptarr-network-runtime");
  assert.equal(systemStatusRuntime.runtime.mysql.mode, "selfhost");

  const tasks = await fetch(`${baseUrl}/api/moon-v3/admin/system/tasks`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(tasks.tasks.some((task) => task.taskId === "update-check"), true);
  assert.equal(tasks.tasks.some((task) => task.taskId === "event-retention-prune"), true);

  const taskPreview = await fetch(`${baseUrl}/api/moon-v3/admin/system/tasks/update-check/preview`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      cronExpression: "0 */6 * * *",
      timezone: "UTC"
    })
  }).then((response) => response.json());
  assert.equal(taskPreview.valid, true);
  assert.equal(taskPreview.nextRuns.length > 0, true);

  const aiStatus = await fetch(`${baseUrl}/api/moon-v3/admin/system/ai`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(aiStatus.oracle.provider, "openai");
  assert.equal(aiStatus.localAiProfile, undefined);
  assert.equal(aiStatus.modelOptions, undefined);
  assert.equal(dependencyStub.calls.modelOptions, 0);

  const aiRuntime = await fetch(`${baseUrl}/api/moon-v3/admin/system/ai/runtime`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(aiRuntime.localAiProfile.selectedProfile, "embedded");
  assert.equal(aiRuntime.localAi.installed, false);
  assert.equal(dependencyStub.calls.localAiProfile, 1);

  const unauthenticatedModels = await fetch(`${baseUrl}/api/moon-v3/admin/system/ai/models?provider=localai`);
  assert.equal(unauthenticatedModels.status, 401);

  const aiLocalAiModels = await fetch(`${baseUrl}/api/moon-v3/admin/system/ai/models?provider=localai`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(aiLocalAiModels.provider, "localai");
  assert.equal(aiLocalAiModels.models[0].id, "Hermes-3-Llama-3.1-8B-Q4_K_S.gguf");

  const aiLocalAiStart = await fetch(`${baseUrl}/api/moon-v3/admin/system/ai/localai/start`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      localAiProfileKey: "nvidia",
      localAiImageMode: "preset",
      localAiCustomImage: ""
    })
  }).then((response) => response.json());
  assert.equal(aiLocalAiStart.ok, true);

  const aiTest = await fetch(`${baseUrl}/api/moon-v3/admin/system/ai/test`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      message: "ping"
    })
  }).then((response) => response.json());
  assert.equal(aiTest.reply, "stubbed:ping");

  const logs = await fetch(`${baseUrl}/api/moon-v3/admin/system/logs?service=scriptarr-moon&level=error&lines=25&q=needle`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(logs.selectedService, "scriptarr-moon");
  assert.equal(logs.redacted, true);
  assert.match(logs.entries[0].message, /needle/);

  await fetch(`${process.env.SCRIPTARR_VAULT_BASE_URL}/api/service/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer sage-dev-token"
    },
    body: JSON.stringify({
      domain: "system",
      eventType: "update-check",
      severity: "warning",
      actorType: "admin",
      actorId: "owner-1",
      targetType: "service",
      targetId: "scriptarr-moon",
      message: "Needle update event."
    })
  });
  const events = await fetch(`${baseUrl}/api/moon-v3/admin/system/events?domain=system&eventType=update-check&severity=warning&targetType=service&q=Needle`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].targetId, "scriptarr-moon");

  const updates = await fetch(`${baseUrl}/api/moon-v3/admin/system/updates`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(updates.services[0].updateAvailable, true);
  const checkedUpdates = await fetch(`${baseUrl}/api/moon-v3/admin/system/updates/check`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      services: ["scriptarr-moon"]
    })
  }).then((response) => response.json());
  assert.equal(checkedUpdates.checkedAt, "2026-04-25T10:03:00.000Z");
  const installUpdates = await fetch(`${baseUrl}/api/moon-v3/admin/system/updates/install`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    },
    body: JSON.stringify({
      services: ["scriptarr-moon"]
    })
  }).then((response) => response.json());
  assert.equal(installUpdates.job.status, "running");

  const home = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(home.continueReading[0].titleId, ownerSmokeLibraryTitle.id);
  assert.equal(home.continueReading[0].title, ownerSmokeLibraryTitle.title);
  assert.equal(home.continueReading[0].coverAccent, ownerSmokeLibraryTitle.coverAccent);
  assert.equal(home.continueReading[0].coverUrl, ownerSmokeLibraryTitle.coverUrl);
  assert.equal(home.continueReading[0].bookmark.chapterId, ownerSmokeLibraryTitle.chapters[0].id);
  assert.equal(home.continueReading[0].readerTarget.kind, "continue");
  assert.equal(home.continueReading[0].readerTarget.chapterId, ownerSmokeLibraryTitle.chapters[0].id);
  assert.equal(home.continueReading[0].readerTarget.pageIndex, 8);
  assert.equal(home.shelves[0].title, "Your Bookshelf");
  assert.equal(home.shelves[1].title, "Recently added to Webtoon");
  assert.ok(dependencyStub.calls.health >= 1);
  assert.ok(dependencyStub.calls.bootstrap >= 1);
  assert.ok(dependencyStub.calls.runtime >= 1);
  assert.equal(dependencyStub.calls.logs, 1);
  assert.ok(dependencyStub.calls.updatesList >= 1);
  assert.equal(dependencyStub.calls.updatesCheck, 1);
  assert.equal(dependencyStub.calls.updatesInstall, 1);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage keeps Moon card routes available when Vault reader targets fail", async () => {
  let vaultServer;
  let vaultProxyServer;
  let sageServer;
  let dependencyStub;
  try {
    const {app: vaultApp} = await createVaultApp();
    vaultServer = vaultApp.listen(0);
    const vaultPort = vaultServer.address().port;
    const vaultProxy = createVaultReaderTargetFailureProxy({
      targetBaseUrl: `http://127.0.0.1:${vaultPort}`
    });
    vaultProxyServer = vaultProxy.server;
    vaultProxyServer.listen(0);
    const vaultProxyPort = vaultProxyServer.address().port;

    dependencyStub = await createDependencyStub({libraryTitles: [ownerSmokeLibraryTitle]});
    dependencyStub.server.listen(0);
    const dependencyPort = dependencyStub.server.address().port;

    process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultProxyPort}`;
    process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
    process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
    process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

    installDiscordFetchStub();

    const {app: sageApp} = await createSageApp();
    sageServer = sageApp.listen(0);
    const sagePort = sageServer.address().port;
    const baseUrl = `http://127.0.0.1:${sagePort}`;
    const ownerClaim = await signInViaDiscord(baseUrl);
    const headers = {
      "Authorization": `Bearer ${ownerClaim.token}`
    };
    await seedVaultRavenTitle(vaultPort, ownerSmokeLibraryTitle);

    const homeResponse = await fetch(`${baseUrl}/api/moon-v3/user/home`, {headers});
    const home = await homeResponse.json();
    assert.equal(homeResponse.status, 200);
    assert.equal(home.latestTitles[0].title, ownerSmokeLibraryTitle.title);
    assert.equal(Object.hasOwn(home.latestTitles[0], "readerTarget"), false);

    const libraryResponse = await fetch(`${baseUrl}/api/moon-v3/user/library?view=card&pageSize=1`, {headers});
    const library = await libraryResponse.json();
    assert.equal(libraryResponse.status, 200);
    assert.equal(library.titles[0].title, ownerSmokeLibraryTitle.title);
    assert.equal(Object.hasOwn(library.titles[0], "readerTarget"), false);
    assert.equal(vaultProxy.calls.readerTargets >= 2, true);
  } finally {
    await Promise.all([
      sageServer,
      vaultProxyServer,
      vaultServer,
      dependencyStub?.server
    ].filter(Boolean).map((server) => closeServer(server)));
  }
});

test("sage treats Raven's immediate linked-request queue sync as approval success", async () => {
  let vaultServer;
  let sageServer;
  let dependencyStub;
  try {
    const {app: vaultApp} = await createVaultApp();
    vaultServer = vaultApp.listen(0);
    const vaultPort = vaultServer.address().port;

    dependencyStub = await createDependencyStub({
      libraryTitles: [ownerSmokeLibraryTitle],
      syncLinkedRequestOnQueue: true
    });
    dependencyStub.server.listen(0);
    const dependencyPort = dependencyStub.server.address().port;

    process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
    process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
    process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
    process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

    installDiscordFetchStub();

    const {app: sageApp} = await createSageApp();
    sageServer = sageApp.listen(0);
    const sagePort = sageServer.address().port;
    const baseUrl = `http://127.0.0.1:${sagePort}`;
    const ownerClaim = await signInViaDiscord(baseUrl);
    const headers = {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${ownerClaim.token}`
    };

    const request = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: "dandadan",
        requestType: "webtoon",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-race",
          title: "Dandadan"
        }
      })
    }).then((response) => response.json());

    const reviewOptions = await fetch(`${baseUrl}/api/moon-v3/admin/requests/download-options`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: "dandadan",
        selectedMetadata: request.details.selectedMetadata
      })
    }).then((response) => response.json());

    const reviewedResponse = await fetch(`${baseUrl}/api/moon-v3/admin/requests/${request.id}/approve`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        expectedRevision: request.revision,
      comment: "Sent to Raven after moderation.",
        expectedRevision: request.revision,
        selectedMetadata: request.details.selectedMetadata,
        selectedDownload: reviewOptions.results[0]
      })
    });
    const reviewed = await reviewedResponse.json();

    assert.equal(reviewedResponse.status, 202);
    assert.equal(reviewed.request.status, "queued");
    assert.equal(reviewed.request.details.taskId, "task-queued-1");
    assert.equal(reviewed.request.details.selectedDownload.providerId, "weebcentral");
    assert.equal(dependencyStub.calls.queue, 1);
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub?.server);
  }
});

test("sage keeps Moon library routes empty when Raven has no imported titles", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);

  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`
  };

  const legacyLibrary = await fetch(`${baseUrl}/api/library`, {headers}).then((response) => response.json());
  assert.deepEqual(legacyLibrary.library, []);

  const moonLibrary = await fetch(`${baseUrl}/api/moon-v3/user/library`, {headers}).then((response) => response.json());
  assert.deepEqual(moonLibrary, {titles: []});

  const overview = await fetch(`${baseUrl}/api/moon-v3/admin/overview`, {headers}).then((response) => response.json());
  assert.equal(overview.counts.titles, 0);
  assert.equal(overview.counts.missingChapters, 0);
  assert.equal(overview.counts.metadataGaps, 0);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage keeps admin overview available when the Raven task feed fails", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryTitles: [defaultLibraryTitle],
    downloadTasksStatus: 503
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/raven/titles/${defaultLibraryTitle.id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer vault-dev-token"
    },
    body: JSON.stringify(defaultLibraryTitle)
  });

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const response = await fetch(`${baseUrl}/api/moon-v3/admin/overview`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  });
  const overview = await response.json();

  assert.equal(response.status, 200);
  assert.equal(overview.counts.titles, 1);
  assert.equal(overview.counts.activeTasks, 0);
  assert.deepEqual(overview.queue, []);
  assert.match(overview.degraded.queue.error, /Raven tasks unavailable/);
  assert.equal(dependencyStub.calls.ingestTasks, 0);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage keeps admin overview bounded without the Raven library feed", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryDelayMs: 3000
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/raven/titles/${defaultLibraryTitle.id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer vault-dev-token"
    },
    body: JSON.stringify(defaultLibraryTitle)
  });

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const startedAt = Date.now();
  const response = await fetch(`${baseUrl}/api/moon-v3/admin/overview`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  });
  const overview = await response.json();
  const durationMs = Date.now() - startedAt;

  assert.equal(response.status, 200);
  assert.equal(overview.counts.titles, 1);
  assert.equal(overview.titles[0].id, defaultLibraryTitle.id);
  assert.equal(overview.degraded?.library, undefined);
  assert.ok(durationMs < 1200, `overview should stay bounded, got ${durationMs}ms`);
  assert.equal(dependencyStub.calls.library, 0);
  assert.equal(dependencyStub.calls.health, 0);
  assert.ok(dependencyStub.calls.runtime >= 1);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage brokers admin import and ingest workflows as separate Raven surfaces", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryTitles: [{
      ...defaultLibraryTitle,
      ingestStatus: "ready",
      ingestedChapterCount: 2
    }],
    ingestOverview: {
      summary: {total: 1, ready: 1, failed: 0, pending: 0},
      hardware: {profile: "nvidia-avif", state: "ready", encoder: "ffmpeg/av1_nvenc"},
      runs: {
        active: [{
          runId: "ingestrun_active",
          status: "running",
          active: true,
          libraryTypeSlug: "webtoon",
          libraryTypeLabel: "Webtoon",
          format: "avif",
          mode: "avif-force-rebuild",
          counts: {totalTitles: 4, completedTitles: 1, failedTitles: 0, remainingTitles: 3},
          percent: 25,
          etaMinutes: 12,
          runtime: {
            schedulerState: "running",
            workerActive: true,
            needsRecovery: false,
            queuedPosition: 0,
            lastProgressAt: "2026-05-24T08:00:00.000Z"
          },
          current: {
            taskId: "task-1",
            titleId: "dan-da-dan",
            titleName: "Dandadan",
            status: "running"
          },
          tasks: [{taskId: "should-not-leak"}],
          completedTitleIds: ["old-id"],
          updatedAt: "2026-05-24T08:00:00.000Z"
        }],
        recent: []
      },
      titles: [{
        id: "dan-da-dan",
        title: "Dandadan",
        libraryTypeSlug: "webtoon",
        ingestStatus: "ready",
        ingestedChapterCount: 2,
        chapterCount: 166
      }]
    }
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const importPage = await fetch(`${baseUrl}/api/moon-v3/admin/import`, {headers}).then((response) => response.json());
  assert.equal(importPage.summary.stagingRoot, "/downloads/import-staging");
  assert.equal(importPage.summary.canonicalRoot, "/downloads/downloaded");
  assert.equal(importPage.summary.ingestedRoot, "/downloads/ingested");
  assert.equal(importPage.titles[0].ingestStatus, "ready");

  const importResponse = await fetch(`${baseUrl}/api/moon-v3/admin/import`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      titleName: "Manual Import Title",
      libraryType: "Manga",
      chapters: [{sourcePath: "/downloads/import-staging/manual/title-c1.cbz", chapterNumber: "1"}]
    })
  });
  const importResult = await importResponse.json();
  assert.equal(importResponse.status, 202);
  assert.equal(importResult.importedChapters, 1);
  assert.equal(dependencyStub.calls.importLibrary, 1);

  const ingestPage = await fetch(`${baseUrl}/api/moon-v3/admin/ingest`, {headers}).then((response) => response.json());
  assert.equal(ingestPage.hardware.state, "ready");
  assert.equal(ingestPage.summary.ready, 1);
  assert.equal(ingestPage.runs.active[0].runId, "ingestrun_active");
  assert.equal(ingestPage.runs.active[0].counts.totalTitles, 4);
  assert.equal(ingestPage.runs.active[0].runtime.schedulerState, "running");
  assert.equal(ingestPage.runs.active[0].runtime.workerActive, true);
  assert.equal(ingestPage.runs.active[0].current.titleName, "Dandadan");
  assert.equal(ingestPage.runs.active[0].actions.cancel, true);
  assert.equal(ingestPage.runs.active[0].completedTitleIds, undefined);
  assert.equal(ingestPage.runs.active[0].tasks, undefined);

  const retryResponse = await fetch(`${baseUrl}/api/moon-v3/admin/ingest/dan-da-dan/retry`, {
    method: "POST",
    headers
  });
  const retryResult = await retryResponse.json();
  assert.equal(retryResponse.status, 202);
  assert.equal(retryResult.ingestStatus, "running");
  assert.equal(dependencyStub.calls.ingestRetry, 1);
  assert.equal(dependencyStub.calls.ingestOverview >= 2, true);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage starts durable type ingest runs for admin ingest retry all", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    ingestOverview: {
      summary: {total: 4, ready: 1, failed: 1, pending: 2},
      hardware: {profile: "nvidia-avif", state: "ready", encoder: "ffmpeg/av1_nvenc"},
      titles: [{
        id: "dan-da-dan",
        title: "Dandadan",
        libraryTypeSlug: "webtoon",
        ingestStatus: "pending",
        ingestedChapterCount: 0,
        chapterCount: 166
      }, {
        id: "tower-of-god",
        title: "Tower of God",
        libraryTypeSlug: "webtoon",
        ingestStatus: "failed",
        ingestedChapterCount: 2,
        chapterCount: 600
      }, {
        id: "solo-leveling",
        title: "Solo Leveling",
        libraryTypeSlug: "manhwa",
        ingestStatus: "pending",
        ingestedChapterCount: 0,
        chapterCount: 200
      }, {
        id: "ready-title",
        title: "Ready Title",
        libraryTypeSlug: "manga",
        ingestStatus: "ready",
        ingestedChapterCount: 14,
        chapterCount: 14
      }]
    }
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const response = await fetch(`${baseUrl}/api/moon-v3/admin/ingest/retry-all`, {
    method: "POST",
    headers
  });
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.retryableTitleCount, 3);
  assert.equal(payload.startedCount, 2);
  assert.equal(payload.failedCount, 0);
  assert.equal(payload.supersededCount, 1);
  assert.equal(payload.runs[0].runtime.schedulerState, "waiting");
  assert.equal(dependencyStub.calls.ingestRunRestart, 1);
  assert.equal(dependencyStub.calls.ingestRunCreate, 0);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage routes queue retries for ingest tasks without using download removal", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    downloadTasks: [{
      taskId: "download-failed",
      failureCode: "source_lookup_failed",
      details: {bulkRunId: "bulk-owned-run"},
      titleId: "download-title",
      titleName: "Download Title",
      providerId: "weebcentral",
      requestType: "manga",
      status: "failed",
      updatedAt: "2026-04-25T00:00:00.000Z"
    }],
    ingestTasks: [{
      taskId: "raven-ingest-manual-title",
      titleId: "manual-title",
      titleName: "Manual Title",
      providerId: "raven-ingest",
      requestType: "manga",
      status: "failed",
      details: {
        kind: "library-ingest",
        recoveryAction: "retry-ingest"
      },
      updatedAt: "2026-04-25T00:00:00.000Z"
    }],
    ingestRunSummaries: {
      active: [{
        runId: "ingestrun_queue_visible",
        status: "running",
        active: true,
        libraryTypeSlug: "oel",
        libraryTypeLabel: "OEL",
        format: "avif",
        mode: "avif-force-rebuild",
        counts: {totalTitles: 13, completedTitles: 5, failedTitles: 0, remainingTitles: 8},
        percent: 38,
        runtime: {schedulerState: "waiting", workerActive: false, needsRecovery: false, queuedPosition: 2, blockedByRunId: "ingestrun_running"},
        current: {taskId: "task-queue", titleId: "age-matters", titleName: "Age Matters", status: "queued"},
        updatedAt: "2026-05-24T08:15:00.000Z"
      }]
    }
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const queuePayload = await fetch(`${baseUrl}/api/moon-v3/admin/activity/queue`, {headers}).then((response) => response.json());
  assert.equal(queuePayload.ingestRuns[0].runId, "ingestrun_queue_visible");
  assert.equal(queuePayload.ingestRuns[0].counts.totalTitles, 13);
  assert.equal(queuePayload.ingestRuns[0].runtime.schedulerState, "waiting");
  assert.equal(queuePayload.ingestRuns[0].runtime.queuedPosition, 2);
  assert.equal(queuePayload.ingestRuns[0].current.titleName, "Age Matters");
  assert.equal(queuePayload.ingestRuns[0].tasks, undefined);
  assert.equal(queuePayload.stats.ingestRunCount, 1);
  assert.equal(queuePayload.running.length, 0);
  assert.equal(queuePayload.needsAttention.length, 2);
  const ownedFailure = queuePayload.needsAttention.find(task => task.taskId === "download-failed");
  assert.equal(ownedFailure.bulkRunId, "bulk-owned-run");
  assert.equal(ownedFailure.details.failureCode, "source_lookup_failed");

  const resumeRun = await fetch(`${baseUrl}/api/moon-v3/admin/ingest/runs/ingestrun_queue_visible/resume`, {
    method: "POST",
    headers
  });
  const resumePayload = await resumeRun.json();
  assert.equal(resumeRun.status, 202);
  assert.equal(resumePayload.runtime.schedulerState, "waiting");

  const cancelRun = await fetch(`${baseUrl}/api/moon-v3/admin/ingest/runs/ingestrun_queue_visible/cancel`, {
    method: "POST",
    headers
  });
  const cancelPayload = await cancelRun.json();
  assert.equal(cancelRun.status, 200);
  assert.equal(cancelPayload.status, "cancelled");
  assert.deepEqual(dependencyStub.calls.ingestRunActions.map((entry) => entry.action), ["resume", "cancel"]);

  const ingestRetry = await fetch(`${baseUrl}/api/moon-v3/admin/activity/queue/raven-ingest-manual-title/retry`, {
    method: "POST",
    headers
  }).then((response) => response.json());
  assert.equal(ingestRetry.id, "manual-title");
  assert.equal(dependencyStub.calls.ingestRetry, 1);
  assert.equal(dependencyStub.calls.downloadRetry, 0);

  const downloadRetry = await fetch(`${baseUrl}/api/moon-v3/admin/activity/queue/download-failed/retry`, {
    method: "POST",
    headers
  }).then((response) => response.json());
  assert.equal(downloadRetry.taskId, "download-failed");
  assert.equal(dependencyStub.calls.downloadRetry, 1);

  const ingestRemove = await fetch(`${baseUrl}/api/moon-v3/admin/activity/queue/raven-ingest-manual-title/remove`, {
    method: "POST",
    headers
  });
  assert.equal(ingestRemove.status, 409);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage exposes wanted metadata and missing chapter workflows", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const gapTitle = {
    ...defaultLibraryTitle,
    id: "needs-metadata",
    title: "Needs Metadata",
    coverUrl: "",
    summary: "",
    tags: [],
    aliases: [],
    metadataProvider: "",
    metadataMatchedAt: "",
    chapterCount: 10,
    chaptersDownloaded: 7,
    qualityStatus: "possible_missing_page",
    partialChapterCount: 1,
    chapters: [{id: "damaged-197", chapterNumber: "197", label: "Chapter 197", available: true,
      sourceUrl: "https://weebcentral.com/chapters/ABC", qualityStatus: "possible_missing_page",
      expectedPageCount: 9, missingPageCount: 1, missingPages: [3], qualityNotes: ["Source image unavailable"]}]
  };
  await seedVaultRavenTitle(vaultPort, defaultLibraryTitle);
  await seedVaultRavenTitle(vaultPort, gapTitle);
  const dependencyStub = await createDependencyStub({
    libraryTitles: [defaultLibraryTitle, gapTitle]
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const missing = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/missing-chapters`, {headers}).then((response) => response.json());
  assert.equal(missing.counts.totalTitles, 2);
  assert.equal(missing.counts.affectedTitles, 2);
  assert.equal(missing.counts.totalMissing, 163);
  assert.equal(missing.counts.totalMissingPages, 1);
  const damaged = missing.entries.find(title => title.id === gapTitle.id);
  assert.equal(damaged.qualityStatus, "possible_missing_page");
  assert.equal(damaged.partialChapterCount, 1);
  assert.deepEqual(damaged.damagedChapters.map(chapter => ({id: chapter.id, sourceUrl: chapter.sourceUrl, missingPages: chapter.missingPages, expectedPageCount: chapter.expectedPageCount})),
    [{id: "damaged-197", sourceUrl: "https://weebcentral.com/chapters/ABC", missingPages: [3], expectedPageCount: 9}]);
  const canonicalMissing = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/missing-content`, {headers}).then(response => response.json());
  assert.deepEqual(canonicalMissing, missing);

  const metadata = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/metadata`, {headers}).then((response) => response.json());
  assert.equal(metadata.counts.total, 1);
  assert.equal(metadata.counts.missingProvider, 1);
  assert.equal(metadata.counts.missingMatchedAt, 1);
  assert.equal(metadata.counts.missingSummary, 1);
  assert.equal(metadata.counts.missingAliases, 1);
  assert.equal(metadata.counts.missingTags, 1);
  assert.equal(metadata.counts.missingCover, 1);

  const legacyMetadata = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/metadata-gaps`, {headers}).then((response) => response.json());
  assert.equal(legacyMetadata.counts.total, metadata.counts.total);

  const search = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/metadata/needs-metadata/search?query=Needs%20Metadata`, {
    headers
  }).then((response) => response.json());
  assert.equal(search.results[0].provider, "mangadex");
  assert.equal(dependencyStub.calls.metadataSearchUrls.some((url) => url.includes("libraryId=needs-metadata")), true);

  const invalidIdentify = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/metadata/needs-metadata/identify`, {
    method: "POST",
    headers,
    body: JSON.stringify({selectedMetadata: {provider: "mangadex"}})
  });
  assert.equal(invalidIdentify.status, 400);

  const identify = await fetch(`${baseUrl}/api/moon-v3/admin/wanted/metadata/needs-metadata/identify`, {
    method: "POST",
    headers,
    body: JSON.stringify({selectedMetadata: search.results[0]})
  }).then((response) => response.json());
  assert.equal(identify.result.ok, true);
  assert.equal(identify.title.metadataProvider, "mangadex");
  assert.equal(dependencyStub.calls.metadataIdentify, 1);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage round-trips Moon branding and exposes typed Moon reader payloads", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/raven/titles/${defaultLibraryTitle.id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer vault-dev-token"
    },
    body: JSON.stringify(defaultLibraryTitle)
  });

  const initialBranding = await fetch(`${baseUrl}/api/admin/settings/moon/branding`, {
    headers
  }).then((response) => response.json());
  assert.equal(initialBranding.siteName, "Scriptarr");

  const savedBrandingResponse = await fetch(`${baseUrl}/api/admin/settings/moon/branding`, {
    method: "PUT",
    headers,
    body: JSON.stringify({siteName: "  Pax Library  "})
  });
  const savedBranding = await savedBrandingResponse.json();

  assert.equal(savedBrandingResponse.status, 200);
  assert.equal(savedBranding.siteName, "Pax Library");

  const savedV3BrandingResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/branding`, {
    method: "PUT",
    headers,
    body: JSON.stringify({siteName: "  Pax-Kun  "})
  });
  const savedV3Branding = await savedV3BrandingResponse.json();
  assert.equal(savedV3BrandingResponse.status, 200);
  assert.equal(savedV3Branding.branding.siteName, "Pax-Kun");
  assert.equal(savedV3Branding.publicBranding.siteName, "Pax-Kun");

  const publicBranding = await fetch(`${baseUrl}/api/moon-v3/public/branding`).then((response) => response.json());
  assert.equal(publicBranding.siteName, "Pax-Kun");

  const aggregatedSettings = await fetch(`${baseUrl}/api/moon-v3/admin/settings`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(aggregatedSettings.branding.siteName, "Pax-Kun");
  assert.equal(aggregatedSettings.publicBranding.siteName, "Pax-Kun");
  assert.equal(aggregatedSettings.databaseOverview, null);
  assert.equal(aggregatedSettings.toastSettings.effective.actionToasts, true);
  assert.equal(aggregatedSettings.ravenDownloadRuntime.activeTitleDownloads, 2);
  const settingsRuntime = await fetch(`${baseUrl}/api/moon-v3/admin/settings/runtime`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(settingsRuntime.databaseOverview.tables.some((table) => table.name === "settings" && table.editable), true);
  assert.equal(typeof settingsRuntime.discordRuntime.connected, "boolean");

  const savedVpnResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/vpn`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      enabled: true,
      region: "ca_toronto",
      piaUsername: "captain",
      piaPassword: "secret-vpn-password"
    })
  });
  const savedVpn = await savedVpnResponse.json();
  assert.equal(savedVpnResponse.status, 200);
  assert.equal(savedVpn.enabled, true);
  assert.equal(savedVpn.region, "ca_toronto");
  assert.equal(savedVpn.piaUsername, "captain");
  assert.equal(savedVpn.passwordConfigured, true);

  const savedVpnWithoutPasswordResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/vpn`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      enabled: false,
      region: "us_california",
      piaUsername: "captain",
      piaPassword: ""
    })
  });
  const savedVpnWithoutPassword = await savedVpnWithoutPasswordResponse.json();
  assert.equal(savedVpnWithoutPasswordResponse.status, 200);
  assert.equal(savedVpnWithoutPassword.enabled, false);
  assert.equal(savedVpnWithoutPassword.region, "us_california");
  assert.equal(savedVpnWithoutPassword.passwordConfigured, true);

  const vpnTestResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/vpn/test`, {
    method: "POST",
    headers
  });
  const vpnTest = await vpnTestResponse.json();
  assert.equal(vpnTestResponse.status, 200);
  assert.equal(vpnTest.ok, true);
  assert.equal(vpnTest.vpn.state, "armed");
  assert.equal(dependencyStub.calls.vpnTest, 1);

  const personalToastResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/toasts/personal`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      actionToasts: true,
      jobToasts: true,
      liveEventToasts: false,
      failuresOnly: false,
      severities: {info: true, success: true, warning: true, error: true}
    })
  });
  const personalToastPayload = await personalToastResponse.json();
  assert.equal(personalToastResponse.status, 200);
  assert.equal(personalToastPayload.effective.liveEventToasts, false);
  assert.equal(personalToastPayload.personal.liveEventToasts, false);

  const globalToastResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/toasts/global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      actionToasts: true,
      jobToasts: true,
      liveEventToasts: true,
      failuresOnly: true,
      severities: {info: true, success: true, warning: true, error: true}
    })
  });
  const globalToastPayload = await globalToastResponse.json();
  assert.equal(globalToastResponse.status, 200);
  assert.equal(globalToastPayload.global.failuresOnly, true);

  const toastReadResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/toasts`, {headers});
  const toastReadPayload = await toastReadResponse.json();
  assert.equal(toastReadResponse.status, 200);
  assert.equal(toastReadPayload.canEditGlobal, true);
  assert.equal(toastReadPayload.global.failuresOnly, true);
  assert.equal(toastReadPayload.effective.liveEventToasts, false);

  const metadataSaveResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/metadata`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      providers: [
        {id: "mangadex", enabled: false, priority: 50},
        {id: "animeplanet", enabled: true, priority: 5}
      ]
    })
  });
  const metadataSave = await metadataSaveResponse.json();
  assert.equal(metadataSaveResponse.status, 200);
  assert.equal(metadataSave.providers.find((provider) => provider.id === "mangadex").enabled, false);
  assert.equal(metadataSave.providers.find((provider) => provider.id === "animeplanet").priority, 5);

  const downloadProviderSaveResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/download-providers`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      providers: [
        {id: "weebcentral", enabled: true, priority: 30},
        {id: "mangadex", enabled: false, priority: 5}
      ]
    })
  });
  const downloadProviderSave = await downloadProviderSaveResponse.json();
  assert.equal(downloadProviderSaveResponse.status, 200);
  assert.equal(downloadProviderSave.providers.find((provider) => provider.id === "mangadex").enabled, false);
  assert.equal(downloadProviderSave.providers.find((provider) => provider.id === "mangadex").priority, 5);

  const downloadRuntimeSaveResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/download-runtime`, {
    method: "PUT",
    headers,
    body: JSON.stringify({activeTitleDownloads: 4})
  });
  const downloadRuntimeSave = await downloadRuntimeSaveResponse.json();
  assert.equal(downloadRuntimeSaveResponse.status, 200);
  assert.equal(downloadRuntimeSave.activeTitleDownloads, 4);
  assert.equal(downloadRuntimeSave.applied, true);
  assert.equal(dependencyStub.calls.downloadRuntimeReload, 1);

  const invalidDownloadRuntimeResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/download-runtime`, {
    method: "PUT",
    headers,
    body: JSON.stringify({activeTitleDownloads: 9})
  });
  assert.equal(invalidDownloadRuntimeResponse.status, 400);

  const queueAfterRuntimeSave = await fetch(`${baseUrl}/api/moon-v3/admin/activity/queue`, {headers}).then((response) => response.json());
  assert.equal(queueAfterRuntimeSave.stats.totalSlots, 4);

  const discordBasicsResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/portal/discord`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      guildId: "guild-1",
      superuserId: "owner-1",
      onboarding: {
        channelId: "welcome-1",
        template: "Welcome {user_mention}"
      }
    })
  });
  const discordBasics = await discordBasicsResponse.json();
  assert.equal(discordBasicsResponse.status, 200);
  assert.equal(discordBasics.guildId, "guild-1");
  assert.equal(discordBasics.onboarding.channelId, "welcome-1");
  assert.equal(discordBasics.commands.request.enabled, true);

  const clearedDiscordBasicsResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/portal/discord`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      guildId: "",
      superuserId: "",
      onboarding: {
        channelId: ""
      }
    })
  });
  const clearedDiscordBasics = await clearedDiscordBasicsResponse.json();
  assert.equal(clearedDiscordBasicsResponse.status, 200);
  assert.equal(clearedDiscordBasics.guildId, "");
  assert.equal(clearedDiscordBasics.superuserId, "");
  assert.equal(clearedDiscordBasics.onboarding.channelId, "");
  assert.equal(clearedDiscordBasics.onboarding.template, "Welcome {user_mention}");

  const settingsAfterSaves = await fetch(`${baseUrl}/api/moon-v3/admin/settings`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(settingsAfterSaves.branding.siteName, "Pax-Kun");
  assert.equal(settingsAfterSaves.ravenVpn.region, "us_california");
  assert.equal(settingsAfterSaves.ravenVpn.passwordConfigured, true);
  assert.equal(settingsAfterSaves.toastSettings.personal.liveEventToasts, false);
  assert.equal(settingsAfterSaves.toastSettings.global.failuresOnly, true);
  assert.equal(settingsAfterSaves.metadataProviders.providers.find((provider) => provider.id === "mangadex").enabled, false);
  assert.equal(settingsAfterSaves.downloadProviders.providers.find((provider) => provider.id === "mangadex").enabled, false);
  assert.equal(settingsAfterSaves.ravenDownloadRuntime.activeTitleDownloads, 4);
  assert.equal(settingsAfterSaves.discord.guildId, "");

  const databaseOverviewResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/database`, {
    headers
  });
  assert.equal(databaseOverviewResponse.status, 200);
  assert.equal((await databaseOverviewResponse.json()).tables.some((table) => table.name === "settings"), true);

  const databaseTableResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/database/tables/settings?q=moon.branding`, {
    headers
  });
  assert.equal(databaseTableResponse.status, 200);
  assert.equal((await databaseTableResponse.json()).rows.some((row) => row.setting_key === "moon.branding"), true);

  const databaseSettingUpdate = await fetch(`${baseUrl}/api/moon-v3/admin/settings/database/tables/settings/rows/moon.admin.toasts.global`, {
    method: "PUT",
    headers,
    body: JSON.stringify({value: {actionToasts: false}})
  });
  assert.equal(databaseSettingUpdate.status, 200);

  installDiscordFetchStub({
    id: "reader-db-denied",
    username: "Reader",
    global_name: "Reader",
    avatar: null
  });
  const readerClaim = await signInViaDiscord(baseUrl);
  const deniedDatabaseResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/database`, {
    headers: {
      "Authorization": `Bearer ${readerClaim.token}`
    }
  });
  assert.equal(deniedDatabaseResponse.status, 403);

  const moonLibrary = await fetch(`${baseUrl}/api/moon-v3/user/library`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(moonLibrary.titles[0].libraryTypeSlug, "webtoon");
  assert.equal(moonLibrary.titles[0].libraryTypeLabel, "Webtoon");

  const titleDetail = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(titleDetail.title.libraryTypeSlug, "webtoon");
  assert.equal(titleDetail.title.libraryTypeLabel, "Webtoon");
  assert.ok(Array.isArray(titleDetail.title.chapters));

  const titleSummary = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/summary`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(titleSummary.title.libraryTypeSlug, "webtoon");
  assert.equal(titleSummary.title.libraryTypeLabel, "Webtoon");
  assert.equal(Object.hasOwn(titleSummary.title, "chapters"), false);
  assert.equal(titleSummary.latestChapter.id, "dandadan-c167");

  const titleChapters = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters?pageSize=1&sort=number-asc`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.deepEqual(titleChapters.chapters.map((chapter) => chapter.id), ["dandadan-c166"]);
  assert.equal(titleChapters.pageInfo.hasMore, true);

  const titleRequests = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/requests`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.ok(Array.isArray(titleRequests.requests));

  const adminTitleDetail = await fetch(`${baseUrl}/api/moon-v3/admin/library/dan-da-dan`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(adminTitleDetail.title.id, "dan-da-dan");
  assert.equal(adminTitleDetail.title.libraryTypeSlug, "webtoon");
  assert.ok(Array.isArray(adminTitleDetail.requests));
  assert.ok(Array.isArray(adminTitleDetail.activeTasks));
  assert.ok(Array.isArray(adminTitleDetail.recentTasks));

  const followResponse = await fetch(`${baseUrl}/api/moon-v3/user/following`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      titleId: "dan-da-dan",
      title: "Dandadan",
      latestChapter: "166",
      mediaType: "webtoon",
      libraryTypeLabel: "Webtoon",
      libraryTypeSlug: "webtoon"
    })
  });
  assert.equal(followResponse.status, 201);

  const following = await fetch(`${baseUrl}/api/moon-v3/user/following`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(following.following[0].libraryTypeSlug, "webtoon");
  assert.equal(following.following[0].libraryTypeLabel, "Webtoon");

  const readerManifest = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(readerManifest.title.libraryTypeSlug, "webtoon");
  assert.equal(readerManifest.title.libraryTypeLabel, "Webtoon");

  const readerChapter = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(readerChapter.title.libraryTypeSlug, "webtoon");
  assert.equal(readerChapter.title.libraryTypeLabel, "Webtoon");
  assert.equal(readerChapter.manifest.title.libraryTypeSlug, "webtoon");
  assert.equal(readerChapter.manifest.title.libraryTypeLabel, "Webtoon");
  assert.equal(readerChapter.preferences.readingMode, "infinite");
  assert.equal(readerChapter.preferences.layoutMode, "webtoon");
  assert.equal(readerChapter.preferences.readingDirection, "ltr");
  assert.match(readerChapter.pages[0].src, /^\/api\/moon\/v3\/user\/reader\/title\/dan-da-dan\/chapter\/dandadan-c166\/page\/0\?rev=/);

  const readerSession = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/session`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(readerSession.title.libraryTypeSlug, "webtoon");
  assert.equal(Object.hasOwn(readerSession.title, "chapters"), false);
  assert.equal(Object.hasOwn(readerSession, "manifest"), false);
  assert.equal(Object.hasOwn(readerSession, "pages"), false);
  assert.equal(readerSession.pageCount, 3);
  assert.equal(readerSession.nextChapterId, "dandadan-c167");
  assert.match(readerSession.pageRevision, /^[a-f0-9]{12}$/);

  const readerPagesResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/pages?cursor=1&pageSize=1&rev=${readerSession.pageRevision}`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  });
  assert.match(readerPagesResponse.headers.get("cache-control") || "", /max-age=604800/);
  const readerPages = await readerPagesResponse.json();
  assert.equal(readerPages.pages.length, 1);
  assert.equal(readerPages.pages[0].index, 1);
  assert.equal(readerPages.pageInfo.hasMore, true);
  assert.match(readerPages.pages[0].src, /^\/api\/moon\/v3\/user\/reader\/title\/dan-da-dan\/chapter\/dandadan-c166\/page\/1\?rev=/);

  const readerPageResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/page/1`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  });
  assert.equal(readerPageResponse.status, 200);
  assert.match(readerPageResponse.headers.get("cache-control") || "", /max-age=604800/);
  assert.match(readerPageResponse.headers.get("content-type") || "", /image\/avif/);
  assert.equal(readerPageResponse.headers.get("etag"), "\"raven-reader-page\"");
  assert.match(await readerPageResponse.text(), /reader-page-avif/);
  assert.match(dependencyStub.calls.readerPageAccepts.at(-1) || "", /image\/avif/);

  const readerPageProbeResponse = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/page/1/status`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  });
  assert.equal(readerPageProbeResponse.status, 200);
  assert.match(readerPageProbeResponse.headers.get("cache-control") || "", /no-store/);
  const readerPageProbe = await readerPageProbeResponse.json();
  assert.deepEqual(readerPageProbe, {
    ok: false,
    status: 422,
    pageIndex: 1,
    contentTypeFamily: "image",
    contentLength: 0,
    cacheable: false,
    failureCode: "decode_or_corrupt",
    source: "archive",
    durationMs: readerPageProbe.durationMs
  });
  assert.equal(Object.hasOwn(readerPageProbe, "rawPath"), false);

  const fastTelemetry = await fetch(`${baseUrl}/api/moon-v3/user/reader/telemetry`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "page-chunk-fetch",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c166",
      durationMs: 100,
      rawPath: "/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/pages?token=secret"
    })
  }).then((response) => response.json());
  assert.deepEqual(fastTelemetry, {ok: true, recorded: false});

  const slowTelemetry = await fetch(`${baseUrl}/api/moon-v3/user/reader/telemetry`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "caught-buffer",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c166",
      pageIndex: 2,
      activeIndex: 1,
      pageCount: 3,
      durationMs: 450,
      reason: "seek_metadata_missing",
      src: "https://reader.invalid/secret-page.jpg"
    })
  }).then((response) => response.json());
  assert.deepEqual(slowTelemetry, {ok: true, recorded: true, eventType: "reader-performance-slow"});

  const slowChunkTelemetry = await fetch(`${baseUrl}/api/moon-v3/user/reader/telemetry`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "page-chunk-fetch",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c166",
      pageIndex: 2,
      durationMs: 1200,
      rawPath: "/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166/pages?token=secret"
    })
  }).then((response) => response.json());
  assert.deepEqual(slowChunkTelemetry, {ok: true, recorded: true, eventType: "reader-performance-slow"});

  const retryTelemetry = await fetch(`${baseUrl}/api/moon-v3/user/reader/telemetry`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "image-auto-retry",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c166",
      pageIndex: 2,
      retryCount: 3,
      reason: "load_error",
      src: "https://reader.invalid/secret-page.jpg"
    })
  }).then((response) => response.json());
  assert.deepEqual(retryTelemetry, {ok: true, recorded: true, eventType: "reader-performance-slow"});

  const readerEvents = await fetch(`${baseUrl}/api/moon-v3/admin/events?domain=reader&eventType=reader-performance-slow`, {
    headers
  }).then((response) => response.json());
  const telemetryEvent = readerEvents.events.find((event) => event.metadata?.type === "caught-buffer");
  assert.equal(telemetryEvent.targetId, "dan-da-dan:dandadan-c166");
  assert.equal(telemetryEvent.metadata.type, "caught-buffer");
  assert.equal(telemetryEvent.metadata.reason, "seek_metadata_missing");
  assert.equal(Object.hasOwn(telemetryEvent.metadata, "src"), false);
  assert.equal(Object.hasOwn(telemetryEvent.metadata, "rawPath"), false);

  const readerTelemetryReport = await fetch(`${baseUrl}/api/moon-v3/admin/system/reader-telemetry?hours=168`, {
    headers
  }).then((response) => response.json());
  assert.equal(readerTelemetryReport.summary.caughtBufferWaits, 1);
  assert.equal(readerTelemetryReport.summary.slowEvents >= 1, true);
  assert.equal(readerTelemetryReport.summary.retryAttempts >= 3, true);
  assert.equal(readerTelemetryReport.retries.spikes.some((entry) => entry.targetId === "dan-da-dan:dandadan-c166"), true);
  assert.equal(JSON.stringify(readerTelemetryReport).includes("reader.invalid"), false);
  assert.equal(JSON.stringify(readerTelemetryReport).includes("token=secret"), false);

  const savedReaderPreferences = await fetch(`${baseUrl}/api/moon-v3/user/reader/preferences`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      typeSlug: "webtoon",
      titleId: "dan-da-dan",
      layoutMode: "double",
      readingDirection: "rtl",
      pageFit: "contain",
      showSidebar: true,
      showPageNumbers: false
    })
  }).then((response) => response.json());
  assert.equal(savedReaderPreferences.readingMode, "paged");
  assert.equal(savedReaderPreferences.layoutMode, "double");
  assert.equal(savedReaderPreferences.readingDirection, "rtl");
  assert.equal(savedReaderPreferences.pageFit, "contain");
  assert.equal(savedReaderPreferences.showSidebar, true);
  assert.equal(savedReaderPreferences.showPageNumbers, false);

  const typeDefaultPreferences = await fetch(`${baseUrl}/api/moon-v3/user/reader/preferences?typeSlug=webtoon`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(typeDefaultPreferences.layoutMode, "webtoon");
  assert.equal(typeDefaultPreferences.readingMode, "infinite");

  const readerChapterWithTitlePreferences = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(readerChapterWithTitlePreferences.preferences.layoutMode, "double");
  assert.equal(readerChapterWithTitlePreferences.preferences.readingDirection, "rtl");
  assert.equal(readerChapterWithTitlePreferences.preferences.readingMode, "paged");

  const home = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(home.latestTitles[0].libraryTypeSlug, "webtoon");
  assert.equal(home.latestTitles[0].libraryTypeLabel, "Webtoon");

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage keeps saved Raven download runtime settings when live reload fails", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({downloadRuntimeReloadStatus: 503});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const saveResponse = await fetch(`${baseUrl}/api/moon-v3/admin/settings/raven/download-runtime`, {
    method: "PUT",
    headers,
    body: JSON.stringify({activeTitleDownloads: 3})
  });
  const savePayload = await saveResponse.json();
  assert.equal(saveResponse.status, 200);
  assert.equal(savePayload.activeTitleDownloads, 3);
  assert.equal(savePayload.applied, false);
  assert.match(savePayload.warning, /could not apply|reload failed/i);

  const settings = await fetch(`${baseUrl}/api/moon-v3/admin/settings`, {
    headers: {"Authorization": `Bearer ${ownerClaim.token}`}
  }).then((response) => response.json());
  assert.equal(settings.ravenDownloadRuntime.activeTitleDownloads, 3);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage persists user tag preferences and title or chapter read state into bookshelf and reader payloads", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/raven/titles/${defaultLibraryTitle.id}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer vault-dev-token"
    },
    body: JSON.stringify(defaultLibraryTitle)
  });

  const initialTagPreferences = await fetch(`${baseUrl}/api/moon-v3/user/tag-preferences`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.deepEqual(initialTagPreferences, {
    likedTags: [],
    dislikedTags: []
  });

  const likedTags = await fetch(`${baseUrl}/api/moon-v3/user/tag-preferences`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      tag: "Action",
      preference: "like"
    })
  }).then((response) => response.json());
  assert.deepEqual(likedTags, {
    likedTags: ["Action"],
    dislikedTags: []
  });

  const dislikedTags = await fetch(`${baseUrl}/api/moon-v3/user/tag-preferences`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      tag: "Romance",
      preference: "dislike"
    })
  }).then((response) => response.json());
  assert.deepEqual(dislikedTags, {
    likedTags: ["Action"],
    dislikedTags: ["Romance"]
  });

  const chapterRead = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters/dandadan-c166/read`, {
    method: "POST",
    headers
  }).then((response) => response.json());
  assert.equal(chapterRead.chapterId, "dandadan-c166");
  assert.equal(chapterRead.title.id, "dan-da-dan");

  const titleReadState = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/read-state`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(titleReadState.userState.readAvailableCount, 1);
  assert.equal(titleReadState.userState.unreadAvailableCount, 1);
  assert.equal(titleReadState.chapters.find((chapter) => chapter.id === "dandadan-c166")?.read, true);
  assert.equal(titleReadState.chapters.find((chapter) => chapter.id === "dandadan-c167")?.read, false);

  const readerChapter = await fetch(`${baseUrl}/api/moon-v3/user/reader/title/dan-da-dan/chapter/dandadan-c166`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(readerChapter.chapter.read, true);
  assert.equal(readerChapter.manifest.chapters.find((chapter) => chapter.id === "dandadan-c166")?.read, true);

  const homeWhileActive = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(homeWhileActive.continueReading.length, 1);
  assert.equal(homeWhileActive.continueReading[0].titleId, "dan-da-dan");
  assert.equal(homeWhileActive.continueReading[0].readerTarget.kind, "next-unread");
  assert.equal(homeWhileActive.continueReading[0].readerTarget.chapterId, "dandadan-c167");
  assert.equal(homeWhileActive.tagPreferences.likedTags[0], "Action");
  assert.equal(homeWhileActive.shelves.some((shelf) => shelf.id === "tag:action"), true);
  assert.equal(homeWhileActive.shelves.some((shelf) => shelf.id === "tag:romance"), false);

  const markTitleRead = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/read`, {
    method: "POST",
    headers
  }).then((response) => response.json());
  assert.equal(markTitleRead.title.userState.completed, true);
  assert.equal(markTitleRead.title.userState.bookshelf, false);

  const homeAfterCompletion = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(homeAfterCompletion.continueReading.length, 0);

  await fetch(`${baseUrl}/api/reader/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dan-da-dan",
      chapterLabel: "Chapter 166",
      positionRatio: 0.5,
      bookmark: {
        chapterId: "dandadan-c166",
        pageIndex: 3
      }
    })
  });

  await fetch(`${baseUrl}/api/moon-v3/user/reader/bookmarks`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: "title-reset-bookmark",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c166",
      pageIndex: 3,
      label: "Title reset bookmark"
    })
  });

  const markTitleUnread = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/unread`, {
    method: "POST",
    headers
  }).then((response) => response.json());
  assert.equal(markTitleUnread.title.userState.completed, false);
  assert.equal(markTitleUnread.title.userState.bookshelf, false);
  assert.equal(markTitleUnread.title.userState.started, false);
  assert.equal(markTitleUnread.title.userState.readAvailableCount, 0);

  const homeAfterUnread = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(homeAfterUnread.continueReading.length, 0);

  const bookmarksAfterTitleReset = await fetch(`${baseUrl}/api/moon-v3/user/reader/bookmarks`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(bookmarksAfterTitleReset.bookmarks.length, 0);

  const bulkRead = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters/bulk-read-state`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      action: "read",
      chapterIds: ["dandadan-c166"]
    })
  }).then((response) => response.json());
  assert.equal(bulkRead.title.userState.readAvailableCount, 1);
  assert.equal(bulkRead.title.chapters.find((chapter) => chapter.id === "dandadan-c166")?.read, true);

  const bulkUnread = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters/bulk-read-state`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      action: "unread",
      chapterIds: ["dandadan-c166"]
    })
  }).then((response) => response.json());
  assert.equal(bulkUnread.title.userState.readAvailableCount, 0);
  assert.equal(bulkUnread.title.chapters.find((chapter) => chapter.id === "dandadan-c166")?.read, false);

  await fetch(`${baseUrl}/api/moon-v3/user/reader/bookmarks`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: "bulk-reset-bookmark",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c167",
      pageIndex: 1,
      label: "Bulk reset bookmark"
    })
  });

  await fetch(`${baseUrl}/api/reader/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dan-da-dan",
      chapterLabel: "Chapter 167",
      positionRatio: 0.75,
      bookmark: {
        chapterId: "dandadan-c167",
        pageIndex: 1
      }
    })
  });

  const bulkReset = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters/bulk-read-state`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      action: "reset",
      chapterIds: ["dandadan-c167"]
    })
  }).then((response) => response.json());
  assert.equal(bulkReset.clearedBookmarkCount, 1);
  assert.equal(bulkReset.clearedProgress, true);
  assert.equal(bulkReset.title.chapters.find((chapter) => chapter.id === "dandadan-c167")?.read, false);

  const homeAfterBulkReset = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(homeAfterBulkReset.continueReading.length, 1);
  assert.equal(homeAfterBulkReset.continueReading[0].titleId, "dan-da-dan");

  const bookmarksAfterBulkReset = await fetch(`${baseUrl}/api/moon-v3/user/reader/bookmarks`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(bookmarksAfterBulkReset.bookmarks.length, 0);

  const chapterUnread = await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters/dandadan-c166/unread?view=compact`, {
    method: "POST",
    headers
  }).then((response) => response.json());
  assert.equal(chapterUnread.title.userState.readAvailableCount, 0);
  assert.equal(chapterUnread.title.userState.unreadAvailableCount, 2);
  assert.equal(Object.hasOwn(chapterUnread.title, "chapters"), false);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage previews and executes the root-only content reset flow", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    downloadTasks: [{
      taskId: "task-1",
      status: "queued",
      titleId: "dan-da-dan"
    }]
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: {
      "Authorization": "Bearer sage-dev-token",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      source: "moon",
      title: "Reset Fixture",
      requestType: "webtoon",
      requestedBy: "owner-1",
      details: {
        query: "reset-fixture",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-reset",
          title: "Reset Fixture"
        }
      }
    })
  });

  await fetch(`${baseUrl}/api/reader/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dan-da-dan",
      chapterLabel: "Chapter 166",
      positionRatio: 0.5,
      bookmark: {
        chapterId: "dandadan-c166",
        pageIndex: 3
      }
    })
  });

  await fetch(`${baseUrl}/api/moon-v3/user/reader/bookmarks`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      id: "bookmark-1",
      titleId: "dan-da-dan",
      chapterId: "dandadan-c166",
      label: "Bookmark 1"
    })
  });

  await fetch(`${baseUrl}/api/moon-v3/user/following`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      titleId: "dan-da-dan",
      title: "Dandadan",
      latestChapter: "167",
      mediaType: "webtoon",
      libraryTypeLabel: "Webtoon",
      libraryTypeSlug: "webtoon"
    })
  });

  await fetch(`${baseUrl}/api/moon-v3/user/title/dan-da-dan/chapters/dandadan-c166/read`, {
    method: "POST",
    headers
  });

  const preview = await fetch(`${baseUrl}/api/moon-v3/admin/system/content-reset/preview`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());

  assert.equal(preview.confirmationText, "RESET SCRIPTARR CONTENT");
  assert.equal(preview.vault.counts.requests, 1);
  assert.equal(preview.vault.counts.progress, 1);
  assert.equal(preview.vault.counts.titleReadStates, 1);
  assert.equal(preview.vault.counts.chapterReadStates, 1);
  assert.equal(preview.vault.counts.followingSettings, 1);
  assert.equal(preview.vault.counts.bookmarkSettings, 1);
  assert.equal(preview.raven.counts.activeTasks, 1);
  assert.ok(dependencyStub.calls.contentResetPreview >= 1);

  const rejected = await fetch(`${baseUrl}/api/moon-v3/admin/system/content-reset`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      confirmation: "NOPE"
    })
  });
  assert.equal(rejected.status, 400);

  const executed = await fetch(`${baseUrl}/api/moon-v3/admin/system/content-reset`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      confirmation: "RESET SCRIPTARR CONTENT"
    })
  }).then((response) => response.json());

  assert.equal(executed.confirmationText, "RESET SCRIPTARR CONTENT");
  assert.equal(executed.vault.counts.requests, 1);
  assert.equal(executed.raven.counts.activeTasks, 0);
  assert.equal(dependencyStub.calls.contentResetExecute, 1);

  const homeAfterReset = await fetch(`${baseUrl}/api/moon-v3/user/home`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(homeAfterReset.latestTitles.length, 0);
  assert.equal(homeAfterReset.continueReading.length, 0);

  const bookmarksAfterReset = await fetch(`${baseUrl}/api/moon-v3/user/reader/bookmarks`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(bookmarksAfterReset.bookmarks.length, 0);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage blocks duplicate active intake requests across Moon and Portal create paths", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const ownerHeaders = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };
  const portalHeaders = {
    "Authorization": "Bearer portal-dev-token",
    "Content-Type": "application/json"
  };

  const firstRequestResponse = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify(defaultIntakePayload)
  });
  assert.equal(firstRequestResponse.status, 201);

  const duplicateUserResponse = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify(defaultIntakePayload)
  });
  assert.equal(duplicateUserResponse.status, 409);
  const duplicateUserPayload = await duplicateUserResponse.json();
  assert.equal(duplicateUserPayload.code, "REQUEST_ALREADY_QUEUED");
  assert.match(duplicateUserPayload.error, /already queued|active request/i);

  const duplicateAdminAddResponse = await fetch(`${baseUrl}/api/moon-v3/admin/add/queue`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify(defaultIntakePayload)
  });
  assert.equal(duplicateAdminAddResponse.status, 409);
  assert.match((await duplicateAdminAddResponse.json()).error, /already queued|active request/i);

  const duplicatePortalResponse = await fetch(`${baseUrl}/api/internal/portal/requests`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      source: "discord",
      requestedBy: "reader-2",
      discordUserId: "reader-2",
      username: "Reader Two",
      ...defaultIntakePayload
    })
  });
  assert.equal(duplicatePortalResponse.status, 409);
  const duplicatePortalPayload = await duplicatePortalResponse.json();
  assert.equal(duplicatePortalPayload.code, "REQUEST_ALREADY_QUEUED");
  assert.match(duplicatePortalPayload.error, /already queued|active request/i);

  const requests = await fetch(`${baseUrl}/api/moon-v3/admin/requests`, {
    headers: ownerHeaders
  }).then((response) => response.json());
  assert.equal(requests.requests.length, 1);
  assert.equal(requests.requests[0].waitlistCount, 0);
  assert.deepEqual(requests.requests[0].details.waitlist, []);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage surfaces Vault's durable request work-key conflict when concurrent creates race past broker preflight", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const ownerHeaders = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const [first, second] = await Promise.all([
    fetch(`${baseUrl}/api/moon-v3/user/requests`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify(defaultIntakePayload)
    }),
    fetch(`${baseUrl}/api/moon-v3/user/requests`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify(defaultIntakePayload)
    })
  ]);

  const statuses = [first.status, second.status].sort((left, right) => left - right);
  assert.deepEqual(statuses, [201, 409]);

  const conflictResponse = first.status === 409 ? await first.json() : await second.json();
  assert.equal(conflictResponse.code, "REQUEST_WORK_KEY_CONFLICT");
  assert.match(conflictResponse.error, /already queued|active request/i);

  const requests = await fetch(`${baseUrl}/api/moon-v3/admin/requests`, {
    headers: ownerHeaders
  }).then((response) => response.json());
  assert.equal(requests.requests.length, 1);
  assert.equal(requests.requests[0].workKey, "metadata:mangadex::md-1");

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage exposes metadata-first Moon request endpoints and lets requesters edit notes or cancel active requests", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  try {
    const ownerClaim = await signInViaDiscord(baseUrl);
    const ownerHeaders = {
      "Authorization": `Bearer ${ownerClaim.token}`,
      "Content-Type": "application/json"
    };

    const metadataResults = await fetch(`${baseUrl}/api/moon-v3/user/requests/metadata-search?query=dandadan`, {
      headers: {
        "Authorization": `Bearer ${ownerClaim.token}`
      }
    }).then((response) => response.json());
    assert.equal(metadataResults.results.length, 1);
    assert.equal(metadataResults.results[0].providerSeriesId, "md-1");

    const downloadOptions = await fetch(`${baseUrl}/api/moon-v3/user/requests/download-options`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        query: "dandadan",
        selectedMetadata: metadataResults.results[0]
      })
    }).then((response) => response.json());
    assert.equal(downloadOptions.results.length, 1);
    assert.equal(downloadOptions.results[0].providerId, "weebcentral");

    const created = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        query: "dandadan",
        notes: "Please keep checking.",
        selectedMetadata: metadataResults.results[0]
      })
    }).then((response) => response.json());
    assert.equal(created.status, "pending");
    assert.equal(created.details.selectedDownload, null);
    assert.equal(created.canEditNotes, true);
    assert.equal(created.canCancel, true);

    const patched = await fetch(`${baseUrl}/api/moon-v3/user/requests/${created.id}/notes`, {
      method: "PATCH",
      headers: ownerHeaders,
      body: JSON.stringify({
        notes: "Updated note from Moon."
      })
    }).then((response) => response.json());
    assert.equal(patched.notes, "Updated note from Moon.");

    const cancelled = await fetch(`${baseUrl}/api/moon-v3/user/requests/${created.id}/cancel`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({})
    }).then((response) => response.json());
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.tab, "closed");

    const requests = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
      headers: {
        "Authorization": `Bearer ${ownerClaim.token}`
      }
    }).then((response) => response.json());
    assert.equal(requests.tabs.active, 0);
    assert.equal(requests.tabs.closed, 1);
    assert.equal(requests.requests[0].status, "cancelled");
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage wraps portal metadata-search results in a stable object payload", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  try {
    const response = await fetch(`${baseUrl}/api/internal/portal/requests/metadata-search?query=dandadan`, {
      headers: {
        "Authorization": "Bearer portal-dev-token"
      }
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.results.length, 1);
    assert.equal(payload.results[0].providerSeriesId, "md-1");
    assert.equal(payload.results[0].title, "Dandadan");
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage allows newly signed-in members to create requests by default after the owner is claimed", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  try {
    installDiscordFetchStub({
      id: "owner-1",
      username: "Owner",
      global_name: "Owner",
      avatar: null
    });
    const ownerClaim = await signInViaDiscord(baseUrl);
    assert.equal(ownerClaim.user.role, "owner");

    installDiscordFetchStub({
      id: "reader-2",
      username: "ReaderTwo",
      global_name: "Reader Two",
      avatar: null
    });
    const readerClaim = await signInViaDiscord(baseUrl);
    assert.equal(readerClaim.user.role, "member");

    const metadataResults = await fetch(`${baseUrl}/api/moon-v3/user/requests/metadata-search?query=dandadan`, {
      headers: {
        "Authorization": `Bearer ${readerClaim.token}`
      }
    }).then((response) => response.json());
    assert.equal(metadataResults.results.length, 1);

    const createResponse = await fetch(`${baseUrl}/api/moon-v3/user/requests`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${readerClaim.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        query: "dandadan",
        selectedMetadata: metadataResults.results[0]
      })
    });
    assert.equal(createResponse.status, 201);
    const created = await createResponse.json();
    assert.equal(created.requestedBy.discordUserId, "reader-2");
    assert.equal(created.status, "pending");
    assert.equal(created.details.selectedDownload, null);
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage exposes group-based admin users access and domain-scoped event reads", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  try {
    installDiscordFetchStub({
      id: "owner-1",
      username: "Owner",
      global_name: "Owner",
      avatar: null
    });
    const ownerClaim = await signInViaDiscord(baseUrl);
    assert.equal(ownerClaim.user.role, "owner");

    installDiscordFetchStub({
      id: "reader-2",
      username: "ReaderTwo",
      global_name: "Reader Two",
      avatar: null
    });
    const readerClaim = await signInViaDiscord(baseUrl);
    assert.equal(readerClaim.user.role, "member");

    const ownerHeaders = {
      "Authorization": `Bearer ${ownerClaim.token}`,
      "Content-Type": "application/json"
    };
    const readerHeaders = {
      "Authorization": `Bearer ${readerClaim.token}`
    };

    const groupResponse = await fetch(`${baseUrl}/api/moon-v3/admin/users/groups`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "User Managers",
        description: "Can manage users and read access events.",
        permissions: ["read_library"],
        adminGrants: {
          users: "read"
        }
      })
    });
    assert.equal(groupResponse.status, 201);
    const group = await groupResponse.json();
    assert.equal(group.id, "user-managers");

    const assignmentResponse = await fetch(`${baseUrl}/api/moon-v3/admin/users/reader-2/groups`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({
        groupIds: ["user-managers"]
      })
    });
    assert.equal(assignmentResponse.status, 200);
    const assignedUser = await assignmentResponse.json();
    assert.deepEqual(assignedUser.groups.map((entry) => entry.id), ["user-managers"]);

    const usersResponse = await fetch(`${baseUrl}/api/moon-v3/admin/users`, {
      headers: readerHeaders
    });
    assert.equal(usersResponse.status, 200);
    const usersPayload = await usersResponse.json();
    assert.equal(usersPayload.defaultGroupId, "member-ai");
    assert.equal(usersPayload.groups.some((entry) => entry.id === "member" && !entry.permissions.includes("use_noona_chat")), true);
    assert.equal(usersPayload.groups.some((entry) => entry.id === "user-managers"), true);
    assert.equal(usersPayload.users.some((entry) =>
      entry.discordUserId === "reader-2"
      && entry.groups.some((groupEntry) => groupEntry.id === "user-managers")
    ), true);
    assert.equal(usersPayload.events.some((event) => ["auth", "users", "access"].includes(event.domain)), true);

    const eventsResponse = await fetch(`${baseUrl}/api/moon-v3/admin/events?domain=users`, {
      headers: readerHeaders
    });
    assert.equal(eventsResponse.status, 200);
    const eventsPayload = await eventsResponse.json();
    assert.equal(eventsPayload.events.some((event) => event.domain === "users"), true);

    const forbiddenEvents = await fetch(`${baseUrl}/api/moon-v3/admin/events?domain=system`, {
      headers: readerHeaders
    });
    assert.equal(forbiddenEvents.status, 403);

    const expandedEventsResponse = await fetch(`${baseUrl}/api/moon-v3/admin/events`, {
      headers: readerHeaders
    });
    assert.equal(expandedEventsResponse.status, 200);
    const expandedEventsPayload = await expandedEventsResponse.json();
    assert.equal(expandedEventsPayload.filters.domains.includes("users"), true);
    assert.equal(expandedEventsPayload.filters.domains.includes("system"), false);
    assert.equal(expandedEventsPayload.events.every((event) => ["auth", "users", "access"].includes(event.domain)), true);

  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage live websocket accepts Moon service subscriptions and sanitizes event payloads", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const {app: sageApp, attachLiveWebSocketServer} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const liveWebSocketServer = attachLiveWebSocketServer(sageServer);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const liveUrl = `ws://127.0.0.1:${sagePort}/api/internal/moon/live/ws`;

  try {
    installDiscordFetchStub({
      id: "owner-1",
      username: "Owner",
      global_name: "Owner",
      avatar: null
    });
    const ownerClaim = await signInViaDiscord(baseUrl);

    await assert.rejects(
      openWebSocket(liveUrl, {headers: {"Authorization": "Bearer invalid-token"}}),
      /Unexpected server response: 401/
    );
    await assert.rejects(
      openWebSocket(`${liveUrl}?sessionToken=${encodeURIComponent(ownerClaim.token)}`, {headers: {"Authorization": "Bearer moon-dev-token"}}),
      /Unexpected server response: 400/
    );

    const socket = await openWebSocket(liveUrl, {headers: {"Authorization": "Bearer moon-dev-token"}});
    socket.send(JSON.stringify({
      type: "subscribe",
      client: "admin",
      sessionToken: ownerClaim.token,
      domains: ["system"]
    }));
    const ready = await readWebSocketJson(socket);
    assert.equal(ready.type, "ready");
    assert.deepEqual(ready.domains, ["system"]);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const eventResponse = await fetch(`http://127.0.0.1:${vaultPort}/api/service/events`, {
      method: "POST",
      headers: {
        "Authorization": "Bearer sage-dev-token",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        domain: "system",
        eventType: "live-test",
        severity: "info",
        actorType: "service",
        actorId: "test",
        actorLabel: "Test",
        targetType: "service",
        targetId: "scriptarr-sage",
        message: "Live test event.",
        metadata: {
          safe: "visible",
          url: "https://secret.example/token=abc",
          nested: {nope: true}
        }
      })
    });
    assert.equal(eventResponse.status, 201);

    const liveEvent = await readWebSocketJson(socket);
    assert.equal(liveEvent.type, "event");
    assert.equal(liveEvent.event.domain, "system");
    assert.equal(liveEvent.event.metadata.safe, "visible");
    assert.equal(Object.hasOwn(liveEvent.event.metadata, "url"), false);
    assert.equal(Object.hasOwn(liveEvent.event.metadata, "nested"), false);
    const closed = waitForWebSocketClose(socket);
    socket.close();
    await closed;
  } finally {
    await closeWebSocketServer(liveWebSocketServer);
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage authenticates system and user API keys with scoped access", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  try {
    installDiscordFetchStub({
      id: "owner-1",
      username: "Owner",
      global_name: "Owner",
      avatar: null
    });
    const ownerClaim = await signInViaDiscord(baseUrl);
    const ownerHeaders = {
      "Authorization": `Bearer ${ownerClaim.token}`,
      "Content-Type": "application/json"
    };

    const enabledSettings = await fetch(`${baseUrl}/api/moon-v3/admin/system/api/settings`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({enabled: true})
    });
    assert.equal(enabledSettings.status, 200);

    const systemKeyResponse = await fetch(`${baseUrl}/api/moon-v3/admin/system/api/keys`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "Status Bot",
        groupIds: ["admin"]
      })
    });
    assert.equal(systemKeyResponse.status, 201);
    const systemKey = await systemKeyResponse.json();
    assert.ok(systemKey.secret);
    assert.equal(systemKey.apiKey.keyHash, undefined);

    const systemStatus = await fetch(`${baseUrl}/api/moon-v3/admin/system/status`, {
      headers: {"X-Scriptarr-Api-Key": systemKey.secret}
    });
    assert.equal(systemStatus.status, 200);

    const emptyKey = await fetch(`${baseUrl}/api/moon-v3/admin/system/api/keys`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({
        name: "No Grants",
        groupIds: []
      })
    }).then((response) => response.json());
    const deniedStatus = await fetch(`${baseUrl}/api/moon-v3/admin/system/status`, {
      headers: {"X-Scriptarr-Api-Key": emptyKey.secret}
    });
    assert.equal(deniedStatus.status, 403);

    const userKeyResponse = await fetch(`${baseUrl}/api/moon-v3/user/api-keys`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({name: "Reader Sync"})
    });
    assert.equal(userKeyResponse.status, 201);
    const userKey = await userKeyResponse.json();

    const profileResponse = await fetch(`${baseUrl}/api/moon-v3/user/profile`, {
      headers: {"X-Scriptarr-Api-Key": userKey.secret}
    });
    assert.equal(profileResponse.status, 200);
    const profile = await profileResponse.json();
    assert.equal(profile.user.discordUserId, "owner-1");

    const userKeyAdminResponse = await fetch(`${baseUrl}/api/moon-v3/admin/system/status`, {
      headers: {"X-Scriptarr-Api-Key": userKey.secret}
    });
    assert.equal(userKeyAdminResponse.status, 403);

    const publicSearch = await fetch(`${baseUrl}/api/public/v1/search?q=dandadan`).then((response) => response.json());
    const publicCreate = await fetch(`${baseUrl}/api/public/v1/requests`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Scriptarr-Api-Key": userKey.secret
      },
      body: JSON.stringify({
        selectionToken: publicSearch.results[0].selectionToken
      })
    });
    assert.equal(publicCreate.status, 202);

    const requests = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
      headers: {
        "Authorization": "Bearer sage-dev-token"
      }
    }).then((response) => response.json());
    assert.equal(requests[0].requestedBy, "owner-1");
    assert.equal(requests[0].details.apiKeyKind, "user");
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

for (const moderated of [false, true]) test("public selection tokens respect the search cap and " + (moderated ? "staff approval" : "legacy queueing"), async () => {
  const {app: vaultApp, store} = await createVaultApp();
  if (moderated) await store.setSetting("portal.community", {enabled: true, policy: {owner: "owner-1"}, members: {}, bans: {}});
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryTitles: [],
    publicSearchResultCount: 510
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  try {
    const ownerClaim = await signInViaDiscord(baseUrl);
    const ownerHeaders = {
      "Authorization": `Bearer ${ownerClaim.token}`,
      "Content-Type": "application/json"
    };
    await fetch(`${baseUrl}/api/moon-v3/admin/system/api/settings`, {
      method: "PUT",
      headers: ownerHeaders,
      body: JSON.stringify({enabled: true})
    });
    const userKeyResponse = await fetch(`${baseUrl}/api/moon-v3/user/api-keys`, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify({name: "Reader Sync"})
    });
    assert.equal(userKeyResponse.status, 201);
    const userKey = await userKeyResponse.json();

    const publicSearch = await fetch(`${baseUrl}/api/public/v1/search?q=dandadan`).then((response) => response.json());
    assert.equal(publicSearch.results.length, 500);
    assert.ok(publicSearch.results.every((result) => typeof result.selectionToken === "string" && result.selectionToken.length > 0));

    const publicCreate = await fetch(`${baseUrl}/api/public/v1/requests`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Scriptarr-Api-Key": userKey.secret
      },
      body: JSON.stringify({
        selectionToken: publicSearch.results.at(-1).selectionToken
      })
    });
    assert.equal(publicCreate.status, moderated ? 201 : 202);
    if (moderated) {
      const {request} = await publicCreate.json();
      assert.equal(request.status, "pending");
      assert.equal(request.taskId, "");
      const legacy = await fetch(baseUrl + "/api/admin/requests/" + request.id + "/review", {
        method: "POST", headers: ownerHeaders, body: JSON.stringify({status: "approved"})
      });
      assert.equal(legacy.status, 409);
      assert.match((await legacy.json()).error, /staff review/);
    }
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage admin resolve surfaces durable work-key conflicts from Vault cleanly", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const ownerHeaders = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };
  const vaultHeaders = {
    "Authorization": "Bearer vault-dev-token",
    "Content-Type": "application/json"
  };

  const existing = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: vaultHeaders,
    body: JSON.stringify({
      source: "moon",
      title: "Dandadan",
      requestType: "webtoon",
      requestedBy: ownerClaim.user.discordUserId,
      status: "pending",
      details: {
        query: "dandadan",
        selectedMetadata: defaultIntakePayload.selectedMetadata,
        selectedDownload: defaultIntakePayload.selectedDownload,
        availability: "available"
      }
    })
  }).then((response) => response.json());

  const unresolved = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: vaultHeaders,
    body: JSON.stringify({
      source: "moon",
      title: "Dan Da Dan",
      requestType: "webtoon",
      requestedBy: ownerClaim.user.discordUserId,
      status: "unavailable",
      details: {
        query: "dan da dan",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-2",
          title: "Dan Da Dan",
          type: "webtoon"
        },
        availability: "unavailable"
      }
    })
  }).then((response) => response.json());

  assert.equal(existing.id, 1);
  assert.equal(typeof unresolved.id, "number");

  const resolved = await fetch(`${baseUrl}/api/moon-v3/admin/requests/${unresolved.id}/resolve`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      expectedRevision: unresolved.revision,
      query: "dan da dan",
      selectedMetadata: {
        provider: "mangadex",
        providerSeriesId: "md-2",
        title: "Dan Da Dan",
        type: "webtoon"
      },
      selectedDownload: defaultIntakePayload.selectedDownload
    })
  });
  assert.equal(resolved.status, 409);
  const conflict = await resolved.json();
  assert.equal(conflict.code, "REQUEST_WORK_KEY_CONFLICT");
  assert.match(conflict.error, /already queued|active request/i);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage admin request actions surface stale revision conflicts cleanly", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: []});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const ownerHeaders = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };
  const vaultHeaders = {
    "Authorization": "Bearer vault-dev-token",
    "Content-Type": "application/json"
  };

  const request = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: vaultHeaders,
    body: JSON.stringify({
      source: "moon",
      title: "Stale Request",
      requestType: "manga",
      requestedBy: ownerClaim.user.discordUserId,
      status: "pending",
      details: {
        query: "stale request",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "stale-1",
          title: "Stale Request",
          type: "manga"
        },
        availability: "unavailable"
      }
    })
  }).then((response) => response.json());

  const listed = await fetch(`${baseUrl}/api/moon-v3/admin/requests`, {
    headers: ownerHeaders
  }).then((response) => response.json());
  const staleRevision = listed.requests.find((entry) => String(entry.id) === String(request.id)).revision;

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests/${request.id}`, {
    method: "PATCH",
    headers: vaultHeaders,
    body: JSON.stringify({
      notes: "Changed elsewhere."
    })
  });

  const staleDeny = await fetch(`${baseUrl}/api/moon-v3/admin/requests/${request.id}/deny`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      comment: "Not this time.",
      expectedRevision: staleRevision
    })
  });

  assert.equal(staleDeny.status, 409);
  const conflict = await staleDeny.json();
  assert.equal(conflict.code, "REQUEST_REVISION_CONFLICT");
  assert.match(conflict.error, /changed while you were reviewing/i);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage emits request and follow completion notifications with Moon links even when Raven task title ids are blank", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    downloadTasks: [{
      taskId: "task-complete-1",
      requestId: "1",
      titleId: "",
      titleName: "Dandadan",
      status: "completed",
      libraryTypeSlug: "webtoon",
      titleUrl: "https://weebcentral.com/series/dan-da-dan",
      coverUrl: "https://images.example/dandadan.jpg",
      updatedAt: "2026-04-20T00:00:00.000Z"
    }]
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const ownerHeaders = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };
  const portalHeaders = {
    "Authorization": "Bearer portal-dev-token",
    "Content-Type": "application/json"
  };

  const createdRequest = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: {
      "Authorization": "Bearer vault-dev-token",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      source: "discord",
      title: "Dandadan",
      requestType: "webtoon",
      requestedBy: ownerClaim.user.discordUserId,
      status: "completed",
      details: {
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-1",
          title: "Dandadan"
        },
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/dan-da-dan",
          libraryTypeSlug: "webtoon",
          coverUrl: "https://images.example/dandadan.jpg"
        }
      }
    })
  }).then((response) => response.json());

  assert.equal(typeof createdRequest.id, "number");

  const followResponse = await fetch(`${baseUrl}/api/moon-v3/user/following`, {
    method: "POST",
    headers: ownerHeaders,
    body: JSON.stringify({
      titleId: "dan-da-dan",
      title: "Dandadan",
      latestChapter: "166",
      mediaType: "webtoon",
      libraryTypeLabel: "Webtoon",
      libraryTypeSlug: "webtoon"
    })
  });
  assert.equal(followResponse.status, 201);

  const requestNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/requests`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.equal(requestNotifications.notifications.length, 1);
  assert.equal(requestNotifications.notifications[0].requestId, "1");
  assert.equal(requestNotifications.notifications[0].titleUrl, "https://pax-kun.com/title/webtoon/dan-da-dan");

  const followNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/follows`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.equal(followNotifications.notifications.length, 1);
  assert.equal(followNotifications.notifications[0].titleId, "dan-da-dan");
  assert.equal(followNotifications.notifications[0].titleUrl, "https://pax-kun.com/title/webtoon/dan-da-dan");

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage emits approved, denied, and completed request notifications with deduped acknowledgments", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    downloadTasks: [{
      taskId: "task-complete-1",
      requestId: "3",
      titleId: "dan-da-dan",
      titleName: "Dandadan",
      status: "completed",
      libraryTypeSlug: "webtoon",
      titleUrl: "https://weebcentral.com/series/dan-da-dan",
      coverUrl: "https://images.example/dandadan.jpg",
      updatedAt: "2026-04-20T00:00:00.000Z"
    }]
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const portalHeaders = {
    "Authorization": "Bearer portal-dev-token",
    "Content-Type": "application/json"
  };
  const vaultHeaders = {
    "Authorization": "Bearer vault-dev-token",
    "Content-Type": "application/json"
  };

  const approved = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: vaultHeaders,
    body: JSON.stringify({
      source: "moon",
      title: "One Piece",
      requestType: "manga",
      requestedBy: ownerClaim.user.discordUserId,
      status: "queued",
      moderatorComment: "Approved from Moon admin.",
      details: {
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-op",
          title: "One Piece"
        },
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/one-piece",
          coverUrl: "https://images.example/one-piece.jpg"
        },
        availability: "available"
      }
    })
  }).then((response) => response.json());

  const denied = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: vaultHeaders,
    body: JSON.stringify({
      source: "discord",
      title: "Chainsaw Man",
      requestType: "manga",
      requestedBy: ownerClaim.user.discordUserId,
      status: "denied",
      moderatorComment: "Already available elsewhere.",
      details: {
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-csm",
          title: "Chainsaw Man"
        },
        availability: "unavailable"
      }
    })
  }).then((response) => response.json());

  const completed = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
    method: "POST",
    headers: vaultHeaders,
    body: JSON.stringify({
      source: "moon",
      title: "Dandadan",
      requestType: "webtoon",
      requestedBy: ownerClaim.user.discordUserId,
      status: "completed",
      details: {
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-1",
          title: "Dandadan"
        },
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/dan-da-dan",
          libraryTypeSlug: "webtoon",
          coverUrl: "https://images.example/dandadan.jpg"
        },
        taskId: "task-complete-1",
        availability: "available"
      }
    })
  }).then((response) => response.json());

  const initialNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/requests`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.deepEqual(
    initialNotifications.notifications.map((entry) => entry.id).sort(),
    [
      `${approved.id}:approved`,
      `${denied.id}:denied`,
      String(completed.id)
    ].sort()
  );
  assert.equal(
    initialNotifications.notifications.find((entry) => entry.id === `${approved.id}:approved`)?.linkUrl,
    "https://pax-kun.com/myrequests"
  );
  assert.equal(
    initialNotifications.notifications.find((entry) => entry.id === String(completed.id))?.titleUrl,
    "https://pax-kun.com/title/webtoon/dan-da-dan"
  );

  const claim = () => fetch(`${baseUrl}/api/internal/portal/notifications/requests/${approved.id}%3Aapproved/delivery`, {
    method: "POST", headers: portalHeaders,
    body: JSON.stringify({phase: "claim", discordUserId: ownerClaim.user.discordUserId})
  }).then(response => response.json());
  assert.equal((await claim()).action, "send");
  assert.equal((await claim()).action, "reconcile");

  const approvedAck = await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${encodeURIComponent(`${approved.id}:approved`)}/ack`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({})
  }).then((response) => response.json());
  assert.equal(approvedAck.requestId, `${approved.id}:approved`);
  assert.equal((await claim()).action, "acked");

  const deniedAck = await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${encodeURIComponent(`${denied.id}:denied`)}/ack`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({})
  }).then((response) => response.json());
  assert.equal(deniedAck.requestId, `${denied.id}:denied`);

  const remainingNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/requests`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.deepEqual(
    remainingNotifications.notifications.map((entry) => entry.id).sort(),
    [
      String(completed.id)
    ].sort()
  );

  const completedAck = await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${completed.id}/ack`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({})
  }).then((response) => response.json());
  assert.equal(completedAck.requestId, String(completed.id));

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage emits blocked, ready, source-found, and expired request notifications for duplicate waitlists and unavailable requests", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({libraryTitles: [defaultLibraryTitle]});
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  try {
    const ownerClaim = await signInViaDiscord(baseUrl);
    const portalHeaders = {
      "Authorization": "Bearer portal-dev-token",
      "Content-Type": "application/json"
    };
    const vaultHeaders = {
      "Authorization": "Bearer vault-dev-token",
      "Content-Type": "application/json"
    };

    await fetch(`http://127.0.0.1:${vaultPort}/api/service/users/upsert-discord`, {
      method: "POST",
      headers: vaultHeaders,
      body: JSON.stringify({
        discordUserId: "reader-2",
        username: "Reader Two",
        role: "member"
      })
    });
    await fetch(`http://127.0.0.1:${vaultPort}/api/service/users/upsert-discord`, {
      method: "POST",
      headers: vaultHeaders,
      body: JSON.stringify({
        discordUserId: "reader-3",
        username: "Reader Three",
        role: "member"
      })
    });

    const blocked = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
      method: "POST",
      headers: vaultHeaders,
      body: JSON.stringify({
        source: "moon",
        title: "One Piece",
        requestType: "manga",
        requestedBy: ownerClaim.user.discordUserId,
        status: "pending",
        details: {
          query: "one piece",
          selectedMetadata: {
            provider: "mangadex",
            providerSeriesId: "md-op",
            title: "One Piece"
          },
          selectedDownload: {
            providerId: "weebcentral",
            titleUrl: "https://weebcentral.com/series/one-piece",
            requestType: "manga"
          },
          availability: "available",
          waitlist: [{
            discordUserId: "reader-2",
            username: "Reader Two",
            source: "moon",
            attachedAt: "2026-04-21T00:00:00.000Z"
          }]
        }
      })
    }).then((response) => response.json());

    const completed = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
      method: "POST",
      headers: vaultHeaders,
      body: JSON.stringify({
        source: "moon",
        title: "Dandadan",
        requestType: "webtoon",
        requestedBy: ownerClaim.user.discordUserId,
        status: "completed",
        details: {
          query: "dandadan",
          selectedMetadata: {
            provider: "mangadex",
            providerSeriesId: "md-1",
            title: "Dandadan"
          },
          selectedDownload: {
            providerId: "weebcentral",
            titleUrl: "https://weebcentral.com/series/dan-da-dan",
            requestType: "webtoon",
            libraryTypeSlug: "webtoon"
          },
          availability: "available",
          waitlist: [{
            discordUserId: "reader-3",
            username: "Reader Three",
            source: "discord",
            attachedAt: "2026-04-21T00:00:00.000Z"
          }]
        }
      })
    }).then((response) => response.json());

    const sourceFound = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
      method: "POST",
      headers: vaultHeaders,
      body: JSON.stringify({
        source: "moon",
        title: "No Source Yet",
        requestType: "manga",
        requestedBy: ownerClaim.user.discordUserId,
        status: "pending",
        details: {
          query: "no source yet",
          selectedMetadata: {
            provider: "mangadex",
            providerSeriesId: "md-unavailable",
            title: "No Source Yet"
          },
          availability: "available",
          sourceFoundAt: "2026-04-21T12:00:00.000Z",
          sourceFoundOptions: [{
            providerId: "weebcentral",
            providerName: "WeebCentral",
            titleName: "No Source Yet",
            titleUrl: "https://weebcentral.com/series/no-source-yet",
            requestType: "manga",
            libraryTypeLabel: "Manga",
            libraryTypeSlug: "manga"
          }]
        }
      })
    }).then((response) => response.json());

    const expired = await fetch(`http://127.0.0.1:${vaultPort}/api/service/requests`, {
      method: "POST",
      headers: vaultHeaders,
      body: JSON.stringify({
        source: "moon",
        title: "Never Matched",
        requestType: "manga",
        requestedBy: ownerClaim.user.discordUserId,
        status: "expired",
        details: {
          query: "never matched",
          selectedMetadata: {
            provider: "mangadex",
            providerSeriesId: "md-expired",
            title: "Never Matched"
          },
          availability: "unavailable"
        }
      })
    }).then((response) => response.json());

    const notifications = await fetch(`${baseUrl}/api/internal/portal/notifications/requests`, {
      headers: portalHeaders
    }).then((response) => response.json());
    const ids = notifications.notifications.map((entry) => entry.id).sort();
    assert.ok(ids.includes(`${blocked.id}:blocked:reader-2`));
    assert.ok(!ids.includes(`${completed.id}:approved`));
    assert.ok(ids.includes(String(completed.id)));
    assert.ok(ids.includes(`${completed.id}:ready:reader-3`));
    assert.ok(ids.includes(`${sourceFound.id}:source-found`));
    assert.ok(ids.includes(`${expired.id}:expired`));

    const sourceFoundNotification = notifications.notifications.find((entry) => entry.id === `${sourceFound.id}:source-found`);
    assert.equal(sourceFoundNotification.sourceFoundOptions.length, 1);
    assert.equal(sourceFoundNotification.sourceFoundOptions[0].providerId, "weebcentral");

    await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${encodeURIComponent(`${blocked.id}:blocked:reader-2`)}/ack`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({})
    });
    await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${encodeURIComponent(`${completed.id}:ready:reader-3`)}/ack`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({})
    });
    await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${encodeURIComponent(`${sourceFound.id}:source-found`)}/ack`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({})
    });
    await fetch(`${baseUrl}/api/internal/portal/notifications/requests/${encodeURIComponent(`${expired.id}:expired`)}/ack`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({})
    });

    const afterAck = await fetch(`${baseUrl}/api/internal/portal/notifications/requests`, {
      headers: portalHeaders
    }).then((response) => response.json());
    const afterAckIds = afterAck.notifications.map((entry) => entry.id);
    assert.equal(afterAckIds.includes(`${blocked.id}:blocked:reader-2`), false);
    assert.equal(afterAckIds.includes(`${completed.id}:ready:reader-3`), false);
    assert.equal(afterAckIds.includes(`${sourceFound.id}:source-found`), false);
    assert.equal(afterAckIds.includes(`${expired.id}:expired`), false);
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage round-trips brokered Portal Discord settings and exposes them in admin settings", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";
  process.env.SCRIPTARR_DISCORD_TOKEN = "discord-bot-token";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const headers = {
    "Authorization": `Bearer ${ownerClaim.token}`,
    "Content-Type": "application/json"
  };

  const savedDiscord = await fetch(`${baseUrl}/api/admin/settings/portal/discord`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      guildId: "guild-123",
      superuserId: "owner-1",
      onboarding: {
        channelId: "channel-456",
        template: "Welcome to {siteName}, {username}!"
      },
      notifications: {
        releaseChannelId: "release-789",
        updateChannelId: "updates-789",
        releaseChannelIdsByLibraryType: {
          manga: "manga-789",
          webtoon: "webtoon-789"
        }
      },
      appa: {
        enabled: true,
        adminMentionChannelIds: ["admins"],
        reviewEnabled: false,
        commands: {
          status: {
            enabled: true,
            roleId: "role-appa-status"
          }
        }
      },
      commands: {
        request: {
          enabled: true,
          roleId: "role-request"
        },
        subscribe: {
          enabled: false,
          roleId: "role-sub"
        }
      }
    })
  }).then((response) => response.json());

  assert.equal(savedDiscord.guildId, "guild-123");
  assert.equal(savedDiscord.superuserId, "owner-1");
  assert.equal(savedDiscord.commands.request.roleId, "role-request");
  assert.equal(savedDiscord.commands.subscribe.enabled, false);
  assert.equal(savedDiscord.notifications.releaseChannelId, "release-789");
  assert.equal(savedDiscord.notifications.updateChannelId, "updates-789");
  assert.deepEqual(savedDiscord.notifications.releaseChannelIdsByLibraryType, {
    manga: "manga-789",
    webtoon: "webtoon-789"
  });
  assert.equal(savedDiscord.appa.enabled, true);
  assert.equal(savedDiscord.appa.reviewEnabled, false);
  assert.deepEqual(savedDiscord.appa.adminMentionChannelIds, ["admins"]);
  assert.equal(savedDiscord.appa.commands.status.roleId, "role-appa-status");
  assert.equal(savedDiscord.runtime.authConfigured, true);
  assert.equal(savedDiscord.runtime.botTokenConfigured, true);

  const onboardingPreview = await fetch(`${baseUrl}/api/admin/settings/portal/discord/onboarding/test`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      username: "CaptainPax"
    })
  }).then((response) => response.json());
  assert.equal(onboardingPreview.rendered, "Welcome to Scriptarr, CaptainPax!");

  const discordPayload = await fetch(`${baseUrl}/api/moon-v3/admin/discord`, {
    headers
  }).then((response) => response.json());
  assert.equal(discordPayload.settings.notifications.releaseChannelId, "release-789");
  assert.equal(discordPayload.settings.notifications.updateChannelId, "updates-789");
  assert.equal(discordPayload.settings.notifications.releaseChannelIdsByLibraryType.webtoon, "webtoon-789");
  assert.ok(discordPayload.commandCatalog.some((command) => command.id === "request"));
  assert.equal(discordPayload.commandCatalog.find((command) => command.id === "status")?.splitOwner, "appa");
  assert.equal(discordPayload.commandCatalog.find((command) => command.id === "trivia")?.splitOwner, "both");

  const savedV3 = await fetch(`${baseUrl}/api/moon-v3/admin/discord`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      ...discordPayload.settings,
      notifications: {
        releaseChannelId: "release-999",
        updateChannelId: "updates-999",
        releaseChannelIdsByLibraryType: {
          manga: "manga-999"
        }
      }
    })
  }).then((response) => response.json());
  assert.equal(savedV3.settings.notifications.releaseChannelId, "release-999");
  assert.equal(savedV3.settings.notifications.updateChannelId, "updates-999");
  assert.equal(savedV3.settings.notifications.releaseChannelIdsByLibraryType.manga, "manga-999");
  assert.equal(savedV3.runtime.reload.ok, true);

  const releaseTest = await fetch(`${baseUrl}/api/moon-v3/admin/discord/release-notifications/test`, {
    method: "POST",
    headers,
    body: JSON.stringify(savedV3.settings)
  }).then((response) => response.json());
  assert.equal(releaseTest.channelId, "manga-999");
  assert.equal(releaseTest.notification.libraryTypeSlug, "manga");
  assert.equal(dependencyStub.calls.releaseNotificationTest, 1);

  const updateTest = await fetch(`${baseUrl}/api/moon-v3/admin/discord/update-notifications/test`, {
    method: "POST",
    headers,
    body: JSON.stringify(savedV3.settings)
  }).then((response) => response.json());
  assert.equal(updateTest.channelId, "updates-999");
  assert.equal(dependencyStub.calls.updateNotificationTest, 1);

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/settings/portal.githubUpdateDigest`, {
    method: "PUT",
    headers: {
      "Authorization": "Bearer vault-dev-token",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      value: {
        key: "portal.githubUpdateDigest",
        repository: {owner: "The-Noona-Project", repo: "Scriptarr", branch: "main"},
        lastPostedSha: "base-sha",
        pending: {
          id: "update:fallback1234",
          status: "ready",
          repository: "The-Noona-Project/Scriptarr",
          branch: "main",
          baseSha: "base-sha",
          latestSha: "fallback1234",
          latestFullSha: "fallback1234567890",
          compareUrl: "https://github.com/The-Noona-Project/Scriptarr/compare/base...main",
          commitCount: 1,
          commits: [{sha: "fallback1234", title: "Add waiting update guard", author: "Noona", date: "2026-05-16T00:00:00.000Z"}],
          summary: "Noona is in read-only fallback mode because LocalAI is unavailable right now.",
          createdAt: "2026-05-16T00:00:00.000Z"
        }
      }
    })
  });
  const blockedFallbackUpdateNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/updates`, {
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.deepEqual(blockedFallbackUpdateNotifications.notifications, []);

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/settings/portal.githubUpdateDigest`, {
    method: "PUT",
    headers: {
      "Authorization": "Bearer vault-dev-token",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      value: {
        key: "portal.githubUpdateDigest",
        repository: {owner: "The-Noona-Project", repo: "Scriptarr", branch: "main"},
        lastPostedSha: "base-sha",
        pending: {
          id: "update:abc123def456",
          status: "ready",
          repository: "The-Noona-Project/Scriptarr",
          branch: "main",
          baseSha: "base-sha",
          latestSha: "abc123def456",
          latestFullSha: "abc123def4567890",
          compareUrl: "https://github.com/The-Noona-Project/Scriptarr/compare/base...main",
          commitCount: 1,
          commits: [{sha: "abc123def456", title: "Add update summaries", author: "Noona", date: "2026-05-16T00:00:00.000Z"}],
          summary: [
            "Noona found a useful Scriptarr update for the admin lane.",
            "**What changed**",
            "- Update summaries are ready for Discord.",
            "**Try it**",
            "- Open the update post for the plain-language version."
          ].join("\n"),
          createdAt: "2026-05-16T00:00:00.000Z"
        }
      }
    })
  });
  const updateNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/updates`, {
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.equal(updateNotifications.notifications[0].channelId, "updates-999");
  assert.match(updateNotifications.notifications[0].summary, /\*\*What changed\*\*/);

  const updateAck = await fetch(`${baseUrl}/api/internal/portal/notifications/updates/update%3Aabc123def456/ack`, {
    method: "POST",
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.equal(updateAck.ok, true);
  const updateNotificationsAfterAck = await fetch(`${baseUrl}/api/internal/portal/notifications/updates`, {
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.deepEqual(updateNotificationsAfterAck.notifications, []);

  await fetch(`http://127.0.0.1:${vaultPort}/api/service/jobs/ingestrun_test_1`, {
    method: "PUT",
    headers: {
      "Authorization": "Bearer vault-dev-token",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      kind: "raven-library-ingest",
      ownerService: "scriptarr-raven",
      status: "running",
      requestedBy: "owner-1",
      payload: {
        libraryTypeSlug: "manga",
        libraryTypeLabel: "Manga",
        titleCount: 4
      },
      result: {
        totalTitles: 4,
        completedTitles: 2,
        failedTitles: 0,
        remainingTitles: 2
      },
      createdAt: "2026-05-23T01:00:00.000Z",
      updatedAt: "2026-05-23T01:10:00.000Z"
    })
  });
  const ingestNotifications = await fetch(`${baseUrl}/api/internal/portal/notifications/ingest-runs`, {
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.equal(ingestNotifications.notifications[0].id, "ingest:ingestrun_test_1:25");
  assert.equal(ingestNotifications.notifications[1].id, "ingest:ingestrun_test_1:50");
  assert.equal(ingestNotifications.notifications[0].discordUserId, "owner-1");

  const ingestAck = await fetch(`${baseUrl}/api/internal/portal/notifications/ingest-runs/ingest%3Aingestrun_test_1%3A25/ack`, {
    method: "POST",
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.equal(ingestAck.ok, true);
  const ingestNotificationsAfterAck = await fetch(`${baseUrl}/api/internal/portal/notifications/ingest-runs`, {
    headers: {"Authorization": "Bearer portal-dev-token"}
  }).then((response) => response.json());
  assert.equal(ingestNotificationsAfterAck.notifications.some((entry) => entry.id === "ingest:ingestrun_test_1:25"), false);

  const aggregatedSettings = await fetch(`${baseUrl}/api/moon-v3/admin/settings`, {
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`
    }
  }).then((response) => response.json());
  assert.equal(aggregatedSettings.discord.guildId, "guild-123");
  assert.equal(aggregatedSettings.discord.commands.request.roleId, "role-request");
  assert.equal(aggregatedSettings.discord.notifications.releaseChannelId, "release-999");
  assert.equal(aggregatedSettings.discord.notifications.updateChannelId, "updates-999");

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage no longer exposes a dev-session claim endpoint", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const response = await fetch(`http://127.0.0.1:${sagePort}/api/auth/claim`, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({discordUserId: "owner-1"})
  });

  assert.equal(response.status, 404);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage defaults a blank LocalAI model to the embedded Hermes model", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
  process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";

  installDiscordFetchStub();

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const ownerClaim = await signInViaDiscord(baseUrl);
  const response = await fetch(`${baseUrl}/api/admin/settings/oracle`, {
    method: "PUT",
    headers: {
      "Authorization": `Bearer ${ownerClaim.token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      enabled: true,
      provider: "localai",
      model: "",
      localAiProfileKey: "cpu",
      localAiImageMode: "preset",
      localAiCustomImage: ""
    })
  });
  const oracleSettings = await response.json();

  assert.equal(response.status, 200);
  assert.equal(oracleSettings.provider, "localai");
  assert.equal(oracleSettings.model, "Hermes-3-Llama-3.1-8B-Q4_K_S.gguf");

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage brokers Portal library ingest preview and run creation through Raven", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub({
    libraryTitles: [
      {id: "dan-da-dan", title: "Dandadan", libraryTypeSlug: "webtoon", libraryTypeLabel: "Webtoon", ingestStatus: "failed", chapterCount: 10},
      {id: "solo-leveling", title: "Solo Leveling", libraryTypeSlug: "webtoon", libraryTypeLabel: "Webtoon", ingestStatus: "pending", chapterCount: 42},
      {id: "berserk", title: "Berserk", libraryTypeSlug: "manga", libraryTypeLabel: "Manga", ingestStatus: "ready", chapterCount: 1}
    ],
    ingestOverview: {
      summary: {
        total: 3,
        ready: 1,
        failed: 1,
        pending: 1,
        hardware: {
          profile: "nvidia-avif",
          state: "ready",
          encoder: "ffmpeg/av1_nvenc"
        }
      },
      runs: [
        {runId: "ingest-run-manga", status: "running", filters: {libraryTypeSlug: "manga"}},
        {runId: "ingest-run-webtoon", status: "running", filters: {libraryTypeSlug: "webtoon"}}
      ]
    }
  });
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const portalHeaders = {
    "Authorization": "Bearer portal-dev-token",
    "Content-Type": "application/json"
  };
  const oracleHeaders = {
    "Authorization": "Bearer oracle-dev-token",
    "Content-Type": "application/json"
  };

  try {
    const missingToken = await fetch(`${baseUrl}/api/internal/portal/library/ingest/preview`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({libraryTypeSlug: "webtoon"})
    });
    assert.equal(missingToken.status, 401);

    const wrongService = await fetch(`${baseUrl}/api/internal/portal/library/ingest/runs`, {
      method: "POST",
      headers: oracleHeaders,
      body: JSON.stringify({libraryTypeSlug: "webtoon"})
    });
    assert.equal(wrongService.status, 403);

    const missingType = await fetch(`${baseUrl}/api/internal/portal/library/ingest/preview`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({})
    });
    assert.equal(missingType.status, 400);

    const discordConfig = await fetch(`${baseUrl}/api/internal/portal/discord-config`, {
      headers: portalHeaders
    }).then((response) => response.json());
    assert.equal(discordConfig.commandCatalog.find((command) => command.id === "ingest")?.splitOwner, "appa");
    assert.equal(discordConfig.discord.appa.commands.ingest.enabled, true);

    const preview = await fetch(`${baseUrl}/api/internal/portal/library/ingest/preview`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({libraryTypeSlug: "Webtoon"})
    }).then((response) => response.json());
    assert.equal(preview.type, "webtoon");
    assert.equal(preview.libraryTypeSlug, "webtoon");
    assert.equal(preview.libraryTypeLabel, "Webtoon");
    assert.equal(preview.titleCount, 2);
    assert.equal(preview.hardware.profile, "nvidia-avif");
    assert.equal(preview.activeRun, null);
    assert.equal(dependencyStub.calls.library, 0);
    assert.equal(dependencyStub.calls.ingestOverview, 0);
    assert.equal(dependencyStub.calls.libraryCard, 1);
    assert.equal(dependencyStub.calls.health >= 1, true);

    const runResponse = await fetch(`${baseUrl}/api/internal/portal/library/ingest/runs`, {
      method: "POST",
      headers: portalHeaders,
      body: JSON.stringify({libraryTypeSlug: "webtoon", requestedBy: "owner-1"})
    });
    const runPayload = await runResponse.json();
    assert.equal(runResponse.status, 202);
    assert.equal(runPayload.runId, "ingest-run-1");
    assert.equal(runPayload.filters.libraryTypeSlug, "webtoon");
    assert.equal(runPayload.filters.type, "webtoon");
    assert.equal(runPayload.filters.requestedBy, "owner-1");
    assert.equal(dependencyStub.calls.ingestRunCreate, 1);
  } finally {
    await closeServer(sageServer);
    await closeServer(vaultServer);
    await closeServer(dependencyStub.server);
  }
});

test("sage brokers service-to-service routes with internal service auth", async () => {
  const {app: vaultApp, store: vaultStore} = await createVaultApp();
  const taskReads = [], listTasks = vaultStore.listRavenDownloadTasks.bind(vaultStore);
  vaultStore.listRavenDownloadTasks = filters => {taskReads.push(filters); return listTasks(filters);};
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;

  const portalHeaders = {
    "Authorization": "Bearer portal-dev-token",
    "Content-Type": "application/json"
  };
  const oracleHeaders = {
    "Authorization": "Bearer oracle-dev-token",
    "Content-Type": "application/json"
  };
  const ravenHeaders = {
    "Authorization": "Bearer raven-dev-token",
    "Content-Type": "application/json"
  };
  const vaultHeaders = {
    "Authorization": "Bearer sage-dev-token"
  };

  const createdUser = await fetch(`${baseUrl}/api/internal/vault/users/upsert-discord`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      discordUserId: "discord-123",
      username: "Portal User",
      role: "member"
    })
  }).then((response) => response.json());
  assert.equal(createdUser.discordUserId, "discord-123");

  const request = await fetch(`${baseUrl}/api/internal/vault/requests`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      source: "discord",
      title: "The Fable",
      requestType: "manga",
      requestedBy: "discord-123"
    })
  }).then((response) => response.json());
  assert.equal(request.title, "The Fable");

  const portalDiscordConfig = await fetch(`${baseUrl}/api/internal/portal/discord-config`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.equal(portalDiscordConfig.discord.guildId, "");
  assert.equal(portalDiscordConfig.commandCatalog.some((entry) => entry.id === "downloadall"), true);

  const librarySearch = await fetch(`${baseUrl}/api/internal/portal/library/search?query=dandadan`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.equal(librarySearch.results[0].title, "Dandadan");
  assert.match(librarySearch.results[0].moonTitleUrl, /\/title\/webtoon\/dan-da-dan$/);

  const intakeSearch = await fetch(`${baseUrl}/api/internal/portal/intake/search?query=dandadan`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.equal(intakeSearch.results[0].availability, "available");

  const discordRequest = await fetch(`${baseUrl}/api/internal/portal/requests`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      source: "discord",
      requestedBy: "discord-123",
      query: "dandadan",
      selectedMetadata: {
        provider: "mangadex",
        providerSeriesId: "md-1",
        title: "Dandadan"
      }
    })
  }).then((response) => response.json());
  assert.equal(discordRequest.status, "pending");
  assert.equal(discordRequest.details.selectedDownload, null);

  const ravenPatchedRequest = await fetch(`${baseUrl}/api/internal/vault/requests/${discordRequest.id}`, {
    method: "PATCH",
    headers: ravenHeaders,
    body: JSON.stringify({
      status: "downloading",
      detailsMerge: {
        availability: "available",
        selectedDownload: {
          providerId: "weebcentral",
          titleName: "Dandadan",
          titleUrl: "https://weebcentral.com/series/dan-da-dan"
        }
      }
    })
  }).then((response) => response.json());
  assert.equal(ravenPatchedRequest.status, "downloading");

  const following = await fetch(`${baseUrl}/api/internal/portal/following`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      discordUserId: "discord-123",
      titleId: "dan-da-dan",
      title: "Dandadan",
      latestChapter: "166",
      mediaType: "webtoon",
      libraryTypeLabel: "Webtoon",
      libraryTypeSlug: "webtoon"
    })
  }).then((response) => response.json());
  assert.equal(following.following[0].libraryTypeSlug, "webtoon");

  const bulkQueue = await fetch(`${baseUrl}/api/internal/portal/raven/bulk-queue`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      providerId: "weebcentral",
      type: "Manga",
      nsfw: false,
      titlePrefix: "a",
      requestedBy: "owner-1"
    })
  }).then((response) => response.json());
  assert.equal(bulkQueue.status, "queued");
  assert.equal(dependencyStub.calls.bulkQueue, 1);

  const rejectedBulkQueue = await fetch(`${baseUrl}/api/internal/portal/raven/bulk-queue`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      providerId: "mangadex",
      type: "Manga",
      nsfw: false,
      titlePrefix: "a",
      requestedBy: "owner-1"
    })
  });
  assert.equal(rejectedBulkQueue.status, 400);
  assert.equal(dependencyStub.calls.bulkQueue, 1);

  const bulkRun = await fetch(`${baseUrl}/api/internal/portal/downloads/bulk-runs`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      providerId: "weebcentral",
      type: "all",
      nsfw: false,
      titlePrefix: "all",
      requestedBy: "owner-1"
    })
  }).then((response) => response.json());
  assert.equal(bulkRun.runId, "bulk-run-1");
  assert.equal(bulkRun.status, "paused");
  assert.equal(dependencyStub.calls.bulkRunCreate, 1);

  const bulkRunStatus = await fetch(`${baseUrl}/api/internal/portal/downloads/bulk-runs/bulk-run-1`, {
    headers: portalHeaders
  }).then((response) => response.json());
  assert.equal(bulkRunStatus.message, "Waiting for owner continuation.");
  assert.equal(dependencyStub.calls.bulkRunStatus, 1);

  const bulkRunContinue = await fetch(`${baseUrl}/api/internal/portal/downloads/bulk-runs/bulk-run-1/continue`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({requestedBy: "owner-1"})
  }).then((response) => response.json());
  assert.equal(bulkRunContinue.message, "Next batch queued.");
  assert.equal(dependencyStub.calls.bulkRunContinue, 1);

  const bulkRunCancel = await fetch(`${baseUrl}/api/internal/portal/downloads/bulk-runs/bulk-run-1/cancel`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({requestedBy: "owner-1"})
  }).then((response) => response.json());
  assert.equal(bulkRunCancel.status, "cancelled");
  assert.equal(dependencyStub.calls.bulkRunCancel, 1);

  const oracleStatus = await fetch(`${baseUrl}/api/internal/warden/bootstrap`, {
    headers: oracleHeaders
  }).then((response) => response.json());
  assert.equal(oracleStatus.managedNetworkName, "scriptarr-network-bootstrap");

  const updatedOracleSettings = await fetch(`${baseUrl}/api/internal/vault/settings/oracle.settings`, {
    method: "PUT",
    headers: {
      "Authorization": "Bearer warden-dev-token",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      value: {
        provider: "localai",
        model: "gpt-4"
      }
    })
  }).then((response) => response.json());
  assert.equal(updatedOracleSettings.value.provider, "localai");

  const brokeredOracleSettings = await fetch(`${baseUrl}/api/internal/vault/settings/oracle.settings`, {
    headers: {
      "Authorization": "Bearer warden-dev-token"
    }
  }).then((response) => response.json());
  assert.equal(brokeredOracleSettings.value.model, "gpt-4");

  const oracleChat = await fetch(`${baseUrl}/api/internal/oracle/chat`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({message: "hello"})
  }).then((response) => response.json());
  assert.equal(oracleChat.reply, "stubbed:hello");

  const noonaRemember = await fetch(`${baseUrl}/api/internal/portal/noona-chat`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      message: "remember that I like cozy manga",
      user: {discordUserId: "discord-123", username: "Portal User"},
      guildId: "guild-1",
      channelId: "general"
    })
  }).then((response) => response.json());
  assert.equal(noonaRemember.reply, "I will remember that.");

  const noonaRecall = await fetch(`${baseUrl}/api/internal/portal/noona-chat`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      message: "what do you remember about me?",
      user: {discordUserId: "discord-123", username: "Portal User"},
      guildId: "guild-1",
      channelId: "general"
    })
  }).then((response) => response.json());
  assert.doesNotMatch(noonaRecall.reply, /cozy manga/i);
  assert.match(noonaRecall.privateNotes.join(" "), /cozy manga/i);

  const ravenJob = await fetch(`${baseUrl}/api/internal/jobs/raven-job-1`, {
    method: "PUT",
    headers: ravenHeaders,
    body: JSON.stringify({
      kind: "download",
      ownerService: "scriptarr-raven",
      status: "queued",
      label: "Raven download"
    })
  }).then((response) => response.json());
  assert.equal(ravenJob.jobId, "raven-job-1");

  const checkpointUrl = `${baseUrl}/api/internal/jobs/raven-job-1/tasks/batch-a`;
  const checkpoint = await fetch(checkpointUrl, {method: "PUT", headers: ravenHeaders, body: JSON.stringify({taskKey: "bulk-batch", status: "running"})});
  assert.equal(checkpoint.status, 200);
  assert.equal((await fetch(checkpointUrl, {headers: ravenHeaders}).then(r => r.json())).taskId, "batch-a");
  assert.equal((await fetch(`${baseUrl}/api/internal/jobs/wrong-job/tasks/batch-a`, {headers: ravenHeaders})).status, 404);
  assert.equal((await fetch(checkpointUrl, {headers: portalHeaders})).status, 403);
  const batches = await fetch(`${baseUrl}/api/internal/jobs/raven-job-1/tasks?taskKey=bulk-batch`, {headers: ravenHeaders}).then(r => r.json());
  assert.equal(batches.length, 1);

  const ravenTask = await fetch(`${baseUrl}/api/internal/vault/raven/download-tasks/task-broker-1`, {
    method: "PUT",
    headers: ravenHeaders,
    body: JSON.stringify({
      taskId: "task-broker-1",
      titleId: "dan-da-dan",
      titleName: "Dandadan",
      titleUrl: "https://weebcentral.com/series/dan-da-dan",
      providerId: "weebcentral",
      requestId: String(discordRequest.id),
      requestType: "webtoon",
      requestedBy: "discord-123",
      status: "queued",
      percent: 0
    })
  }).then((response) => response.json());
  assert.equal(ravenTask.taskId, "task-broker-1");
  assert.deepEqual(taskReads.at(-1), {taskId: "task-broker-1"});

  const exactTask = await fetch(`${baseUrl}/api/internal/vault/raven/download-tasks?taskId=task-broker-1`, {headers: ravenHeaders}).then(r => r.json());
  assert.equal(exactTask.length, 1); assert.equal(exactTask[0].taskId, "task-broker-1");
  assert.deepEqual(taskReads.at(-1), {taskId: "task-broker-1"});
  const readsBeforeInvalid = taskReads.length;
  assert.equal((await fetch(`${baseUrl}/api/internal/vault/raven/download-tasks?taskId=x&taskId=y`, {headers: ravenHeaders})).status, 400);
  assert.equal(taskReads.length, readsBeforeInvalid);

  const durableEvents = await fetch(`http://127.0.0.1:${vaultPort}/api/service/events?domain=requests&domain=activity&domain=system`, {
    headers: vaultHeaders
  }).then((response) => response.json());
  assert.equal(durableEvents.some((event) =>
    event.domain === "requests"
    && event.eventType === "request-downloading"
    && event.targetId === String(discordRequest.id)
  ), true);
  assert.equal(durableEvents.some((event) =>
    event.domain === "activity"
    && event.eventType === "download-task-created"
    && event.targetId === "task-broker-1"
  ), true);
  assert.equal(durableEvents.some((event) =>
    event.domain === "system"
    && event.eventType === "job-created"
    && event.targetId === "raven-job-1"
  ), true);

  const removedRavenTask = await fetch(`${baseUrl}/api/internal/vault/raven/download-tasks/task-broker-1`, {
    method: "DELETE",
    headers: ravenHeaders
  }).then((response) => response.json());
  assert.equal(removedRavenTask.removed, 1);
  assert.deepEqual(taskReads.at(-1), {taskId: "task-broker-1"});

  const removalEvents = await fetch(`http://127.0.0.1:${vaultPort}/api/service/events?domain=activity`, {
    headers: vaultHeaders
  }).then((response) => response.json());
  assert.equal(removalEvents.some((event) =>
    event.eventType === "download-task-removed"
    && event.targetId === "task-broker-1"
  ), true);

  const forbidden = await fetch(`${baseUrl}/api/internal/jobs/raven-job-1`, {
    headers: portalHeaders
  });
  assert.equal(forbidden.status, 403);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage returns a service error instead of crashing when an internal proxy fetch fails", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  const closedServer = http.createServer();
  closedServer.listen(0);
  const closedPort = closedServer.address().port;
  await closeServer(closedServer);

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${closedPort}`;

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const portalHeaders = {
    "Authorization": "Bearer portal-dev-token",
    "Content-Type": "application/json"
  };

  const failedProxy = await fetch(`${baseUrl}/api/internal/portal/raven/bulk-queue`, {
    method: "POST",
    headers: portalHeaders,
    body: JSON.stringify({
      providerId: "weebcentral",
      type: "Manga",
      nsfw: false,
      titlePrefix: "s",
      requestedBy: "owner-1"
    })
  });
  const failedPayload = await failedProxy.json();
  assert.equal(failedProxy.status, 503);
  assert.match(failedPayload.error, /fetch failed/i);

  const stillAlive = await fetch(`${baseUrl}/api/internal/portal/discord-config`, {
    headers: portalHeaders
  });
  assert.equal(stillAlive.status, 200);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});

test("sage returns a service error instead of crashing when a brokered Vault call fails", async () => {
  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  const closedServer = http.createServer();
  closedServer.listen(0);
  const closedPort = closedServer.address().port;
  await closeServer(closedServer);

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${closedPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ravenHeaders = {
    "Authorization": "Bearer raven-dev-token",
    "Content-Type": "application/json"
  };

  const failedBrokerCall = await fetch(`${baseUrl}/api/internal/vault/raven/titles/title-1`, {
    headers: ravenHeaders
  });
  const failedPayload = await failedBrokerCall.json();
  assert.equal(failedBrokerCall.status, 500);
  assert.match(failedPayload.error, /fetch failed/i);

  const stillAlive = await fetch(`${baseUrl}/health`);
  assert.equal(stillAlive.status, 200);

  await closeServer(sageServer);
  await closeServer(dependencyStub.server);
});

test("sage brokers oversized Raven title payloads without tripping internal JSON limits", async () => {
  const {app: vaultApp} = await createVaultApp();
  const vaultServer = vaultApp.listen(0);
  const vaultPort = vaultServer.address().port;

  const dependencyStub = await createDependencyStub();
  dependencyStub.server.listen(0);
  const dependencyPort = dependencyStub.server.address().port;

  process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${vaultPort}`;
  process.env.SCRIPTARR_WARDEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_PORTAL_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_ORACLE_BASE_URL = `http://127.0.0.1:${dependencyPort}`;
  process.env.SCRIPTARR_RAVEN_BASE_URL = `http://127.0.0.1:${dependencyPort}`;

  const {app: sageApp} = await createSageApp();
  const sageServer = sageApp.listen(0);
  const sagePort = sageServer.address().port;
  const baseUrl = `http://127.0.0.1:${sagePort}`;
  const ravenHeaders = {
    "Authorization": "Bearer raven-dev-token",
    "Content-Type": "application/json"
  };

  const oversizedTitle = {
    id: "title-large",
    title: "Oversized Title Payload",
    mediaType: "manhwa",
    libraryTypeLabel: "Manhwa",
    libraryTypeSlug: "manhwa",
    status: "active",
    latestChapter: "411",
    coverAccent: "#ff6a3d",
    summary: "x".repeat(150_000),
    releaseLabel: "2026",
    chapterCount: 411,
    chaptersDownloaded: 411,
    author: "Scriptarr",
    tags: ["action"],
    aliases: ["Oversized"],
    metadataProvider: "mangadex",
    metadataMatchedAt: "2026-04-21T00:00:00.000Z",
    relations: [],
    sourceUrl: "https://weebcentral.com/series/oversized-title",
    coverUrl: "https://cdn.example.com/oversized.jpg",
    workingRoot: "/downloads/downloading/manhwa/Oversized_Title",
    downloadRoot: "/downloads/downloaded/manhwa/Oversized_Title",
    chapters: Array.from({length: 411}, (_value, index) => readyIngestChapter({
      id: `title-large-c${index + 1}`,
      label: `Chapter ${index + 1}`,
      chapterNumber: String(index + 1),
      pageCount: 12,
      releaseDate: "2026-04-21T00:00:00.000Z",
      available: true,
      archivePath: `/downloads/downloaded/manhwa/Oversized_Title/Chapter_${index + 1}.cbz`,
      sourceUrl: `https://weebcentral.com/chapters/oversized-${index + 1}`
    }))
  };

  const stored = await fetch(`${baseUrl}/api/internal/vault/raven/titles/title-large`, {
    method: "PUT",
    headers: ravenHeaders,
    body: JSON.stringify(oversizedTitle)
  });
  assert.equal(stored.status, 200);

  const unauthorizedChapterWrite = await fetch(`${baseUrl}/api/internal/vault/raven/titles/title-large/chapters/title-large-c2`, {
    method: "PUT",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({chapter: oversizedTitle.chapters[1]})
  });
  assert.equal(unauthorizedChapterWrite.status, 401);

  const chapterCheckpoint = await fetch(`${baseUrl}/api/internal/vault/raven/titles/title-large/chapters/title-large-c2`, {
    method: "PUT",
    headers: ravenHeaders,
    body: JSON.stringify({
      chapter: {
        ...oversizedTitle.chapters[1],
        ingestStatus: "ready",
        ingestRevision: "avif-single-checkpoint",
        ingestedPageCount: 12,
        ingestedAt: "2026-04-21T00:05:00.000Z",
        ingestManifestPath: "/downloads/ingested/manhwa/title-large/title-large-c2/manifest.json"
      }
    })
  });
  assert.equal(chapterCheckpoint.status, 200);

  const loaded = await fetch(`${baseUrl}/api/internal/vault/raven/titles/title-large`, {
    headers: ravenHeaders
  }).then((response) => response.json());
  assert.equal(loaded.id, "title-large");
  assert.equal(loaded.chapters.length, 411);
  assert.equal(loaded.chapters.find((chapter) => chapter.id === "title-large-c1").ingestRevision, oversizedTitle.chapters[0].ingestRevision);
  assert.equal(loaded.chapters.find((chapter) => chapter.id === "title-large-c2").ingestRevision, "avif-single-checkpoint");
  assert.equal(loaded.summary.length, 150_000);

  await closeServer(sageServer);
  await closeServer(vaultServer);
  await closeServer(dependencyStub.server);
});



test("library card failures are retryable and redact internal diagnostics without taking down Sage", async () => {
  let vaultServer, proxyServer, sageServer, dependencyStub, failing = false;
  try {
    const {app: vaultApp} = await createVaultApp(); vaultServer = vaultApp.listen(0);
    const vaultPort = vaultServer.address().port;
    const proxy = createVaultRouteFailureProxy({targetBaseUrl: `http://127.0.0.1:${vaultPort}`,
      shouldFail: request => failing && request.url?.startsWith("/api/service/raven/title-cards")});
    proxyServer = proxy.server.listen(0);
    dependencyStub = await createDependencyStub({libraryTitles: [ownerSmokeLibraryTitle]}); dependencyStub.server.listen(0);
    const dependencyPort = dependencyStub.server.address().port;
    process.env.SCRIPTARR_VAULT_BASE_URL = `http://127.0.0.1:${proxyServer.address().port}`;
    for (const key of ["WARDEN", "PORTAL", "ORACLE", "RAVEN"]) process.env[`SCRIPTARR_${key}_BASE_URL`] = `http://127.0.0.1:${dependencyPort}`;
    process.env.SCRIPTARR_PUBLIC_BASE_URL = "https://pax-kun.com";
    process.env.SCRIPTARR_DISCORD_CLIENT_ID = "discord-client-id";
    process.env.SCRIPTARR_DISCORD_CLIENT_SECRET = "discord-client-secret";
    installDiscordFetchStub();
    const {app} = await createSageApp(); sageServer = app.listen(0); const baseUrl = `http://127.0.0.1:${sageServer.address().port}`;
    const owner = await signInViaDiscord(baseUrl); const headers = {Authorization: `Bearer ${owner.token}`};
    await seedVaultRavenTitle(vaultPort, ownerSmokeLibraryTitle);
    failing = true;
    const response = await fetch(`${baseUrl}/api/moon-v3/user/library?view=card`, {headers});
    assert.equal(response.status, 503); assert.equal(response.headers.get("retry-after"), "2");
    const payload = await response.json(); assert.equal(payload.code, "LIBRARY_UNAVAILABLE"); assert.equal(payload.retryable, true);
    assert.doesNotMatch(payload.error, /Vault|Raven|database|Forced/i);
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    failing = false;
    const restored = await fetch(`${baseUrl}/api/moon-v3/user/library?view=card`, {headers});
    assert.equal(restored.status, 200); assert.equal((await restored.json()).titles.length, 1);
  } finally {await Promise.all([sageServer, proxyServer, vaultServer, dependencyStub?.server].filter(Boolean).map(closeServer));}
});
