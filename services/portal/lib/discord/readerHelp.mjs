/** @file Reader help and explicit DM diagnostics, shared by slash commands and buttons. */

/** Build a private help panel with public reader links.
 * @param {object} options Public base URL and brokered Discord settings.
 * @returns {object} Discord message.
 */
export const readerHelp = ({publicBaseUrl, settings = {}}) => {
  const base = String(publicBaseUrl || "").replace(/\/+$/, "");
  return {content: "**Your reading controls**\n**Request** a missing title with /request. Requests are reviewed before downloading.\n**Follow** a title to see new chapters on your Following page. Chapter DMs can be switched on or off per title there. DMs group chapters together; following does not replay old chapters. **Unfollow** stops future chapter DMs.\n**Save** keeps a title in Saved for later without sending alerts. **Mark seen** clears website update badges without marking chapters read.\n**Notification roles** mention you in server updates for whole library types. They are separate from title follows. Clearing alerts keeps your Reader role and follows.\nIf DMs are blocked, allow direct messages from this server, test them below, then retry blocked notifications.", allowedMentions: {parse: []}, components: [
    {type: 1, components: [
      {type: 2, style: 5, label: "Start reading", url: `${base}/library`},
      {type: 2, style: 5, label: "My follows", url: `${base}/following`},
      ...(settings.notifications?.notificationRoleChannelId ? [{type: 2, style: 5, label: "Get notification roles", url: `https://discord.com/channels/${settings.guildId}/${settings.notifications.notificationRoleChannelId}`}] : [])]},
    {type: 1, components: [
      {type: 2, style: 2, label: "Test DMs", custom_id: "reader-help:test-dm"},
      {type: 2, style: 2, label: "Retry blocked notifications", custom_id: "reader-help:retry-dm"}]}]};
};
