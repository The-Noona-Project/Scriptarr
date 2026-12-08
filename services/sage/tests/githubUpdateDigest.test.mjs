/**
 * @file Tests for Sage's GitHub update digest service.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  GITHUB_UPDATE_DIGEST_SETTING_KEY,
  buildSkippedGithubUpdateDigestState,
  createGithubUpdateDigestService,
  githubAnnouncementStatus,
  isUsableGithubUpdateSummary,
  validateGithubUpdateSummary
} from "../lib/githubUpdateDigest.mjs";

test("announcement rewrites internal names with corrective feedback and translated hints", async () => {
  const vault = await createVault({[GITHUB_UPDATE_DIGEST_SETTING_KEY]: {lastPostedSha: "base-sha"}});
  let calls = 0;
  const service = createGithubUpdateDigestService({config: {}, vaultClient: vault,
    fetchImpl: createGithubFetch({commits: [commit("abc123def4567890", "Repair Sage and Moon library refresh")]}),
    serviceJson: async (_url, _path, {body}) => {
      calls++;
      assert.doesNotMatch(body.message, /\b(?:Sage|Moon|Portal)\b/);
      if (calls === 2) assert.match(body.message, /previous draft was rejected \(internal-codenames\)/);
      return {ok: true, payload: {reply: calls === 1
        ? "Library browsing is steadier.\n**What changed**\n- Sage now handles refreshes."
        : "Library browsing is steadier.\n**What changed**\n- Library refreshes preserve your place."}};
    }});
  assert.equal((await service.checkForNewCommits()).status, "ready");
  assert.equal(calls, 2);
  assert.equal(vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY).lastPostedSha, "base-sha");
});

test("pending announcement retries honor cooldown, survive restart, and coalesce with manual checks", async () => {
  const pending = {id: "update:abc123def456", status: "pending-summary", latestSha: "abc123def456",
    latestFullSha: "abc123def4567890", baseFullSha: "base-sha", branch: "main", retryCount: 6,
    nextRetryAt: new Date(Date.now() + 60000).toISOString(), error: "Oracle update summary rejected: internal-codenames.",
    commits: [{sha: "abc123def456", fullSha: "abc123def4567890", title: "Repair library refresh"}]};
  const vault = await createVault({[GITHUB_UPDATE_DIGEST_SETTING_KEY]: {lastPostedSha: "base-sha", pending}});
  let calls = 0, release;
  const gate = new Promise(resolve => {release = resolve;});
  const options = {config: {}, vaultClient: vault, fetchImpl: async () => {throw Error("Retry must not read GitHub");},
    serviceJson: async () => {calls++; await gate; return {ok: true, payload: {reply:
      "Library browsing is steadier.\n**What changed**\n- Library refreshes preserve your place."}};}};
  assert.equal((await createGithubUpdateDigestService(options).retryPendingSummary()).retrySkipped, true);
  assert.equal(calls, 0);
  await vault.setSetting(GITHUB_UPDATE_DIGEST_SETTING_KEY, {lastPostedSha: "base-sha", pending: {...pending, nextRetryAt: "2000-01-01T00:00:00Z"}});
  const service = createGithubUpdateDigestService(options);
  const retry = service.retryPendingSummary(), manual = service.checkForNewCommits();
  release();
  assert.equal((await retry).status, "ready");
  assert.equal((await manual).status, "ready");
  assert.equal(calls, 1);
  const state = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);
  assert.equal(state.pending.id, pending.id);
  assert.equal(state.pending.retryCount, 6);
  assert.equal(state.lastPostedSha, "base-sha");
  assert.equal((await service.retryPendingSummary()).retrySkipped, true);
  assert.equal(calls, 1);
  assert.equal(githubAnnouncementStatus(state).retryDue, false);
  vault.setSetting = async () => {throw Error("Ready checks must not rewrite delivery state");};
  assert.equal((await service.checkForNewCommits()).status, "ready");
  assert.equal(calls, 1);
});

test("degraded summary attempts remain pending with a durable bounded retry time", async () => {
  const vault = await createVault({[GITHUB_UPDATE_DIGEST_SETTING_KEY]: {lastPostedSha: "base-sha"}});
  let calls = 0;
  const service = createGithubUpdateDigestService({config: {}, vaultClient: vault,
    fetchImpl: createGithubFetch({commits: [commit("abc123def4567890", "Repair library refresh")]}),
    serviceJson: async () => {calls++; return {ok: true, payload: {degraded: true, reply: "Unavailable"}};}});
  await service.checkForNewCommits();
  const state = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);
  assert.equal(calls, 1);
  assert.equal(state.pending.summary, "");
  assert.equal(state.pending.retryCount, 1);
  assert.ok(Date.parse(state.pending.nextRetryAt) >= Date.now() + 4 * 60000);
  assert.deepEqual(githubAnnouncementStatus(state), {status: "pending-summary", reason: "degraded-provider",
    retryCount: 1, nextRetryAt: state.pending.nextRetryAt, retryDue: false});
  await service.retryPendingSummary();
  assert.equal(calls, 1);
});

const createVault = async (initial = {}) => {
  const settings = new Map(Object.entries(initial));
  return {
    async getSetting(key) {
      return settings.has(key) ? {key, value: settings.get(key)} : null;
    },
    async setSetting(key, value) {
      settings.set(key, value);
      return {key, value};
    },
    read(key) {
      return settings.get(key);
    }
  };
};

const createGithubFetch = ({commits = []} = {}) => async (url) => {
  const parsed = new URL(url);
  if (parsed.pathname === "/repos/The-Noona-Project/Scriptarr") {
    return new Response(JSON.stringify({default_branch: "main"}), {
      status: 200,
      headers: {"Content-Type": "application/json"}
    });
  }
  if (parsed.pathname.includes("/compare/") && parsed.pathname.endsWith("...main")) {
    const range = parsed.pathname.split("/compare/")[1] || "base-sha...main";
    return new Response(JSON.stringify({
      ahead_by: commits.length,
      html_url: `https://github.com/The-Noona-Project/Scriptarr/compare/${range}`,
      commits
    }), {
      status: 200,
      headers: {"Content-Type": "application/json"}
    });
  }
  if (parsed.pathname.endsWith("/commits")) {
    return new Response(JSON.stringify(commits.slice(-1)), {
      status: 200,
      headers: {"Content-Type": "application/json"}
    });
  }
  return new Response(JSON.stringify({message: `Unhandled ${parsed.pathname}`}), {
    status: 404,
    headers: {"Content-Type": "application/json"}
  });
};

const commit = (sha, title) => ({
  sha,
  html_url: `https://github.com/The-Noona-Project/Scriptarr/commit/${sha}`,
  author: {login: "Noona"},
  commit: {
    message: `${title}\n\nLonger body should not be stored in the digest title.`,
    author: {
      name: "Noona",
      date: "2026-05-16T00:00:00.000Z"
    }
  }
});

test("GitHub update digest creates an Oracle-backed pending Discord update", async () => {
  const vault = await createVault({
    [GITHUB_UPDATE_DIGEST_SETTING_KEY]: {
      key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
      lastPostedSha: "base-sha"
    }
  });
  const service = createGithubUpdateDigestService({
    config: {oracleBaseUrl: "http://oracle.test"},
    vaultClient: vault,
    fetchImpl: createGithubFetch({
      commits: [
        commit("abc123def4567890", "Add Noona update summaries"),
        commit("def456abc1237890", "Explain updates from Discord")
      ]
    }),
    serviceJson: async (_baseUrl, path, options) => {
      assert.equal(path, "/api/chat");
      assert.match(options.body.message, /Add Noona update summaries/);
      assert.match(options.body.message, /\*\*What changed\*\*/);
      assert.match(options.body.message, /do not include raw SHAs/i);
      assert.doesNotMatch(options.body.message, /1\. abc123def456/);
      return {
        ok: true,
        status: 200,
        payload: {
          reply: [
            "Noona tightened the update lane so Discord posts are clearer for readers and admins.",
            "**What changed**",
            "- Update summaries now stay polished instead of echoing commit rows.",
            "- Discord AI replies get a steadier delivery path.",
            "**Try it**",
            "- Mention Noona if you want the plain-language walkthrough."
          ].join("\n")
        }
      };
    },
    logger: {}
  });

  const result = await service.checkForNewCommits();
  const state = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);

  assert.equal(result.status, "ready");
  assert.equal(result.commitCount, 2);
  assert.equal(state.pending.status, "ready");
  assert.equal(state.pending.id, "update:def456abc123");
  assert.match(state.pending.summary, /\*\*What changed\*\*/);
  assert.equal(state.pending.commits[0].title, "Add Noona update summaries");
});

