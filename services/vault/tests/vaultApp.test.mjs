import test from "node:test";
import assert from "node:assert/strict";

process.env.SCRIPTARR_VAULT_DRIVER = "memory";
process.env.SCRIPTARR_SERVICE_TOKENS = JSON.stringify({"scriptarr-sage": "sage-dev-token"});

const {createVaultApp} = await import("../lib/createVaultApp.mjs");

test("vault MySQL keepalive skips overlapping probes", async () => {
  let healthCalls = 0;
  const healthResolvers = [];
  const warnings = [];
  const store = {
    driver: "mysql",
    async init() {},
    async pruneExpiredSessions() {
      return {removed: 0};
    },
    async pruneEvents() {
      return {removed: 0};
    },
    health() {
      healthCalls += 1;
      return new Promise((resolve) => {
        healthResolvers.push(resolve);
      });
    }
  };
  const runtime = await createVaultApp({
    config: {
      driver: "mysql",
      serviceTokens: {},
      mysqlKeepAliveIntervalMs: 5,
      slowStoreOperationMs: 1
    },
    storeFactory: () => store,
    logger: {
      info() {},
      warn(message, payload) {
        warnings.push({message, payload});
      }
    }
  });

  try {
    await new Promise((resolve) => setTimeout(resolve, 25));

    assert.equal(healthCalls, 1);
    assert.equal(
      warnings.some((entry) => /keepalive skipped/i.test(entry.message)),
      true
    );
  } finally {
    runtime.close();
    for (const resolve of healthResolvers) {
      resolve({database: "ok"});
    }
  }
});

test("vault exposes bootstrap status and request intake lifecycle", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const bootstrap = await fetch(`${baseUrl}/api/public/bootstrap-status`).then((response) => response.json());
  assert.equal(bootstrap.ownerClaimed, false);

  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const request = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "Dandadan",
      requestType: "manga",
      notes: "Please add volume extras",
      requestedBy: "123",
      details: {
        query: "dandadan",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-1",
          title: "Dandadan"
        },
        selectedDownload: null,
        availability: "unavailable"
      }
    })
  }).then((response) => response.json());

  assert.equal(request.status, "unavailable");
  assert.equal(request.details.query, "dandadan");
  assert.equal(request.workKey, "metadata:mangadex::md-1");
  assert.equal(request.details.requestWorkKey, "metadata:mangadex::md-1");
  assert.equal(request.timeline.at(-1).type, "unavailable");

  const updated = await fetch(`${baseUrl}/api/service/requests/${request.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      status: "queued",
      detailsMerge: {
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/abc",
          titleName: "Dandadan"
        },
        availability: "available",
        jobId: "job-1",
        taskId: "task-1"
      },
      eventType: "queued",
      actor: "owner"
    })
  }).then((response) => response.json());

  assert.equal(updated.status, "queued");
  assert.equal(updated.details.jobId, "job-1");
  assert.equal(updated.details.taskId, "task-1");
  assert.equal(updated.workKey, "download:weebcentral::https://weebcentral.com/series/abc");
  assert.equal(updated.details.requestWorkKind, "download");
  assert.equal(updated.timeline.at(-1).actor, "owner");

  const setting = await fetch(`${baseUrl}/api/service/settings/oracle.settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: {
        enabled: false,
        provider: "openai"
      }
    })
  }).then((response) => response.json());

  assert.equal(setting.value.provider, "openai");

  const secret = await fetch(`${baseUrl}/api/service/secrets/oracle.openai.apiKey`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: "test-openai-key"
    })
  }).then((response) => response.json());

  assert.equal(secret.value, "test-openai-key");

  server.close();
});

test("vault profile-only user update preserves auth fields and requires service auth", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const created = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "profile-user-1",
      username: "Before",
      avatarUrl: "https://cdn.example/before.png",
      role: "member",
      permissions: ["create_requests"]
    })
  }).then((response) => response.json());

  const session = await fetch(`${baseUrl}/api/service/sessions`, {
    method: "POST",
    headers,
    body: JSON.stringify({discordUserId: "profile-user-1"})
  }).then((response) => response.json());
  const sessionUserBefore = await fetch(`${baseUrl}/api/service/sessions/${encodeURIComponent(session.token)}`, {
    headers
  }).then((response) => response.json());
  assert.equal(sessionUserBefore.username, "Before");

  const rejected = await fetch(`${baseUrl}/api/service/users/profile-user-1/profile`, {
    method: "PATCH",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({username: "Nope", avatarUrl: null})
  });
  assert.equal(rejected.status, 401);

  const updated = await fetch(`${baseUrl}/api/service/users/profile-user-1/profile`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      username: "After",
      avatarUrl: "https://cdn.example/after.png",
      role: "owner",
      permissions: ["admin"],
      groups: ["owner"]
    })
  }).then((response) => response.json());

  assert.equal(created.role, "member");
  assert.equal(updated.username, "After");
  assert.equal(updated.avatarUrl, "https://cdn.example/after.png");
  assert.equal(updated.role, "member");
  assert.deepEqual(updated.permissions, created.permissions);

  const sessionUser = await fetch(`${baseUrl}/api/service/sessions/${encodeURIComponent(session.token)}`, {
    headers
  }).then((response) => response.json());
  assert.equal(sessionUser.username, "After");
  assert.equal(sessionUser.role, "member");

  server.close();
});

test("vault deletes persisted Raven download tasks", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  await fetch(`${baseUrl}/api/service/raven/download-tasks/task-remove-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taskId: "task-remove-1",
      titleName: "Ares",
      titleUrl: "https://weebcentral.com/series/ares",
      requestType: "manhwa",
      status: "failed",
      percent: 90
    })
  });

  const selected = await fetch(`${baseUrl}/api/service/raven/download-tasks?taskId=task-remove-1`, {headers}).then(response => response.json());
  assert.deepEqual(selected.map(task => task.taskId), ["task-remove-1"]);
  assert.deepEqual(await fetch(`${baseUrl}/api/service/raven/download-tasks?taskId=missing`, {headers}).then(response => response.json()), []);

  const removed = await fetch(`${baseUrl}/api/service/raven/download-tasks/task-remove-1`, {
    method: "DELETE",
    headers
  }).then((response) => response.json());
  assert.equal(removed.removed, 1);
  assert.deepEqual(await fetch(`${baseUrl}/api/service/raven/download-tasks?taskId=task-remove-1`, {headers}).then(response => response.json()), []);

  const tasks = await fetch(`${baseUrl}/api/service/raven/download-tasks`, {
    headers
  }).then((response) => response.json());
  assert.equal(tasks.some((task) => task.taskId === "task-remove-1"), false);

  server.close();
});

test("vault preserves Raven download task heartbeat timestamps", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };
  const updatedAt = "2026-05-24T13:53:01.613Z";

  const task = await fetch(`${baseUrl}/api/service/raven/download-tasks/task-heartbeat-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taskId: "task-heartbeat-1",
      titleName: "Age Matters",
      titleUrl: "https://weebcentral.com/series/age-matters",
      requestType: "oel",
      status: "running",
      percent: 12,
      updatedAt
    })
  }).then((response) => response.json());

  assert.equal(task.updatedAt, updatedAt);

  const tasks = await fetch(`${baseUrl}/api/service/raven/download-tasks`, {
    headers
  }).then((response) => response.json());
  assert.equal(tasks.find((entry) => entry.taskId === "task-heartbeat-1")?.updatedAt, updatedAt);

  server.close();
});

