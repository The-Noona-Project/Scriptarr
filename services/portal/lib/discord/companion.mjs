/** @file Reader conversations and staff-only publication. No model ever receives Discord credentials. */
import {canReadDiscordOperations} from "@scriptarr/access";
import {isVerifiedStaffChannel} from "./operationalChat.mjs";
import {operationsDashboard} from "./operationsDashboard.mjs";
import {createHash} from "node:crypto";

const quiet = {parse: [], repliedUser: false};
const row = (...components) => ({type: 1, components});
const button = (id, label, style = 2) => ({
  type: 2,
  custom_id: "companion:" + id,
  label: label.slice(0, 78),
  style,
});
const actor = (m) => ({discordUserId: m.id, roleIds: [...m.roles.cache.keys()]});
const safe = (t) =>
  String(t ?? "")
    .replace(/[@<>|*\x00-\x1f]/g, " ")
    .slice(0, 110);
const privateRoom = async (g, id, d) => {
  const channel = id && (await g.channels.fetch(id, {force: true}));
  return channel && (await isVerifiedStaffChannel(channel, g, d)) ? channel : null;
};
const nonce = (id) => createHash("sha256").update(id).digest("hex").slice(0, 24);

/** Single bot loop with restart-safe message identities and expiring decisions. */
export function createCompanion({getClient, getSettings, sage}) {
  let timer,
    state,
    busy = false,
    changedAt = 0,
    issue = "",
    since = 0,
    signature = "",
    activity = "",
    lastAlert = null;
  const call = async (body) => {
    const response = await sage.companion(body);
    if (!response.ok) throw new Error("Companion unavailable");
    return response.payload;
  };
  const buttons = async (message, c) => {
    if (!message?.edit) return;
    const label = {
      request: "Choose edition",
      read: "Add to Noona’s shelf",
      follow: "Confirm follow",
      save: "Save for later",
    }[c.tool];
    if (label)
      await message.edit({components: [row(button("confirm:" + c.id, label, 1))], allowedMentions: quiet});
  };
  const active = (m) =>
    Boolean(
      state?.settings.chatId &&
      state.settings.mode === "readers" &&
      state.settings.chatId === m.channelId &&
      Date.now() - changedAt < 125000,
    );
  const policy = (m) => {
    const cfg = state?.settings;
    if (!cfg || cfg.mode === "off" || Date.now() - changedAt > 125000) return false;
    return cfg.mode === "readers" || m.channelId === cfg.staffId;
  };
  const dm = async (m) => {
    if (
      m.guildId ||
      m.inGuild?.() ||
      m.author?.bot ||
      !m.content?.trim() ||
      !state?.settings ||
      state.settings.mode === "off"
    )
      return false;
    const d = getSettings(),
      guild = await getClient().guilds.fetch(d.guildId);
    const member = await guild.members.fetch({user: m.author.id, force: true}).catch(() => null);
    if (!member || Date.now() - changedAt > 125000) return false;
    const user = actor(member);
    if (state.settings.mode === "staff" && !canReadDiscordOperations({...user, guildId: guild.id}, d))
      return false;
    await m.channel.sendTyping();
    const response = await sage.noonaChat({
      message: m.content.slice(0, 1600),
      guildId: guild.id,
      channelId: m.channelId,
      messageId: m.id,
      user,
      direct: true,
      memoryEnabled: d.noonaChat.memoryEnabled,
      proposalMode: "off",
    });
    const p = response.payload;
    const text = p?.privateNotes?.length ? p.privateNotes.map((x) => "• " + x).join("\n") : p?.reply;
    const picks = p?.recommendations?.cards?.map((t) => safe(t.title)).join(" · ");
    const sent = await m.channel.send({
      content: ([text, picks].filter(Boolean).join("\n") || "I can’t check that right now.").slice(0, 1900),
      allowedMentions: quiet,
    });
    if (p?.confirmation) await buttons(sent, p.confirmation);
    return true;
  };
  const handle = async (i, command, roleManager) => {
    if (!i.customId?.startsWith("companion:")) return false;
    const [, kind, id] = i.customId.split(":");
    const d = getSettings(),
      client = getClient();
    const reply = (content) => ({content, allowedMentions: quiet, ...(i.guildId ? {flags: 64} : {})});
    try {
      if (i.message?.author?.id !== client.user.id || i.user.bot || (i.guildId && i.guildId !== d.guildId))
        throw Error();
      await i.deferReply(i.guildId ? {flags: 64} : {});
      const g = await client.guilds.fetch(d.guildId),
        m = await g.members.fetch({user: i.user.id, force: true});
      const review = ["approve", "skip"].includes(kind);
      const verified = review && Boolean(await privateRoom(g, i.channelId, d));
      const data = await call({
        action: review ? "review" : "confirm",
        id,
        approve: kind === "approve",
        messageId: i.message.id,
        verified,
        vote: kind === "vote" ? state?.choices?.find((b) => nonce(b.id) === id)?.id : undefined,
        guildId: g.id,
        channelId: i.channelId,
        user: actor(m),
        direct: !i.guildId,
      });
      if (data.request) {
        if (!i.guildId) throw Error();
        i.member = m;
        const access = roleManager.checkAccess(i, "request", command);
        if (!access.allowed) await i.editReply(reply(access.message));
        else await command.execute(i, {query: data.request, notes: ""});
      } else await i.editReply(reply(data.reply));
      if (kind !== "vote") await i.message.edit({components: []}).catch(() => {});
    } catch {
      if (!i.replied)
        await (i.deferred ? i.editReply.bind(i) : i.reply.bind(i))(
          reply("I couldn’t confirm that action. Check your access or ask again."),
        ).catch(() => {});
    }
    return true;
  };
  const publish = async (channel, kind, payload, draft) => {
    const old = draft ? draft.preview : state.posts[kind];
    if (old) {
      const message = await channel.messages.fetch(old);
      if (message.author?.id !== getClient().user.id) throw Error();
      await message.edit({...payload, allowedMentions: quiet});
      return message;
    }
    const tag = nonce([channel.id, kind, draft?.id || ""].join(":"));
    const sent = await channel.send({...payload, allowedMentions: quiet, nonce: tag, enforceNonce: true});
    await call({action: "receipt", kind, id: draft?.id, messageId: sent.id});
    state.posts[kind] = sent.id;
    return sent;
  };
  const tick = async () => {
    if (busy || !getClient()?.isReady?.() || !sage.companion) return;
    busy = true;
    try {
      const d = getSettings(),
        g = await getClient().guilds.fetch(d.guildId);
      const previous = state?.settings;
      const room = previous?.statusId && (await privateRoom(g, previous.statusId, d));
      state = await call({action: "state", verified: Boolean(room)});
      changedAt = Date.now();
      const cfg = state.settings;
      if (activity && (!cfg.presence || cfg.mode !== "readers")) {
        getClient().user.setPresence({activities: []});
        activity = "";
      }
      if (cfg.mode === "off") return;
      for (const n of state.notices || []) {
        try {
          const member = await g.members.fetch({user: n.user, force: true});
          if (!member || member.user?.bot) continue;
          const notice = await call({action: "claim-reading-notice", id: n.id, guildId: g.id, user: actor(member)});
          if (notice.title && notice.number != null)
            await member.send({content: "I finished **" + safe(notice.title) + "** · Chapter " + safe(notice.number) +
              ". Ask me here for a spoiler-aware recap.", allowedMentions: quiet, nonce: nonce(n.id), enforceNonce: true});
        } catch {
          // A private notice must never fall back to a public channel or block the dashboard.
        }
      }
      const status = room?.id === cfg.statusId ? room : null;
      if (status && state.report && cfg.monitor) {
        const payload = operationsDashboard(state.report);
        payload.embeds[0].fields.push({
          name: "Noona’s reading",
          value:
            state.total + " queued · " + state.held.length + " held · " + (cfg.reading ? "enabled" : "paused"),
        });
        const fingerprint = JSON.stringify([
          Math.floor(Date.now() / 300000),
          payload.embeds[0].description,
          payload.embeds[0].fields,
          status.id,
        ]);
        if (fingerprint !== signature || !state.posts.dashboard) {
          await publish(status, "dashboard", payload);
          signature = fingerprint;
        }
        const r = state.report;
        const next = [
          r.capacity.guard ? "Reduced capacity" : "",
          r.counts?.unresolvedFailures ? r.counts.unresolvedFailures + " unresolved tasks" : "",
          r.workers.some((w) => !w.ready) ? "Worker unavailable" : "",
          Object.values(r.sources).some((x) => x.state !== "live") ? "Live data delayed" : "",
        ]
          .filter(Boolean)
          .join(" · ");
        if (issue !== next) {
          issue = next;
          since = Date.now();
        }
        if (((next && Date.now() - since >= 180000) || (!next && state.posts.alert)) && lastAlert !== next) {
          await publish(status, "alert", {
            content: next
              ? "⚠️ " + next + " · Check Details before taking action."
              : "✅ Live checks have recovered.",
          });
          lastAlert = next;
        }
      }
      const draft = state.draft;
      if (status && cfg.club && draft && !draft.preview && !draft.decision) {
        await publish(
          status,
          "review",
          {
            content: "**Book club preview**\n" + draft.message,
            components: [row(button("approve:" + draft.id, "Approve", 3), button("skip:" + draft.id, "Skip"))],
          },
          draft,
        );
      }
      if (cfg.mode !== "readers") return;
      if (cfg.presence) {
        const lines = ["Finding your next read"];
        if (cfg.chatId) lines.push("Chat with me in #noona-chat");
        if (state.finished[0])
          lines.push("Finished " + safe(state.finished[0].title) + " · Ch. " + state.finished[0].number);
        const line = lines[Math.floor(Date.now() / 600000) % lines.length];
        if (line !== activity) {
          getClient().user.setPresence({
            activities: [{type: 4, name: "Custom Status", state: line.slice(0, 120)}],
          });
          activity = line;
        }
      }
      if (!cfg.club || !cfg.clubId) return;
      const club = await g.channels.fetch(cfg.clubId, {force: true});
      const roles = await g.roles.fetch();
      const readerIds = d.noonaChat.readerRoleIds;
      if (!readerIds.some((id) => club.permissionsFor(id)?.has(1024n))) return;
      for (const role of roles.values()) {
        if (
          role.tags?.botId ||
          readerIds.includes(role.id) ||
          canReadDiscordOperations({guildId: g.id, discordUserId: "role-check", roleIds: [role.id]}, d)
        )
          continue;
        if (club.permissionsFor(role)?.has(1024n) !== false) return;
      }
      if (
        [...club.permissionOverwrites.cache.values()].some(
          (x) => x.type === 1 && x.allow.has(1024n) && x.id !== getClient().user.id,
        )
      )
        return;
      const shelf = {
        content:
          "**Noona’s bookshelf**\n" +
          (state.queue[0] ? "Next · " + safe(state.queue[0].title) : "Looking for my next read") +
          "\n" +
          state.finished
            .slice(0, 3)
            .map((t) => "✓ " + safe(t.title) + " · Ch. " + t.number)
            .join("\n") +
          (state.choices.length ? "\n\n**Vote for my next pick**" : "\n\nVoting will open here when the shortlist is ready."),
        components: state.choices.length
          ? [row(...state.choices.map((t) => button("vote:" + nonce(t.id), safe(t.title) + " · " + t.votes)))]
          : [],
      };
      if (!state.posts.shelf || JSON.stringify(shelf) !== lastShelf) {
        await publish(club, "shelf", shelf);
        lastShelf = JSON.stringify(shelf);
      }
      if (draft?.decision !== "approved" || draft.sent) return;
      const destination = draft.type === "pick" ? club : await g.channels.fetch(state.thread.id);
      if (destination !== club && destination.parentId !== club.id) return;
      const ping = cfg.clubRoleId && roles.get(cfg.clubRoleId);
      const notify =
        ping &&
        !ping.managed &&
        ping.permissions.bitfield === 0n &&
        !readerIds.includes(ping.id) &&
        ping.id !== g.id;
      const msg = await destination.send({
        content: (notify ? "<@&" + ping.id + "> " : "") + draft.message,
        allowedMentions: notify ? {parse: [], roles: [ping.id]} : quiet,
        nonce: nonce(draft.id),
        enforceNonce: true,
      });
      if (destination === club && !msg.hasThread)
        await msg.startThread({
          name: (safe(draft.title) + " · Ch. " + draft.number + " · Spoilers").slice(0, 100),
        });
      await call({action: "receipt", kind: draft.type, id: draft.id, messageId: msg.id});
    } finally {
      busy = false;
    }
  };
  let lastShelf = "";
  const refresh = () =>
    tick().catch(() => {
      changedAt = 0;
    });
  return {
    buttons,
    policy,
    active,
    dm,
    handle,
    refresh,
    isDashboard: (m) => state?.posts?.dashboard === m.id && state?.settings?.statusId === m.channelId,
    start() {
      if (!timer && sage.companion) {
        refresh();
        timer = setInterval(refresh, 60000);
        timer.unref();
      }
    },
    stop() {
      clearInterval(timer);
      timer = null;
      state = null;
      signature = "";
      lastAlert = null;
      lastShelf = "";
      changedAt = 0;
    },
  };
}