test("GitHub update digest queues retry state when Oracle cannot summarize", async () => {
  const vault = await createVault({
    [GITHUB_UPDATE_DIGEST_SETTING_KEY]: {
      key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
      lastPostedSha: "base-sha"
    }
  });
  const service = createGithubUpdateDigestService({
    config: {oracleBaseUrl: "http://oracle.test"},
    vaultClient: vault,
    fetchImpl: createGithubFetch({
      commits: [commit("abc123def4567890", "Add retry-safe update digest")]
    }),
    serviceJson: async () => ({
      ok: false,
      status: 503,
      payload: {error: "Oracle unavailable"}
    }),
    logger: {}
  });

  const result = await service.checkForNewCommits();
  const state = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);

  assert.equal(result.status, "pending-summary");
  assert.equal(state.pending.status, "pending-summary");
  assert.equal(state.pending.baseFullSha, "base-sha");
  assert.match(state.pending.error, /Oracle unavailable/);
  assert.equal(state.pending.summary, "");
});

test("GitHub update digest waits when Oracle returns degraded fallback copy", async () => {
  const vault = await createVault({
    [GITHUB_UPDATE_DIGEST_SETTING_KEY]: {
      key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
      lastPostedSha: "base-sha"
    }
  });
  const service = createGithubUpdateDigestService({
    config: {oracleBaseUrl: "http://oracle.test"},
    vaultClient: vault,
    fetchImpl: createGithubFetch({
      commits: [commit("abc123def4567890", "Wait for real Noona update summary")]
    }),
    serviceJson: async () => ({
      ok: true,
      status: 200,
      payload: {
        ok: true,
        degraded: true,
        reply: "Noona is in read-only fallback mode because LocalAI is unavailable right now."
      }
    }),
    logger: {}
  });

  const result = await service.checkForNewCommits();
  const state = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);

  assert.equal(result.status, "pending-summary");
  assert.equal(state.pending.status, "pending-summary");
  assert.equal(state.pending.summary, "");
  assert.match(state.pending.error, /degraded-provider/);
});