test("vault durably rejects duplicate active request work keys and releases them when requests stop being active", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const first = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "One Piece",
      requestType: "manga",
      requestedBy: "123",
      status: "pending",
      details: {
        query: "one piece",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-one-piece",
          title: "One Piece"
        },
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/one-piece",
          titleName: "One Piece"
        },
        availability: "available"
      }
    })
  });
  assert.equal(first.status, 201);

  const duplicate = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon-admin",
      title: "One Piece",
      requestType: "manga",
      requestedBy: "456",
      status: "pending",
      details: {
        query: "one piece",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-one-piece-alt",
          title: "One Piece"
        },
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/one-piece",
          titleName: "One Piece"
        },
        availability: "available"
      }
    })
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json()).code, "REQUEST_WORK_KEY_CONFLICT");

  const metadataFirst = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "Blue Box",
      requestType: "manga",
      requestedBy: "123",
      status: "unavailable",
      details: {
        query: "blue box",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-blue-box",
          title: "Blue Box"
        },
        availability: "unavailable"
      }
    })
  });
  assert.equal(metadataFirst.status, 201);

  const metadataDuplicate = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "discord",
      title: "Blue Box",
      requestType: "manga",
      requestedBy: "789",
      status: "unavailable",
      details: {
        query: "blue box",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-blue-box",
          title: "Blue Box"
        },
        availability: "unavailable"
      }
    })
  });
  assert.equal(metadataDuplicate.status, 409);
  assert.equal((await metadataDuplicate.json()).code, "REQUEST_WORK_KEY_CONFLICT");

  const alternateUnavailable = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "One Piece (Official Colored)",
      requestType: "manga",
      requestedBy: "123",
      status: "unavailable",
      details: {
        query: "one piece official colored",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-one-piece-color",
          title: "One Piece (Official Colored)"
        },
        availability: "unavailable"
      }
    })
  });
  assert.equal(alternateUnavailable.status, 201);

  const conflictingResolve = await fetch(`${baseUrl}/api/service/requests/3`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      detailsMerge: {
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/one-piece",
          titleName: "One Piece"
        },
        availability: "available"
      },
      actor: "owner-1"
    })
  });
  assert.equal(conflictingResolve.status, 409);
  assert.equal((await conflictingResolve.json()).code, "REQUEST_WORK_KEY_CONFLICT");

  const denied = await fetch(`${baseUrl}/api/service/requests/1`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      status: "denied",
      actor: "owner-1"
    })
  });
  assert.equal(denied.status, 200);

  const recreated = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "One Piece",
      requestType: "manga",
      requestedBy: "123",
      status: "pending",
      details: {
        query: "one piece",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-one-piece",
          title: "One Piece"
        },
        selectedDownload: {
          providerId: "weebcentral",
          titleUrl: "https://weebcentral.com/series/one-piece",
          titleName: "One Piece"
        },
        availability: "available"
      }
    })
  });
  assert.equal(recreated.status, 201);

  server.close();
});

test("vault persists generic jobs and job tasks through the service API", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const job = await fetch(`${baseUrl}/api/service/jobs/job-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      kind: "service-update",
      ownerService: "scriptarr-warden",
      status: "running",
      label: "Managed service update",
      payload: {
        requestedServices: ["scriptarr-moon"]
      }
    })
  }).then((response) => response.json());

  assert.equal(job.jobId, "job-1");
  assert.equal(job.kind, "service-update");

  const task = await fetch(`${baseUrl}/api/service/jobs/job-1/tasks/task-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      taskKey: "pull-images",
      label: "Pull candidate images",
      status: "completed",
      percent: 100
    })
  }).then((response) => response.json());

  assert.equal(task.taskId, "task-1");
  assert.equal(task.jobId, "job-1");

  const listedJobs = await fetch(`${baseUrl}/api/service/jobs?ownerService=scriptarr-warden&kind=service-update`, {
    headers
  }).then((response) => response.json());
  assert.equal(listedJobs.length, 1);
  assert.equal(listedJobs[0].jobId, "job-1");

  const listedTasks = await fetch(`${baseUrl}/api/service/jobs/job-1/tasks`, {
    headers
  }).then((response) => response.json());
  assert.equal(listedTasks.length, 1);
  assert.equal(listedTasks[0].taskKey, "pull-images");
  const pointTask = await fetch(`${baseUrl}/api/service/jobs/job-1/tasks/task-1`, {headers});
  assert.equal(pointTask.status, 200);
  assert.equal((await pointTask.json()).taskId, "task-1");
  assert.equal((await fetch(`${baseUrl}/api/service/jobs/other/tasks/task-1`, {headers})).status, 404);
  assert.deepEqual(await fetch(`${baseUrl}/api/service/jobs/job-1/tasks?taskKey=bulk-batch`, {headers}).then(r => r.json()), []);

  server.close();
});

test("vault stores brokered portal discord settings and user-scoped follow state", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const discordSettings = await fetch(`${baseUrl}/api/service/settings/portal.discord`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: {
        guildId: "guild-123",
        superuserId: "owner-1",
        onboarding: {
          channelId: "channel-456",
          template: "Welcome to {siteName}, {username}!"
        },
        commands: {
          request: {
            enabled: true,
            roleId: "role-request"
          }
        }
      }
    })
  }).then((response) => response.json());

  assert.equal(discordSettings.value.guildId, "guild-123");
  assert.equal(discordSettings.value.onboarding.channelId, "channel-456");

  const following = await fetch(`${baseUrl}/api/service/settings/moon.following.discord-123`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: [{
        titleId: "dan-da-dan",
        title: "Dandadan",
        libraryTypeSlug: "webtoon"
      }]
    })
  }).then((response) => response.json());

  assert.equal(following.value[0].titleId, "dan-da-dan");

  const loadedFollowing = await fetch(`${baseUrl}/api/service/settings/moon.following.discord-123`, {
    headers
  }).then((response) => response.json());
  assert.equal(loadedFollowing.value[0].libraryTypeSlug, "webtoon");

  server.close();
});

