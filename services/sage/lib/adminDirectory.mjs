/** Link only stable Discord identities. A failed or incomplete sync never implies departure. */
import {access, communityState} from "./community.mjs";

/** Match accounts by stable ID and distinguish missing data from confirmed departures. */
export function directory(accounts, state, now = Date.now()) {
  const linked = new Map(accounts.map((user) => [user.discordUserId, user]));
  const fresh = !!state.enabled && !!state.syncedAt && now - state.syncedAt <= 900000;
  return [...new Set([...linked.keys(), ...Object.keys(state.members || {})])].map((id) => {
    const local = linked.get(id),
      member = state.members?.[id];
    const status = !fresh
      ? "Sync stale"
      : !local
        ? "Discord only"
        : member
          ? "Linked"
          : state.accepted?.[id] || state.policy?.existing?.includes(id)
            ? "Departed"
            : "Website only";
    const role = member?.admin
      ? "Admin"
      : member?.mod
        ? "Moderator"
        : member?.staff
          ? "Helper"
          : member?.reader
            ? "Reader"
            : "Member";
    const outcome = !local ? "No account" : state.enabled ? access(state, id, now) : "Local permissions";
    const explanation = !local ? "No linked website account."
      : !state.enabled ? "No current Discord access policy available."
      : outcome === "banned" ? "Access locked until an appeal succeeds."
      : id === state.policy.owner || member?.staff ? "Staff access is preserved."
      : !fresh ? "Reader access requires a fresh Discord sync."
      : !member ? "No current server membership."
      : !member.reader ? "Claim Reader in the roles channel."
      : state.accepted[id]?.version === state.policy.rules ? "Reader role and rules verified."
      : outcome === "allowed" ? "Existing Reader grace period ends " + new Date(state.policy.deadline).toLocaleDateString("en-US",{timeZone:"UTC"})
      : "Accept the current server rules.";
    return {
      ...(local || {
        discordUserId: id,
        username: member?.username || id,
        role: "member",
        groups: [],
        permissions: [],
        adminGrants: {},
      }),
      membership: {
        status,
        role: member ? role : "Unknown",
        hasAccount: !!local,
        syncedAt: state.syncedAt,
        reader: !!member?.reader,
        rules: state.enabled && state.accepted?.[id]?.version === state.policy?.rules,
        access: outcome === "reader" ? "Restricted" : outcome,
        explanation,
      },
    };
  });
}

/** Restrict session and personal key administration to authorized account managers. */
export function registerDirectory(app, {root, vaultClient: v, audit}) {
  const guard = (handler) =>
    root(async (req, res) => {
      const id = req.params.discordUserId,
        account = await v.getUserByDiscordId(id);
      if (!account) return res.status(404).json({error: "No local account."});
      if (
        req.authMethod === "api-key" ||
        account.isOwner ||
        account.role === "owner" ||
        id === req.user.discordUserId ||
        (!req.user.isOwner && req.user.role !== "owner" && Object.keys(account.adminGrants || {}).length)
      )
        return res.status(403).json({error: "Protected account. Use your personal settings or contact the owner."});
      await handler(req, res, id);
    });
  const path = "/api/moon-v3/admin/users/:discordUserId/security";
  app.get(
    path,
    guard(async (req, res, id) => {
      const keys = await v.listApiKeys({kind: "user", ownerDiscordUserId: id});
      res.json({
        keys: keys
          .filter((k) => k.kind === "user" && k.ownerDiscordUserId === id && !k.revokedAt)
          .map(({id, name, enabled, lastUsedAt}) => ({id, name, enabled, lastUsedAt})),
      });
    }),
  );
  app.post(
    path,
    guard(async (req, res, id) => {
      const {action, keyId} = req.body || {};
      if (action === "revoke") {
        const k = await v.getApiKey(keyId);
        if (k?.kind !== "user" || k.ownerDiscordUserId !== id)
          return res.status(404).json({error: "Personal key not found."});
        if (!k.revokedAt) await v.revokeApiKey(k.id);
      } else if (action === "sign-out") await v.clearSessionsForUser(id);
      else return res.status(400).json({error: "Unknown account action."});
      await audit({
        domain: "users",
        eventType: "user-" + action,
        user: req.user,
        targetType: "user",
        targetId: id,
        message: action === "revoke" ? "Revoked personal key." : "Signed out all website sessions.",
        metadata: action === "revoke" ? {keyId} : {},
      });
      res.json({ok: true});
    }),
  );
}
/** Keep account management available during a membership outage. */
export async function withMembership(v, users) {
  return directory(users, await communityState(v).catch(() => ({})));
}