test("GitHub update digest waits when Oracle is disabled or returns no summary", async () => {
  for (const payload of [
    {ok: true, disabled: true, reply: "Noona is currently off."},
    {ok: true, reply: ""}
  ]) {
    const vault = await createVault({
      [GITHUB_UPDATE_DIGEST_SETTING_KEY]: {
        key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
        lastPostedSha: "base-sha"
      }
    });
    const service = createGithubUpdateDigestService({
      config: {oracleBaseUrl: "http://oracle.test"},
      vaultClient: vault,
      fetchImpl: createGithubFetch({
        commits: [commit("abc123def4567890", "Wait for usable Noona summary")]
      }),
      serviceJson: async () => ({
        ok: true,
        status: 200,
        payload
      }),
      logger: {}
    });

    const result = await service.checkForNewCommits();
    const state = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);

    assert.equal(result.status, "pending-summary");
    assert.equal(state.pending.status, "pending-summary");
    assert.equal(state.pending.summary, "");
  }
});

test("GitHub update digest retries pending AI summaries without advancing the post baseline", async () => {
  const vault = await createVault({
    [GITHUB_UPDATE_DIGEST_SETTING_KEY]: {
      key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
      lastSeenSha: "base-sha"
    }
  });
  let oracleCalls = 0;
  const service = createGithubUpdateDigestService({
    config: {oracleBaseUrl: "http://oracle.test"},
    vaultClient: vault,
    fetchImpl: createGithubFetch({
      commits: [commit("abc123def4567890", "Retry Noona update summary")]
    }),
    serviceJson: async () => {
      oracleCalls += 1;
      return oracleCalls === 1
        ? {ok: false, status: 503, payload: {error: "Oracle unavailable"}}
        : {
          ok: true,
          status: 200,
          payload: {
            reply: [
              "Noona retried the update summary and kept it tidy for Discord.",
              "**What changed**",
              "- The pending update can post once the AI summary is ready.",
              "**Try it**",
              "- Check the update channel for the polished version."
            ].join("\n")
          }
        };
    },
    logger: {}
  });

  const first = await service.checkForNewCommits();
  const pendingState = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);
  const second = await service.checkForNewCommits();
  const readyState = vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY);

  assert.equal(first.status, "pending-summary");
  assert.equal(pendingState.lastSeenSha, "base-sha");
  assert.equal(pendingState.pending.status, "pending-summary");
  assert.equal(second.status, "ready");
  assert.equal(oracleCalls, 2);
  assert.equal(readyState.pending.status, "ready");
  assert.match(readyState.pending.summary, /\*\*Try it\*\*/);
});