test("vault persists Raven titles with cover and managed roots", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const title = await fetch(`${baseUrl}/api/service/raven/titles/title-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      id: "title-1",
      title: "Solo Leveling: Ragnarok",
      mediaType: "manhwa",
      libraryTypeLabel: "Manhwa",
      libraryTypeSlug: "manhwa",
      status: "active",
      latestChapter: "46",
      chapterCount: 46,
      chaptersDownloaded: 46,
      coverUrl: "https://cdn.example.com/solo.jpg",
      workingRoot: "/downloads/downloading/manhwa/Solo_Leveling_Ragnarok",
      downloadRoot: "/downloads/downloaded/manhwa/Solo_Leveling_Ragnarok",
      chapters: [{
        id: "title-1-c45",
        label: "Chapter 45",
        chapterNumber: "45",
        pageCount: 18,
        releaseDate: "2026-04-20",
        available: true,
        archivePath: "/downloads/downloaded/manhwa/Solo_Leveling_Ragnarok/Chapter_45.cbz",
        sourceUrl: "https://weebcentral.com/chapters/title-1-45"
      }, {
        id: "title-1-c46",
        label: "Chapter 46",
        chapterNumber: "46",
        pageCount: 21,
        releaseDate: "2026-04-21",
        available: true,
        archivePath: "/downloads/downloaded/manhwa/Solo_Leveling_Ragnarok/Chapter_46.cbz",
        sourceUrl: "https://weebcentral.com/chapters/title-1-46"
      }]
    })
  }).then((response) => response.json());

  assert.equal(title.id, "title-1");
  assert.equal(title.coverUrl, "https://cdn.example.com/solo.jpg");
  assert.equal(title.downloadRoot, "/downloads/downloaded/manhwa/Solo_Leveling_Ragnarok");
  assert.equal(title.chapters.length, 2);
  assert.deepEqual(title.chapters.map((chapter) => chapter.id).sort(), ["title-1-c45", "title-1-c46"]);

  const listed = await fetch(`${baseUrl}/api/service/raven/titles`, {
    headers
  }).then((response) => response.json());
  assert.equal(listed.length, 1);
  assert.equal(listed[0].workingRoot, "/downloads/downloading/manhwa/Solo_Leveling_Ragnarok");
  assert.equal(listed[0].chapters.length, 2);
  assert.deepEqual(listed[0].chapters.map((chapter) => chapter.id).sort(), ["title-1-c45", "title-1-c46"]);

  server.close();
});

test("vault exposes compact Raven title cards without chapter payloads", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };
  const upsertTitle = (title) => fetch(`${baseUrl}/api/service/raven/titles/${title.id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      mediaType: "manga",
      libraryTypeLabel: "Manga",
      libraryTypeSlug: "manga",
      status: "active",
      latestChapter: "1",
      chapterCount: 1,
      chaptersDownloaded: 1,
      workingRoot: `/downloads/downloading/manga/${title.id}`,
      downloadRoot: `/downloads/downloaded/manga/${title.id}`,
      chapters: [{
        id: `${title.id}-c1`,
        label: "Chapter 1",
        chapterNumber: "1",
        pageCount: 12,
        available: true,
        archivePath: `/downloads/downloaded/manga/${title.id}/Chapter_1.cbz`,
        ingestStatus: "ready",
        ingestRevision: "avif-test-revision",
        ingestedPageCount: 12,
        ingestedAt: "2026-04-24T00:00:00.000Z",
        ingestManifestPath: `/downloads/ingested/manga/${title.id}/${title.id}-c1/manifest.json`
      }],
      ...title
    })
  });

  await upsertTitle({
    id: "dan-da-dan",
    title: "Dandadan",
    tags: ["action"],
    aliases: ["Dan Da Dan"],
    chapterCount: 2,
    chaptersDownloaded: 2,
    chapters: [{
      id: "dan-da-dan-c1",
      label: "Chapter 1",
      chapterNumber: "1",
      pageCount: 12,
      available: true,
      archivePath: "/downloads/downloaded/manga/dan-da-dan/Chapter_1.cbz",
      ingestStatus: "ready",
      ingestRevision: "avif-test-revision",
      ingestedPageCount: 12,
      ingestedAt: "2026-04-24T00:00:00.000Z",
      ingestManifestPath: "/downloads/ingested/manga/dan-da-dan/dan-da-dan-c1/manifest.json"
    }, {
      id: "dan-da-dan-c2",
      label: "Chapter 2",
      chapterNumber: "2",
      pageCount: 10,
      available: true,
      archivePath: "/downloads/downloaded/manga/dan-da-dan/Chapter_2.cbz",
      ingestStatus: "ready",
      ingestRevision: "avif-test-revision",
      ingestedPageCount: 10,
      ingestedAt: "2026-04-24T00:00:00.000Z",
      ingestManifestPath: "/downloads/ingested/manga/dan-da-dan/dan-da-dan-c2/manifest.json"
    }]
  });
  const duplicateDandadan = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan-copy`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      id: "dan-da-dan-copy",
      title: "Dandadan",
      mediaType: "manga",
      libraryTypeLabel: "Manga",
      libraryTypeSlug: "manga",
      status: "active",
      latestChapter: "2",
      chapterCount: 2,
      chaptersDownloaded: 2,
      workingRoot: "/downloads/downloading/manga/Dandadan_Copy",
      downloadRoot: "/downloads/downloaded/manga/Dandadan_Copy"
    })
  }).then((response) => response.json());
  assert.equal(duplicateDandadan.id, "dan-da-dan");
  await upsertTitle({id: "blue-box", title: "Blue Box", tags: ["sports"], aliases: []});
  await upsertTitle({
    id: "solo-leveling",
    title: "Solo Leveling",
    mediaType: "manhwa",
    libraryTypeLabel: "Manhwa",
    libraryTypeSlug: "manhwa",
    tags: ["action"],
    aliases: ["Only I Level Up"]
  });
  await upsertTitle({id: "twentieth-century-boys", title: "20th Century Boys", tags: ["mystery"], aliases: []});

  const firstPage = await fetch(`${baseUrl}/api/service/raven/title-cards?pageSize=1&sort=title`, {headers}).then((response) => response.json());
  assert.equal(firstPage.titles.length, 1);
  assert.equal(firstPage.pageInfo.pageSize, 1);
  assert.equal(firstPage.pageInfo.hasMore, true);
  assert.equal(firstPage.counts.total, 4);
  assert.equal(Object.hasOwn(firstPage.titles[0], "chapters"), false);
  assert.equal(Object.hasOwn(firstPage.titles[0], "workingRoot"), false);
  assert.equal(Object.hasOwn(firstPage.titles[0], "downloadRoot"), false);

  const mangaPage = await fetch(`${baseUrl}/api/service/raven/title-cards?type=manga&pageSize=60`, {headers}).then((response) => response.json());
  assert.deepEqual(mangaPage.titles.map((title) => title.title), ["20th Century Boys", "Blue Box", "Dandadan"]);
  assert.equal(mangaPage.counts.byType.manga, 3);

  const letterPage = await fetch(`${baseUrl}/api/service/raven/title-cards?letter=D`, {headers}).then((response) => response.json());
  assert.deepEqual(letterPage.titles.map((title) => title.title), ["Dandadan"]);
  assert.equal(letterPage.pageInfo.total, 1);

  const symbolPage = await fetch(`${baseUrl}/api/service/raven/title-cards?letter=%23`, {headers}).then((response) => response.json());
  assert.deepEqual(symbolPage.titles.map((title) => title.title), ["20th Century Boys"]);
  assert.equal(symbolPage.counts.byLetter["#"], 1);

  const queryPage = await fetch(`${baseUrl}/api/service/raven/title-cards?q=only%20i`, {headers}).then((response) => response.json());
  assert.deepEqual(queryPage.titles.map((title) => title.title), ["Solo Leveling"]);

  const exactIdPage = await fetch(`${baseUrl}/api/service/raven/title-cards?ids=solo-leveling,dan-da-dan&pageSize=10`, {headers}).then((response) => response.json());
  assert.deepEqual(exactIdPage.titles.map((title) => title.id), ["solo-leveling", "dan-da-dan"]);
  assert.equal(exactIdPage.titles.some((title) => Object.hasOwn(title, "chapters")), false);
  const aliasIdPage = await fetch(`${baseUrl}/api/service/raven/title-cards?ids=dan-da-dan-copy&pageSize=10`, {headers}).then((response) => response.json());
  assert.deepEqual(aliasIdPage.titles.map((title) => title.id), ["dan-da-dan"]);

  const fullTitles = await fetch(`${baseUrl}/api/service/raven/titles`, {headers}).then((response) => response.json());
  assert.equal(fullTitles.find((title) => title.id === "dan-da-dan").chapters.length, 2);
  assert.equal(fullTitles.filter((title) => title.title === "Dandadan").length, 1);

  const initialTargets = await fetch(`${baseUrl}/api/service/reader-targets/reader-1?titleId=dan-da-dan&titleId=solo-leveling`, {headers}).then((response) => response.json());
  assert.equal(initialTargets["dan-da-dan"].kind, "first");
  assert.equal(initialTargets["dan-da-dan"].chapterId, "dan-da-dan-c1");

  await fetch(`${baseUrl}/api/service/read-state/chapter/read`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      mediaId: "dan-da-dan",
      chapterId: "dan-da-dan-c1"
    })
  });
  const nextUnreadTargets = await fetch(`${baseUrl}/api/service/reader-targets/reader-1?titleId=dan-da-dan`, {headers}).then((response) => response.json());
  assert.equal(nextUnreadTargets["dan-da-dan"].kind, "next-unread");
  assert.equal(nextUnreadTargets["dan-da-dan"].chapterId, "dan-da-dan-c2");

  const titleSummary = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan/summary?discordUserId=reader-1`, {headers}).then((response) => response.json());
  assert.equal(titleSummary.title.id, "dan-da-dan");
  assert.equal(Object.hasOwn(titleSummary.title, "chapters"), false);
  assert.equal(Object.hasOwn(titleSummary.title, "workingRoot"), false);
  assert.equal(Object.hasOwn(titleSummary.title, "downloadRoot"), false);
  assert.equal(titleSummary.title.userState.readAvailableCount, 1);
  assert.equal(titleSummary.title.userState.unreadAvailableCount, 1);
  assert.equal(titleSummary.primaryChapter.id, "dan-da-dan-c2");
  assert.equal(titleSummary.latestChapter.id, "dan-da-dan-c2");
  const aliasSummary = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan-copy/summary?discordUserId=reader-1`, {headers}).then((response) => response.json());
  assert.equal(aliasSummary.title.id, "dan-da-dan");

  const chapterPageOne = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan/chapters?discordUserId=reader-1&pageSize=1&sort=number-asc`, {headers}).then((response) => response.json());
  assert.deepEqual(chapterPageOne.chapters.map((chapter) => chapter.id), ["dan-da-dan-c1"]);
  assert.equal(chapterPageOne.chapters[0].read, true);
  assert.equal(chapterPageOne.pageInfo.hasMore, true);

  const chapterPageTwo = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan/chapters?discordUserId=reader-1&pageSize=1&sort=number-asc&cursor=${encodeURIComponent(chapterPageOne.pageInfo.nextCursor)}`, {headers}).then((response) => response.json());
  assert.deepEqual(chapterPageTwo.chapters.map((chapter) => chapter.id), ["dan-da-dan-c2"]);
  assert.equal(chapterPageTwo.chapters[0].read, false);
  assert.equal(chapterPageTwo.pageInfo.hasMore, false);

  const unreadChapters = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan/chapters?discordUserId=reader-1&filter=unread`, {headers}).then((response) => response.json());
  assert.deepEqual(unreadChapters.chapters.map((chapter) => chapter.id), ["dan-da-dan-c2"]);

  const searchedChapters = await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan/chapters?discordUserId=reader-1&q=chapter%202`, {headers}).then((response) => response.json());
  assert.deepEqual(searchedChapters.chapters.map((chapter) => chapter.id), ["dan-da-dan-c2"]);

  await fetch(`${baseUrl}/api/service/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      mediaId: "solo-leveling",
      chapterLabel: "Chapter 1",
      positionRatio: 0.45,
      bookmark: {
        chapterId: "solo-leveling-c1",
        pageIndex: 4
      }
    })
  });
  const progressTargets = await fetch(`${baseUrl}/api/service/reader-targets/reader-1?titleId=solo-leveling`, {headers}).then((response) => response.json());
  assert.equal(progressTargets["solo-leveling"].kind, "continue");
  assert.equal(progressTargets["solo-leveling"].chapterId, "solo-leveling-c1");
  assert.equal(progressTargets["solo-leveling"].pageIndex, 4);

  await upsertTitle({
    id: "legacy-webp-title",
    title: "Legacy WebP Title",
    ingestStatus: "ready",
    ingestedChapterCount: 1,
    chapters: [{
      id: "legacy-webp-title-c1",
      label: "Chapter 1",
      chapterNumber: "1",
      pageCount: 10,
      available: true,
      archivePath: "/downloads/downloaded/manga/legacy-webp-title/Chapter_1.cbz",
      ingestStatus: "ready",
      ingestRevision: "webp-old-revision",
      ingestedPageCount: 10,
      ingestedAt: "2026-04-24T00:00:00.000Z",
      ingestManifestPath: "/downloads/ingested/manga/legacy-webp-title/legacy-webp-title-c1/manifest.json"
    }]
  });
  const staleCard = await fetch(`${baseUrl}/api/service/raven/title-cards?ids=legacy-webp-title`, {headers}).then((response) => response.json());
  assert.equal(staleCard.titles[0].ingestStatus, "pending");
  assert.equal(staleCard.titles[0].ingestedChapterCount, 0);
  const staleTargets = await fetch(`${baseUrl}/api/service/reader-targets/reader-1?titleId=legacy-webp-title`, {headers}).then((response) => response.json());
  assert.equal(staleTargets["legacy-webp-title"], null);
  const staleSummary = await fetch(`${baseUrl}/api/service/raven/titles/legacy-webp-title/summary?discordUserId=reader-1`, {headers}).then((response) => response.json());
  assert.equal(staleSummary.title.userState.totalAvailableChapters, 0);
  assert.equal(staleSummary.primaryChapter, null);

  server.close();
});

