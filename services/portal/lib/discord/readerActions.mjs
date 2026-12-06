import {readerHelp} from "./readerHelp.mjs";
/** @file Persistent reader controls shared by release cards, reactions and follower DMs. */
import {ensureDiscordIdentity} from "./commandHelpers.mjs";
import {sendInteractionReply} from "./utils.mjs";
import {NOTIFICATION_TYPES} from "./notificationRoles.mjs";

const actions = {"🔔": "follow", "🔕": "unfollow", "🔖": "save"};
const checked = response => {if (!response?.ok) throw new Error(response?.payload?.error || "Reader action unavailable."); return response.payload;};

/** Bind stateless controls to the current actor and allowlisted role configuration.
 * @param {object} options Sage client, live settings, Discord connection and role manager.
 * @returns {object} Interaction and reaction handlers.
 */
export const createReaderActions = ({sage, getSettings, getDiscord, roleManager, publicBaseUrl}) => {
  const gates = new Map();
  const serial = (user, work) => {
    const next = (gates.get(user) || Promise.resolve()).catch(() => {}).then(work); gates.set(user, next);
    void next.finally(() => {if (gates.get(user) === next) gates.delete(user);}).catch(() => {}); return next;
  };
  const identity = async user => checked(await ensureDiscordIdentity({sage, interactionOrMessage: {user}}));
  const access = (user, guildId, member, action) => {
    const settings = getSettings();
    if (guildId !== settings.guildId || !member) throw new Error("This control is restricted to the reader server.");
    const gate = roleManager.checkAccess({user, guildId, member}, action === "save" || action === "unsave" ? "search" : "subscribe", {});
    if (!gate.allowed) throw new Error(gate.message);
  };
  return {
    async component(interaction) {
      const id = interaction.customId || "";
      if (!id.startsWith("reader:") && !id.startsWith("reader-role:") && !id.startsWith("reader-dm:") && !id.startsWith("reader-help:")) return false;
      await interaction.deferReply?.({flags: 64});
      const user = interaction.user, settings = getSettings(), discord = getDiscord();
      if (interaction.message?.author?.id !== discord?.client?.user?.id || user?.bot) throw new Error("This control is not an original reader message.");
      if (id.startsWith("reader-help:")) {
        if (interaction.guildId && interaction.guildId !== settings.guildId) throw new Error("This control is restricted to the reader server.");
        if (id === "reader-help:test-dm") {
          try {await discord.sendDirectMessage(user.id, {content: "Your Noona DMs are working. Follow a title to get grouped updates when new chapters are ready to read.", allowedMentions: {parse: []}, nonce: String(interaction.id).slice(0, 25), enforceNonce: true});
            await sendInteractionReply(interaction, {content: "DM test sent. Retry blocked notifications when you’re ready.", ephemeral: true});}
          catch {await sendInteractionReply(interaction, {content: "I couldn’t send your DM. Allow direct messages from this server, then try again.", ephemeral: true});}
        } else if (id === "reader-help:retry-dm") {
          await identity(user);
          const result = checked(await sage.retryReaderDms({discordUserId: user.id}));
          await sendInteractionReply(interaction, {content: `Queued ${result.retried} blocked chapter notifications for retry. Uncertain deliveries are kept for reconciliation.`, ephemeral: true});
        } else await sendInteractionReply(interaction, {...readerHelp({publicBaseUrl, settings}), ephemeral: true});
        return true;
      }
      if (id.startsWith("reader-role:")) {
        if (interaction.guildId !== settings.guildId || interaction.channelId !== settings.notifications.notificationRoleChannelId
          || interaction.message.id !== settings.notifications.notificationRoleMessageId) throw new Error("This role panel is no longer current.");
        const type = id.slice("reader-role:".length);
        if (!["clear", "status", "trivia"].includes(type) && !Object.hasOwn(NOTIFICATION_TYPES, type)) throw new Error("Unknown notification type.");
        const notificationTypes = {...NOTIFICATION_TYPES, trivia: "Trivia"};
        const roleIds = {...settings.notifications.notificationRoleIdsByLibraryType, trivia: settings.trivia?.alertRoleId};
        let selections = [];
        await serial(user.id, async () => {
          const guild = await discord.client.guilds.fetch(settings.guildId), member = await guild.members.fetch({user: user.id, force: true}), me = await guild.members.fetchMe();
          const channel = await guild.channels.fetch(interaction.channelId);
          if (!channel.permissionsFor(member).has("ViewChannel")) throw new Error("This role panel is unavailable to you.");
          for (const key of type === "status" ? [] : type === "clear" ? Object.keys(notificationTypes) : [type]) {
            const roleId = roleIds[key];
            if (!roleId && type === "clear") continue;
            const role = await guild.roles.fetch(roleId);
            if (!role || role.managed || role.permissions.bitfield !== 0n || role.position >= me.roles.highest.position || role.name !== `~${notificationTypes[key]}~`) throw new Error("The configured notification role is not safely manageable.");
            const body = {discordUserId: user.id, type: key, requestId: `${interaction.id}:${key}`, desired: type === "clear" ? false : !member.roles.cache.has(roleId)};
            const intent = checked(await sage.notificationRoleIntent(body));
            if (intent.roleId !== roleId) throw new Error("Notification role settings changed; reload the panel before retrying.");
            if (!intent.superseded) {
              if (intent.desired) await member.roles.add(intent.roleId); else await member.roles.remove(intent.roleId);
              checked(await sage.notificationRoleIntent({...body, applied: true}));
            }
          }
          const refreshed = await guild.members.fetch({user: user.id, force: true});
          selections = Object.entries(roleIds).filter(([, role]) => role && refreshed.roles.cache.has(role)).map(([key]) => notificationTypes[key]);
        });
        await sendInteractionReply(interaction, {content: `Your alerts: ${selections.join(", ") || "none"}. Your Reader role and individual title follows are unchanged.`, ephemeral: true});
        return true;
      }
      if (!settings.notifications.readerActionsEnabled) throw new Error("Reader controls are temporarily disabled.");
      if (id.startsWith("reader-dm:")) {
        await identity(user);
        const response = await sage.readerNotificationAction({discordUserId: user.id, notificationId: id.slice("reader-dm:".length), requestId: `discord:interaction:${interaction.id}`});
        if (response?.status === 409) {
          await sendInteractionReply(interaction, {content: "That DM belongs to an earlier follow. Use Open title to change your current follow.", ephemeral: true}); return true;
        }
        checked(response);
        await sendInteractionReply(interaction, {content: "Unfollowed. No more chapter DMs will be queued for this title.", ephemeral: true});
        return true;
      }
      const [, action, titleId, owner] = id.split(":");
      if (!["follow", "unfollow", "save", "unsave"].includes(action) || !titleId) throw new Error("Unknown reader control.");
      if (owner && owner !== user.id) throw new Error("This private control belongs to another reader.");
      if (!owner || action === "follow" || action === "save") {
        const member = await (await discord.client.guilds.fetch(settings.guildId)).members.fetch({user: user.id, force: true});
        access(user, owner ? settings.guildId : interaction.guildId, member, action);
      }
      await identity(user);
      const result = checked(await sage.readerAction({discordUserId: user.id, titleId, action, requestId: `discord:interaction:${interaction.id}`}));
      const content = action === "follow" ? "Following this title. New readable chapters will arrive together in a DM."
        : action === "unfollow" ? "Unfollowed. No more chapter DMs will be queued for this title."
          : action === "save" ? "Saved for later. Reading progress and notifications are unchanged." : "Removed from Saved for later.";
      const reverse = action === "follow" ? "unfollow" : action === "unfollow" ? "follow" : action === "save" ? "unsave" : "save";
      await sendInteractionReply(interaction, {content, ephemeral: true, components: [{type: 1, components: [
        {type: 2, style: 2, label: reverse === "unfollow" ? "Unfollow" : reverse === "follow" ? "Follow again" : reverse === "unsave" ? "Remove saved title" : "Save for later", custom_id: `reader:${reverse}:${titleId}:${user.id}`}
      ]}]});
      return Boolean(result);
    },
    async reaction(reaction, user, removed = false) {
      const action = actions[reaction?.emoji?.name];
      if (!action || user?.bot || user?.id === getDiscord()?.client?.user?.id || !getSettings().notifications.readerActionsEnabled) return false;
      const discord = getDiscord(), message = reaction.message;
      if (!message || message.guildId !== getSettings().guildId) return false;
      if (message.partial && message.fetch) await message.fetch();
      if (message.author?.id !== discord?.client?.user?.id) return false;
      const source = await sage.releaseMessage({messageId: message.id, channelId: message.channelId});
      if (!source?.ok) return false;
      const member = await (await discord.client.guilds.fetch(message.guildId)).members.fetch({user: user.id, force: true});
      access(user, message.guildId, member, action);
      await identity(user);
      checked(await sage.readerReaction({discordUserId: user.id, messageId: message.id, channelId: message.channelId,
        titleId: source.payload.titleId, emoji: reaction.emoji.name, removed}));
      return true;
    }
  };
};
