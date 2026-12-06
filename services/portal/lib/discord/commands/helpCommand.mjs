/** @file Reader help, intentionally available without a notification role. */
import {readerHelp} from "../readerHelp.mjs";
import {sendInteractionReply} from "../utils.mjs";

/** Create the reader help slash command.
 * @param {object} options Public base URL and live settings getter.
 * @returns {object} Command definition and handler.
 */
export const createHelpCommand = ({publicBaseUrl, getSettings}) => ({
  definition: {name: "help", description: "Reading, requests, follows, notification roles and DM help."},
  access: {roleManaged: false},
  async execute(interaction) {await sendInteractionReply(interaction, {...readerHelp({publicBaseUrl, settings: getSettings()}), ephemeral: true});}
});