test("vault upserts one Raven chapter without replacing sibling chapters", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  await fetch(`${baseUrl}/api/service/raven/titles/blue-period`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      id: "blue-period",
      title: "Blue Period",
      mediaType: "manga",
      libraryTypeLabel: "Manga",
      libraryTypeSlug: "manga",
      status: "active",
      latestChapter: "2",
      chapterCount: 2,
      chaptersDownloaded: 2,
      workingRoot: "/downloads/downloading/manga/Blue_Period",
      downloadRoot: "/downloads/downloaded/manga/Blue_Period",
      chapters: [{
        id: "blue-period-c1",
        label: "Chapter 1",
        chapterNumber: "1",
        pageCount: 10,
        available: true,
        archivePath: "/downloads/downloaded/manga/Blue_Period/Chapter_1.cbz",
        ingestStatus: "ready",
        ingestRevision: "avif-test-revision",
        ingestedPageCount: 10,
        ingestedAt: "2026-04-24T00:00:00.000Z",
        ingestManifestPath: "/downloads/ingested/manga/blue-period/blue-period-c1/manifest.json"
      }, {
        id: "blue-period-c2",
        label: "Chapter 2",
        chapterNumber: "2",
        pageCount: 11,
        available: true,
        archivePath: "/downloads/downloaded/manga/Blue_Period/Chapter_2.cbz",
        ingestStatus: "pending"
      }]
    })
  });

  await fetch(`${baseUrl}/api/service/raven/titles/blue-period-copy`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      id: "blue-period-copy",
      title: "Blue Period",
      mediaType: "manga",
      libraryTypeLabel: "Manga",
      libraryTypeSlug: "manga",
      status: "active",
      latestChapter: "2",
      chapterCount: 2,
      chaptersDownloaded: 2,
      workingRoot: "/downloads/downloading/manga/Blue_Period_Copy",
      downloadRoot: "/downloads/downloaded/manga/Blue_Period_Copy"
    })
  });

  const before = await fetch(`${baseUrl}/api/service/raven/titles/blue-period/chapters`, {headers}).then((response) => response.json());
  assert.equal(before.chapters.length, 2);
  assert.equal(before.chapters.find((chapter) => chapter.id === "blue-period-c2").ingestStatus, "pending");

  const updated = await fetch(`${baseUrl}/api/service/raven/titles/blue-period-copy/chapters/blue-period-c2`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      chapter: {
        id: "ignored-route-id-wins",
        label: "Chapter 2",
        chapterNumber: "2",
        pageCount: 11,
        available: true,
        archivePath: "/downloads/downloaded/manga/Blue_Period/Chapter_2.cbz",
        ingestStatus: "ready",
        ingestRevision: "avif-single-checkpoint",
        ingestedPageCount: 11,
        ingestedAt: "2026-04-24T00:05:00.000Z",
        ingestManifestPath: "/downloads/ingested/manga/blue-period/blue-period-c2/manifest.json"
      }
    })
  }).then((response) => response.json());
  assert.equal(updated.id, "blue-period-c2");
  assert.equal(updated.ingestStatus, "ready");

  const after = await fetch(`${baseUrl}/api/service/raven/titles/blue-period/chapters`, {headers}).then((response) => response.json());
  assert.equal(after.chapters.length, 2);
  assert.equal(after.chapters.find((chapter) => chapter.id === "blue-period-c1").ingestStatus, "ready");
  assert.equal(after.chapters.find((chapter) => chapter.id === "blue-period-c2").ingestRevision, "avif-single-checkpoint");

  server.close();
});

