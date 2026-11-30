/** @file Durable chapter-follow DM delivery, independent of task and channel-feed history. */
import {buildReleaseCard} from "./releaseCard.mjs";

const checked = response => {
  if (!response?.ok) throw new Error(`Follow delivery unavailable (${response?.status || "offline"}).`);
  return response.payload;
};

/** Create a bounded, restart-safe DM delivery poller.
 * @param {object} options Sage, Discord, branding and logging dependencies.
 * @returns {object} Poll operation returning whether the durable follow path owns delivery.
 */
export const createFollowChapterDelivery = ({sage, discord, getBrandName, logger}) => {
  const accepted = new Map();
  return {async poll(shouldContinue = () => true) {
    if (!sage?.prepareFollowNotifications) return false;
    try {
      const prepared = checked(await sage.prepareFollowNotifications());
      if (prepared.legacy) return false;
      if (prepared.disabled) return true;
      const notifications = checked(await sage.listFollowNotifications()).notifications || [];
      for (const event of notifications) {
        if (!shouldContinue()) break;
        if (!event.id?.startsWith("reader_dm_")) continue;
        try {
          const payload = buildReleaseCard({...event, kind: "chapters", readerActionsEnabled: false, notificationRoleId: ""}, getBrandName());
          payload.content = "📖 New chapters for a title you follow";
          if (!payload.components?.length) payload.components = [{type: 1, components: []}];
          payload.components[0].components.push({type: 2, style: 2, label: "Unfollow", custom_id: `reader:unfollow:${event.titleId}:${event.discordUserId}`});
          let delivery = checked(await sage.followDelivery(event.id, "begin")), message = accepted.get(event.id);
          if (delivery.phase === "acknowledged" || delivery.phase === "blocked") continue;
          if (!delivery.messageId && !message) {
            if (delivery.phase === "ambiguous") message = await discord.reconcileDirectMessage?.(event.discordUserId,
              {nonce: delivery.nonce, attemptedAt: delivery.attemptedAt, payload});
            else if (delivery.phase === "sending") message = await discord.sendDirectMessage(event.discordUserId,
              {...payload, nonce: delivery.nonce, enforceNonce: true});
            if (!message?.id || !(message.channelId || message.channel?.id)) continue;
            accepted.set(event.id, message);
          }
          if (!delivery.messageId) delivery = checked(await sage.followDelivery(event.id, "delivery",
            {messageId: message.id, channelId: message.channelId || message.channel.id}));
          accepted.delete(event.id);
          checked(await sage.acknowledgeFollowNotification(event.id));
        } catch (error) {
          if ([50007, 50001].includes(Number(error.code)) && !accepted.has(event.id)) {
            checked(await sage.followDelivery(event.id, "blocked"));
          } else logger?.warn?.("Follow DM retained for retry or reconciliation.", {notificationId: event.id, error});
        }
      }
    } catch (error) {logger?.warn?.("Follow notification preparation unavailable.", {error});}
    return true;
  }};
};