test("GitHub update digest rejects raw metadata copy as Noona summary", () => {
  assert.equal(
    isUsableGithubUpdateSummary("3. 5d5b5f8d5a9e Add LocalAI chat completion example to README (Captainpax, 2026-05-18T02:11:33Z)"),
    false
  );
  assert.equal(
    isUsableGithubUpdateSummary("To use the new Oracle Cloud GPU support:\n1. Install the Oracle Cloud SDK if needed\n2. Set your Oracle Cloud credentials in Scriptarr settings\n```\nLONG LIVE NOONA"),
    false
  );
  assert.equal(
    isUsableGithubUpdateSummary("Noona here!\n- Reader pages preload more smoothly\n[399/900 chars]"),
    false
  );
  assert.equal(
    isUsableGithubUpdateSummary("Noona tuned the reader buffer. Let me know if you have any questions."),
    false
  );
  assert.equal(
    isUsableGithubUpdateSummary("Updates:\n- Add waiting update guard\n- Fix LocalAI startup"),
    false
  );
  assert.equal(
    isUsableGithubUpdateSummary("**Exciting Scriptarr Update! 🎉**\n**What changed**\n- Reader pages load better\n**Try it**\n- Open the library."),
    false
  );
  assert.equal(
    isUsableGithubUpdateSummary("Noona tuned the reader so pages are ready before you turn them.\n**What changed:**\n- Reader pages preload more smoothly.\n**Try it:**\n- Open a chapter and turn a page."),
    true
  );
});

test("GitHub update digest validation returns reason codes", () => {
  assert.deepEqual(
    validateGithubUpdateSummary("Noona is in read-only fallback mode because LocalAI is unavailable.", {degraded: true}),
    {ok: false, reason: "degraded-provider"}
  );
  assert.deepEqual(
    validateGithubUpdateSummary("Noona tuned the reader.\n**What changed:**\n- Reader pages load sooner.\n**Try it:**\n- Open a chapter in the reader."),
    {ok: true, reason: ""}
  );
  assert.equal(
    validateGithubUpdateSummary("Noona tuned Oracle.\n**What changed:**\n- Oracle status is clearer.\n**Try it:**\n- Open the admin AI page.").reason,
    "internal-codenames"
  );
  assert.equal(
    validateGithubUpdateSummary("**Exciting Scriptarr Update!**\n**What changed:**\n- Reader pages load sooner.\n**Try it:**\n- Open a chapter.").reason,
    "headline-or-emoji"
  );
});