test("vault returns conflicts for duplicate owner claims and stale request revisions", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const firstOwner = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "owner-1",
      username: "Owner One",
      claimOwner: true
    })
  });
  assert.equal(firstOwner.status, 200);

  const duplicateOwner = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "owner-2",
      username: "Owner Two",
      claimOwner: true
    })
  });
  assert.equal(duplicateOwner.status, 409);
  assert.equal((await duplicateOwner.json()).code, "OWNER_ALREADY_CLAIMED");

  const request = await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "Blame!",
      requestType: "manga",
      notes: "",
      requestedBy: "owner-1"
    })
  }).then((response) => response.json());

  const updated = await fetch(`${baseUrl}/api/service/requests/${request.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      status: "queued",
      eventType: "queued",
      actor: "owner-1",
      revision: request.revision
    })
  });
  assert.equal(updated.status, 200);

  const stale = await fetch(`${baseUrl}/api/service/requests/${request.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      status: "denied",
      actor: "owner-1",
      revision: request.revision
    })
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, "REQUEST_REVISION_CONFLICT");

  server.close();
});

test("vault promotes an existing configured member when they claim first owner", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  try {
    const member = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        discordUserId: "owner-1",
        username: "Existing Owner",
        role: "member"
      })
    }).then((response) => response.json());
    assert.equal(member.role, "member");

    const bootstrapBefore = await fetch(`${baseUrl}/api/public/bootstrap-status`).then((response) => response.json());
    assert.equal(bootstrapBefore.ownerClaimed, false);

    const promoted = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        discordUserId: "owner-1",
        username: "Existing Owner",
        role: "owner",
        claimOwner: true
      })
    }).then((response) => response.json());
    assert.equal(promoted.role, "owner");

    const bootstrapAfter = await fetch(`${baseUrl}/api/public/bootstrap-status`).then((response) => response.json());
    assert.equal(bootstrapAfter.ownerClaimed, true);
    assert.equal(bootstrapAfter.ownerDiscordUserId, "owner-1");
  } finally {
    server.close();
  }
});

