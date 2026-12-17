/** @file Staff access, account boundaries and read-only snapshots. */
import test from "node:test";
import assert from "node:assert/strict";
import {directory, registerDirectory} from "../lib/adminDirectory.mjs";
import {personalCapabilities} from "../lib/auth.mjs";
import {createDiscordOperations} from "../lib/discordOperations.mjs";

test("directory keeps stable IDs and never infers a departure from an outage", () => {
  const accounts = ["1", "2", "3"].map((discordUserId) => ({discordUserId, username: "Same"}));
  const state = {
    enabled: true,
    syncedAt: 5000,
    policy: {existing: ["2"], rules: 2, deadline: 20},
    members: {1: {reader: true}, 4: {staff: true}},
    accepted: {1: {version: 2}},
    bans: {},
  };
  const rows = directory(accounts, state, 5100);
  assert.deepEqual(
    rows.map((x) => x.membership.status),
    ["Linked", "Departed", "Website only", "Discord only"],
  );
  assert.equal(rows[0].membership.access, "allowed");
  assert.equal(rows[3].membership.hasAccount, false);
  assert.ok(directory(accounts, state, 1000000).every((x) => x.membership.status === "Sync stale"));
  assert.deepEqual(
    personalCapabilities(["read_library", "create_requests", "manage_personal_api_keys", "manage_users"]).sort(),
    ["create_requests", "read_library"],
  );
});

test("security controls reject owner, self, key-auth and cross-account credential actions", async () => {
  let handler;
  const events = [];
  const vaultClient = {
    getUserByDiscordId: async (id) => ({isOwner: id === "owner"}),
    getApiKey: async (id) => ({id, kind: "user", ownerDiscordUserId: "a"}),
    revokeApiKey: async (id) => events.push(id),
    clearSessionsForUser: async (id) => events.push(id),
  };
  registerDirectory(
    {
      get() {},
      post(_, h) {
        handler = h;
      },
    },
    {root: (h) => h, vaultClient, audit: async (e) => events.push(e.eventType)},
  );
  async function submit(discordUserId, authMethod = "session", action = "revoke") {
    const res = {
      code: 200,
      status(n) {
        this.code = n;
        return this;
      },
      json() {},
    };
    await handler(
      {params: {discordUserId}, authMethod, user: {discordUserId: "staff"}, body: {action, keyId: "key"}},
      res,
    );
    return res.code;
  }
  assert.equal(await submit("owner"), 403);
  assert.equal(await submit("staff"), 403);
  assert.equal(await submit("a", "api-key"), 403);
  assert.equal(await submit("b"), 404);
  assert.deepEqual(events, []);
  assert.equal(await submit("a"), 200);
  assert.equal(await submit("b", "session", "sign-out"), 200);
  assert.deepEqual(events, ["key", "user-revoke", "b", "user-sign-out"]);
});

test("shared snapshots coalesce queue reads, expose only selected counters and flag stale sources", async () => {
  let calls = 0,
    clock = 0;
  const ops = createDiscordOperations({
    config: {},
    clock: () => clock,
    serviceJson: async () => ({ok: ++calls === 1, payload: []}),
    vaultClient: {
      ravenIngest: async () => ({
        status: 200,
        payload: {workers: [], telemetry: {core: {metrics: {readerP95Ms: 51, unknownField: "hidden"}}}},
      }),
      listJobs: async () => [],
      getSetting: async () => ({value: {}}),
    },
  });
  const [a, b] = await Promise.all([ops.getSnapshot(), ops.getSnapshot()]);
  assert.equal(calls, 1);
  assert.equal(a, b);
  assert.equal(a.health.readerP95Ms, 51);
  assert.equal(a.health.unknownField, undefined);
  clock = 6000;
  assert.equal((await ops.getSnapshot()).sources.tasks.state, "stale");
});
