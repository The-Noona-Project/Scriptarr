/** @file Authoritative reader workflow answers, independent of model world knowledge. */
/** Answer narrowly identified product questions from the actual reader workflow.
 * @param {string} message Reader question.
 * @param {string} publicBaseUrl Configured reader origin.
 * @returns {string} Verified workflow answer or an empty string for normal conversation.
 */
export const noonaReadingGuideReply = (message, publicBaseUrl = "") => {
  if (!/\b(what|how|why|does|explain|difference|help)\b/i.test(message)) return "";
  if (/\b(follow|following|subscribe|subscription)\b/i.test(message)) return "Following a title signs you up for grouped DMs when new chapters are ready to read. Saving keeps it in your saved titles; notification roles control public channel pings. Those are separate choices.";
  if (/\b(dm|dms|direct messages?)\b/i.test(message)) return "Allow DMs from this server, then use /help to test delivery or retry blocked chapter notifications. Your title follows stay saved even if Discord blocks a DM.";
  if (/\b(notification roles?|get.roles)\b/i.test(message)) return "Use Get roles to choose Manga, Manhwa, Manhua, OEL or Trivia alerts. Those roles control channel pings; follow individual titles for chapter DMs.";
  if (/\b(request|requesting)\b/i.test(message)) return `Search for the title, choose its matching metadata, then submit the request for moderation. You can track it in My requests${/^https:\/\//.test(publicBaseUrl) ? `: ${publicBaseUrl}/myrequests` : "."}`;
  if (/\b(saved?|saving|bookmark)\b/i.test(message)) return "Saving keeps a title in your saved list. Following is the separate option for new-chapter DMs. Your reading position is saved as you read.";
  return "";
};