test("vault manages permission groups, durable events, and deleted-user recreation through the default group", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const owner = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "owner-1",
      username: "Owner One",
      claimOwner: true
    })
  }).then((response) => response.json());
  assert.equal(owner.role, "owner");

  const ownerRefresh = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "owner-1",
      username: "Owner Refreshed",
      role: "member"
    })
  }).then((response) => response.json());
  assert.equal(ownerRefresh.role, "owner");

  const reader = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      username: "Reader One"
    })
  }).then((response) => response.json());
  assert.equal(reader.role, "member");
  assert.equal(reader.groups[0].id, "member-ai");
  assert.equal(reader.permissions.includes("use_noona_chat"), true);

  const accessOverview = await fetch(`${baseUrl}/api/service/access`, {
    headers
  }).then((response) => response.json());
  assert.equal(accessOverview.defaultGroupId, "member-ai");
  assert.equal(accessOverview.groups.length >= 4, true);

  const opsGroup = await fetch(`${baseUrl}/api/service/permission-groups`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Requests Ops",
      description: "Custom request moderators",
      permissions: ["read_library", "read_requests"],
      adminGrants: {
        requests: "root",
        users: "read"
      }
    })
  }).then((response) => response.json());
  assert.equal(opsGroup.id, "requests-ops");
  assert.equal(opsGroup.adminGrants.requests, "root");

  const updatedReader = await fetch(`${baseUrl}/api/service/users/reader-1/groups`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      groupIds: ["requests-ops"]
    })
  }).then((response) => response.json());
  assert.deepEqual(updatedReader.groups.map((group) => group.id), ["requests-ops"]);
  assert.equal(updatedReader.adminGrants.requests, "root");

  const invalidGroupResponse = await fetch(`${baseUrl}/api/service/users/reader-1/groups`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      groupIds: ["missing-group"]
    })
  });
  assert.equal(invalidGroupResponse.status, 409);
  const readerAfterInvalidGroup = await fetch(`${baseUrl}/api/service/users/by-discord/reader-1`, {
    headers
  }).then((response) => response.json());
  assert.deepEqual(readerAfterInvalidGroup.groups.map((group) => group.id), ["requests-ops"]);

  await fetch(`${baseUrl}/api/service/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dice",
      discordUserId: "reader-1",
      chapterLabel: "Chapter 388",
      positionRatio: 0.5,
      bookmark: {
        page: 12
      }
    })
  });

  await fetch(`${baseUrl}/api/service/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      domain: "users",
      eventType: "group-updated",
      actorType: "owner",
      actorId: "owner-1",
      actorLabel: "Owner One",
      targetType: "permission-group",
      targetId: "requests-ops",
      message: "Owner One updated the Requests Ops group.",
      createdAt: "2025-01-01T00:00:00.000Z"
    })
  });
  await fetch(`${baseUrl}/api/service/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      domain: "access",
      eventType: "user-groups-updated",
      actorType: "owner",
      actorId: "owner-1",
      actorLabel: "Owner One",
      targetType: "user",
      targetId: "reader-1",
      message: "Owner One updated Reader One's groups."
    })
  });

  const accessEvents = await fetch(`${baseUrl}/api/service/events?domain=access`, {
    headers
  }).then((response) => response.json());
  assert.equal(accessEvents.length, 1);
  assert.equal(accessEvents[0].domain, "access");

  const filteredEvents = await fetch(
    `${baseUrl}/api/service/events?domain=access&eventType=user-groups-updated&severity=info&targetType=user&q=Reader`,
    {headers}
  ).then((response) => response.json());
  assert.equal(filteredEvents.length, 1);
  assert.equal(filteredEvents[0].targetId, "reader-1");

  const pruneResult = await fetch(`${baseUrl}/api/service/events/prune?retentionDays=30`, {
    method: "DELETE",
    headers
  }).then((response) => response.json());
  assert.equal(pruneResult.removed >= 1, true);

  const deletedUser = await fetch(`${baseUrl}/api/service/users/reader-1`, {
    method: "DELETE",
    headers
  }).then((response) => response.json());
  assert.equal(deletedUser.discordUserId, "reader-1");

  const preservedProgress = await fetch(`${baseUrl}/api/service/progress/reader-1`, {
    headers
  }).then((response) => response.json());
  assert.equal(preservedProgress.length, 1);
  assert.equal(preservedProgress[0].chapterLabel, "Chapter 388");

  const recreatedReader = await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      username: "Reader One Again"
    })
  }).then((response) => response.json());
  assert.equal(recreatedReader.role, "member");
  assert.equal(recreatedReader.groups[0].id, "member-ai");

  server.close();
});

test("vault stores durable API keys as hashed records and preserves them through content reset", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const systemKey = await fetch(`${baseUrl}/api/service/api-keys`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Automation",
      kind: "system",
      keyHash: "a".repeat(64),
      keyPrefix: "scr_system_abc",
      groupIds: ["admin"],
      createdBy: {
        actorType: "owner",
        actorId: "owner-1",
        actorLabel: "Owner One"
      }
    })
  }).then((response) => response.json());
  assert.equal(systemKey.kind, "system");
  assert.equal(systemKey.keyHash, "a".repeat(64));
  assert.equal(systemKey.secret, undefined);
  assert.deepEqual(systemKey.groupIds, ["admin"]);

  const userKey = await fetch(`${baseUrl}/api/service/api-keys`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "Reader Sync",
      kind: "user",
      keyHash: "b".repeat(64),
      keyPrefix: "scr_user_abc",
      ownerDiscordUserId: "reader-1",
      groupIds: ["admin"],
      createdBy: {
        actorType: "user",
        actorId: "reader-1",
        actorLabel: "Reader One"
      }
    })
  }).then((response) => response.json());
  assert.equal(userKey.kind, "user");
  assert.equal(userKey.ownerDiscordUserId, "reader-1");
  assert.deepEqual(userKey.groupIds, []);

  const resolved = await fetch(`${baseUrl}/api/service/api-keys/resolve`, {
    method: "POST",
    headers,
    body: JSON.stringify({keyHash: "a".repeat(64)})
  }).then((response) => response.json());
  assert.equal(resolved.id, systemKey.id);
  assert.ok(resolved.lastUsedAt);

  const disabled = await fetch(`${baseUrl}/api/service/api-keys/${systemKey.id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({
      enabled: false,
      groupIds: ["moderator"]
    })
  }).then((response) => response.json());
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.groupIds, ["moderator"]);

  const disabledResolve = await fetch(`${baseUrl}/api/service/api-keys/resolve`, {
    method: "POST",
    headers,
    body: JSON.stringify({keyHash: "a".repeat(64)})
  });
  assert.equal(disabledResolve.status, 404);

  const revoked = await fetch(`${baseUrl}/api/service/api-keys/${userKey.id}`, {
    method: "DELETE",
    headers
  }).then((response) => response.json());
  assert.equal(revoked.enabled, false);
  assert.ok(revoked.revokedAt);

  await fetch(`${baseUrl}/api/service/content-reset/execute`, {
    method: "POST",
    headers,
    body: JSON.stringify({})
  });

  const keysAfterReset = await fetch(`${baseUrl}/api/service/api-keys`, {
    headers
  }).then((response) => response.json());
  assert.equal(keysAfterReset.some((entry) => entry.id === systemKey.id), true);
  assert.equal(keysAfterReset.some((entry) => entry.id === userKey.id), true);

  server.close();
});

