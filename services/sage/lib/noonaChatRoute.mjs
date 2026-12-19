/** @file Public generated chat screening kept separate from private deterministic reports. */
import {isNoonaPrivacyCommand} from "./noonaChatMemory.mjs";

/** Build the Portal-authenticated Noona route body; authentication remains at registration.
 * @param {{operations: object, chat: object, moderation: object, readSettings: Function}} dependencies Route services.
 * @returns {Function} Express request handler.
 */
export const createNoonaChatRoute =
  ({operations, chat, moderation, readSettings}) =>
  async (req, res) => {
    const payload = req.body || {};
    const operational = await operations.handle(payload, await readSettings(), "Noona");
    const send = (result) => res.status(result.status || (result.ok === false ? 400 : 200)).json(result);
    if (operational) return send(operational);
    if (isNoonaPrivacyCommand(payload.message)) return send(await chat.handlePortalMention(payload));
    const assessment = await moderation.assess({...payload, user: payload.user || {}});
    if (!assessment.disabled && assessment.decision.verdict !== "allow")
      return res.json({
        ok: true,
        reply: "I can’t answer that right now. A moderator can help if needed.",
        moderation: assessment,
      });
    const result = await chat.handlePortalMention(payload);
    if (result.ok && !result.quiet && !result.deterministic && !assessment.disabled) {
      const output = await moderation.assess({
        ...payload,
        message:
          result.reply +
          " " +
          (result.recommendations?.cards || []).map((c) => c.title + " " + c.summary).join(" "),
        direction: "output",
      });
      if (output.decision.verdict !== "allow")
        return res.json({
          ok: true,
          reply: "I couldn’t verify a suitable reply. Try me again in a moment.",
          moderation: output,
        });
    }
    const {rememberTurn, ...response} = result;
    rememberTurn?.();
    return send(response);
  };