test("GitHub update digest can skip a pending range for future-only posts", () => {
  const pending = {
    id: "update:abc123def456",
    status: "pending-summary",
    latestSha: "abc123def456",
    latestFullSha: "abc123def4567890",
    error: "Oracle update summary rejected: degraded-provider."
  };
  const {state, skipped} = buildSkippedGithubUpdateDigestState({
    key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
    lastPostedSha: "base-sha",
    pending
  }, {
    reason: "future-only",
    skippedAt: "2026-05-23T02:00:00.000Z"
  });

  assert.equal(skipped.id, "update:abc123def456");
  assert.equal(skipped.status, "skipped");
  assert.equal(state.pending, null);
  assert.equal(state.lastBaselineSha, "abc123def4567890");
  assert.equal(state.latestSkipped.skipReason, "future-only");
});

test("GitHub update digest uses the skipped baseline before last posted sha", async () => {
  const vault = await createVault({
    [GITHUB_UPDATE_DIGEST_SETTING_KEY]: {
      key: GITHUB_UPDATE_DIGEST_SETTING_KEY,
      lastPostedSha: "base-sha",
      lastBaselineSha: "skipped-sha"
    }
  });
  const service = createGithubUpdateDigestService({
    config: {oracleBaseUrl: "http://oracle.test"},
    vaultClient: vault,
    fetchImpl: createGithubFetch({
      commits: [commit("def456abc1237890", "Use future digest baseline")]
    }),
    serviceJson: async (_baseUrl, path, options) => {
      assert.equal(path, "/api/chat");
      assert.doesNotMatch(options.body.message, /Base SHA:/);
      return {
        ok: true,
        status: 200,
        payload: {
          reply: [
            "Noona kept the update lane focused on the next fresh change.",
            "**What changed:**",
            "- Future update posts now start after the skipped range.",
            "**Try it:**",
            "- Watch the update channel for the next real summary."
          ].join("\n")
        }
      };
    },
    logger: {}
  });

  const result = await service.checkForNewCommits();

  assert.equal(result.status, "ready");
  assert.equal(vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY).pending.baseFullSha, "skipped-sha");
});

test("update summaries recover formatting without inventing reader maintenance tasks",async()=>{
 const vault=await createVault({[GITHUB_UPDATE_DIGEST_SETTING_KEY]:{lastPostedSha:"base-sha"}});let calls=0;
 const service=createGithubUpdateDigestService({config:{},vaultClient:vault,fetchImpl:createGithubFetch({commits:[commit("abc123def4567890","Welcome new readers")] }),serviceJson:async(_b,_p,o)=>{calls++;assert.match(o.body.message,/not tasks for readers/);return {ok:true,payload:{reply:calls===1?"Reader access is easier.":"Joining is easier.\nWhat changed:\n- New members receive Reader access after screening."}};}});
 assert.equal((await service.checkForNewCommits()).status,"ready");assert.equal(calls,2);assert.match(vault.read(GITHUB_UPDATE_DIGEST_SETTING_KEY).pending.summary,/\*\*What changed\*\*/);
 assert.equal(validateGithubUpdateSummary("Joining is easier.\n**What changed**\n- Reader access follows screening.").ok,true);
});

test("announcement digests reject long bullet dumps and ignore merge-only ranges",async()=>{
 assert.equal(validateGithubUpdateSummary("**What changed**\n- A\n- B\n- C\n- D").reason,"too-many-bullets");
 const vault=await createVault({[GITHUB_UPDATE_DIGEST_SETTING_KEY]:{lastPostedSha:"base-sha"}});const service=createGithubUpdateDigestService({config:{},vaultClient:vault,fetchImpl:createGithubFetch({commits:[commit("abc123def4567890","Merge pull request #49 from feature")] }),serviceJson:async()=>{throw Error("A merge alone is not another announcement");}});assert.equal((await service.checkForNewCommits()).status,"current");
});