test("vault exposes safe database explorer summaries, redaction, and settings edits", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  await fetch(`${baseUrl}/api/service/settings/raven.vpn`, {
    method: "PUT",
    headers,
    body: JSON.stringify({value: {enabled: false, region: "us_california"}})
  });
  await fetch(`${baseUrl}/api/service/secrets/oracle.openai.apiKey`, {
    method: "PUT",
    headers,
    body: JSON.stringify({value: "sk-secret"})
  });

  const overview = await fetch(`${baseUrl}/api/service/database/overview`, {headers}).then((response) => response.json());
  assert.equal(overview.driver, "memory");
  assert.equal(overview.tables.some((table) => table.name === "settings" && table.editable), true);
  assert.equal(overview.tables.some((table) => table.name === "secrets" && !table.editable), true);

  const secretsTable = await fetch(`${baseUrl}/api/service/database/tables/secrets`, {headers}).then((response) => response.json());
  assert.equal(secretsTable.rows[0].secret_value, "[redacted]");

  const settingsTable = await fetch(`${baseUrl}/api/service/database/tables/settings?q=raven.vpn`, {headers}).then((response) => response.json());
  assert.equal(settingsTable.rows[0].setting_key, "raven.vpn");
  assert.deepEqual(settingsTable.rows[0].setting_value, {enabled: false, region: "us_california"});

  const updated = await fetch(`${baseUrl}/api/service/database/tables/settings/rows/raven.vpn`, {
    method: "PUT",
    headers,
    body: JSON.stringify({value: {enabled: true, region: "us_west"}})
  }).then((response) => response.json());
  assert.deepEqual(updated.value, {enabled: true, region: "us_west"});

  const missing = await fetch(`${baseUrl}/api/service/database/tables/not_real`, {headers});
  assert.equal(missing.status, 404);

  server.close();
});

test("vault clears title read state, chapter reads, and progress when a title is reset unread", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  await fetch(`${baseUrl}/api/service/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dan-da-dan",
      discordUserId: "reader-reset",
      chapterLabel: "Chapter 166",
      positionRatio: 0.5,
      bookmark: {
        chapterId: "dandadan-c166",
        pageIndex: 2
      }
    })
  });

  const titleRead = await fetch(`${baseUrl}/api/service/read-state/title/read`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-reset",
      mediaId: "dan-da-dan",
      chapterIds: ["dandadan-c166", "dandadan-c167"],
      startedAt: "2026-04-23T00:00:00.000Z",
      completedAt: "2026-04-23T01:00:00.000Z"
    })
  }).then((response) => response.json());
  assert.equal(titleRead.titleState.mediaId, "dan-da-dan");
  assert.equal(titleRead.chapterReads.length, 2);

  const cachedProgressBefore = await fetch(`${baseUrl}/api/service/progress/reader-reset`, {headers}).then((response) => response.json());
  assert.equal(cachedProgressBefore.length, 1);
  const cachedReadStateBefore = await fetch(`${baseUrl}/api/service/read-state/reader-reset?mediaId=dan-da-dan`, {headers}).then((response) => response.json());
  assert.equal(cachedReadStateBefore.titleStates.length, 1);
  assert.equal(cachedReadStateBefore.chapterReads.length, 2);

  const unreadResponse = await fetch(`${baseUrl}/api/service/read-state/title/unread`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-reset",
      mediaId: "dan-da-dan"
    })
  });
  const unread = await unreadResponse.json();
  assert.equal(unreadResponse.status, 200);
  assert.equal(unread.titleState, null);
  assert.equal(unread.titleStates.length, 0);
  assert.equal(unread.chapterReads.length, 0);

  const progressAfterUnread = await fetch(`${baseUrl}/api/service/progress/reader-reset`, {headers}).then((response) => response.json());
  assert.equal(progressAfterUnread.length, 0);
  const readStateAfterUnread = await fetch(`${baseUrl}/api/service/read-state/reader-reset?mediaId=dan-da-dan`, {headers}).then((response) => response.json());
  assert.equal(readStateAfterUnread.titleStates.length, 0);
  assert.equal(readStateAfterUnread.chapterReads.length, 0);

  await fetch(`${baseUrl}/api/service/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dan-da-dan",
      discordUserId: "reader-reset",
      chapterLabel: "Chapter 167",
      positionRatio: 0.8
    })
  });
  assert.equal((await fetch(`${baseUrl}/api/service/progress/reader-reset`, {headers}).then((response) => response.json())).length, 1);
  const deletedProgress = await fetch(`${baseUrl}/api/service/progress/delete`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-reset",
      mediaId: "dan-da-dan"
    })
  }).then((response) => response.json());
  assert.equal(deletedProgress.removed, true);
  assert.equal((await fetch(`${baseUrl}/api/service/progress/reader-reset`, {headers}).then((response) => response.json())).length, 0);

  server.close();
});

test("vault persists read state and clears only content-side records during a content reset", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  await fetch(`${baseUrl}/api/service/users/upsert-discord`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      username: "Reader One"
    })
  });

  await fetch(`${baseUrl}/api/service/settings/oracle.settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: {
        enabled: false,
        provider: "openai"
      }
    })
  });

  await fetch(`${baseUrl}/api/service/secrets/oracle.openai.apiKey`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: "top-secret"
    })
  });

  await fetch(`${baseUrl}/api/service/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      domain: "system",
      eventType: "manual-checkpoint",
      actorType: "owner",
      actorId: "owner-1",
      actorLabel: "Owner One",
      targetType: "system",
      targetId: "checkpoint-1",
      message: "Checkpoint before content reset."
    })
  });

  await fetch(`${baseUrl}/api/service/requests`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      source: "moon",
      title: "Dandadan",
      requestType: "webtoon",
      requestedBy: "reader-1",
      details: {
        query: "dandadan",
        selectedMetadata: {
          provider: "mangadex",
          providerSeriesId: "md-1",
          title: "Dandadan"
        }
      }
    })
  });

  await fetch(`${baseUrl}/api/service/progress`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      mediaId: "dan-da-dan",
      discordUserId: "reader-1",
      chapterLabel: "Chapter 166",
      positionRatio: 0.5,
      bookmark: {
        chapterId: "dandadan-c166",
        pageIndex: 2
      }
    })
  });

  await fetch(`${baseUrl}/api/service/settings/moon.following.reader-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: [{
        titleId: "dan-da-dan",
        title: "Dandadan",
        libraryTypeSlug: "webtoon"
      }]
    })
  });

  await fetch(`${baseUrl}/api/service/settings/moon.reader.bookmarks.reader-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      value: [{
        id: "bookmark-1",
        titleId: "dan-da-dan",
        chapterId: "dandadan-c166"
      }]
    })
  });

  await fetch(`${baseUrl}/api/service/raven/titles/dan-da-dan`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      id: "dan-da-dan",
      title: "Dandadan",
      mediaType: "webtoon",
      libraryTypeLabel: "Webtoon",
      libraryTypeSlug: "webtoon",
      status: "active",
      latestChapter: "167",
      chapterCount: 2,
      chaptersDownloaded: 2,
      tags: ["Action", "Supernatural"],
      chapters: [{
        id: "dandadan-c166",
        label: "Chapter 166",
        chapterNumber: "166",
        available: true
      }, {
        id: "dandadan-c167",
        label: "Chapter 167",
        chapterNumber: "167",
        available: true
      }]
    })
  });

  const chapterRead = await fetch(`${baseUrl}/api/service/read-state/chapter/read`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      mediaId: "dan-da-dan",
      chapterId: "dandadan-c166",
      startedAt: "2026-04-23T00:00:00.000Z"
    })
  }).then((response) => response.json());
  assert.equal(chapterRead.chapterRead.chapterId, "dandadan-c166");

  const titleRead = await fetch(`${baseUrl}/api/service/read-state/title/read`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      discordUserId: "reader-1",
      mediaId: "dan-da-dan",
      chapterIds: ["dandadan-c166", "dandadan-c167"],
      startedAt: "2026-04-23T00:00:00.000Z",
      completedAt: "2026-04-23T01:00:00.000Z"
    })
  }).then((response) => response.json());
  assert.equal(titleRead.titleState.mediaId, "dan-da-dan");
  assert.equal(titleRead.chapterReads.length, 2);

  const readStateBeforeReset = await fetch(`${baseUrl}/api/service/read-state/reader-1?mediaId=dan-da-dan`, {
    headers
  }).then((response) => response.json());
  assert.equal(readStateBeforeReset.titleStates.length, 1);
  assert.equal(readStateBeforeReset.chapterReads.length, 2);

  const preview = await fetch(`${baseUrl}/api/service/content-reset/preview`, {
    headers
  }).then((response) => response.json());
  assert.equal(preview.counts.requests, 1);
  assert.equal(preview.counts.progress, 1);
  assert.equal(preview.counts.titleReadStates, 1);
  assert.equal(preview.counts.chapterReadStates, 2);
  assert.equal(preview.counts.followingSettings, 1);
  assert.equal(preview.counts.bookmarkSettings, 1);
  assert.equal(preview.counts.ravenTitles, 1);

  const executed = await fetch(`${baseUrl}/api/service/content-reset/execute`, {
    method: "POST",
    headers,
    body: JSON.stringify({})
  }).then((response) => response.json());
  assert.equal(executed.counts.requests, 1);
  assert.equal(executed.counts.chapterReadStates, 2);

  const readStateAfterReset = await fetch(`${baseUrl}/api/service/read-state/reader-1?mediaId=dan-da-dan`, {
    headers
  }).then((response) => response.json());
  assert.equal(readStateAfterReset.titleStates.length, 0);
  assert.equal(readStateAfterReset.chapterReads.length, 0);

  const progressAfterReset = await fetch(`${baseUrl}/api/service/progress/reader-1`, {
    headers
  }).then((response) => response.json());
  assert.equal(progressAfterReset.length, 0);

  const followingAfterReset = await fetch(`${baseUrl}/api/service/settings/moon.following.reader-1`, {
    headers
  }).then((response) => response.json());
  assert.equal(followingAfterReset.value, null);

  const bookmarksAfterReset = await fetch(`${baseUrl}/api/service/settings/moon.reader.bookmarks.reader-1`, {
    headers
  }).then((response) => response.json());
  assert.equal(bookmarksAfterReset.value, null);

  const oracleSettings = await fetch(`${baseUrl}/api/service/settings/oracle.settings`, {
    headers
  }).then((response) => response.json());
  assert.equal(oracleSettings.value.provider, "openai");

  const accessOverview = await fetch(`${baseUrl}/api/service/access`, {
    headers
  }).then((response) => response.json());
  assert.equal(accessOverview.users.some((user) => user.discordUserId === "reader-1"), true);

  const events = await fetch(`${baseUrl}/api/service/events?domain=system`, {
    headers
  }).then((response) => response.json());
  assert.equal(events.some((event) => event.eventType === "manual-checkpoint"), true);

  server.close();
});

test("vault normalizes Raven title metadataMatchedAt timestamps for MySQL persistence", async () => {
  const {app} = await createVaultApp();
  const server = app.listen(0);
  const {port} = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = {
    "Authorization": "Bearer sage-dev-token",
    "Content-Type": "application/json"
  };

  const persisted = await fetch(`${baseUrl}/api/service/raven/titles/tb-1`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      id: "tb-1",
      title: "Test Bulk Title",
      mediaType: "manhwa",
      libraryTypeLabel: "Manhwa",
      libraryTypeSlug: "manhwa",
      status: "active",
      latestChapter: "Chapter 1",
      chapterCount: 1,
      chaptersDownloaded: 1,
      tags: ["Action"],
      aliases: ["Test Bulk Title"],
      relations: [],
      metadataProvider: "animeplanet",
      metadataMatchedAt: "2026-04-24T14:16:20.942256270Z",
      sourceUrl: "https://weebcentral.com/series/test-bulk-title",
      coverUrl: "https://example.com/test-bulk-title.jpg"
    })
  });

  assert.equal(persisted.status, 200);
  const payload = await persisted.json();
  assert.equal(payload.id, "tb-1");
  assert.equal(payload.metadataMatchedAt, "2026-04-24T14:16:20.942Z");

  server.close();
});
