/** @file Initial AI settings loading policy. */
/** Check that saved provider settings have arrived rather than an empty loading fallback.
 * @param {object | undefined} settings Saved provider settings.
 * @returns {boolean} Whether the draft can be initialized safely.
 */
export const hasOracleSettings = settings => typeof settings?.enabled === "boolean"
  && typeof settings?.provider === "string" && settings.provider.trim().length > 0;
/** Resolve when the AI form has authoritative data or needs an actionable retry.
 * @param {{loading: boolean, draft: object | null, settings?: object}} state Saved settings request state.
 * @returns {"loading" | "error" | "ready"} Initial page state.
 */
export const resolveAiSettingsPageState = ({loading, draft, settings}) => loading ? "loading" : draft ? "ready" : hasOracleSettings(settings) ? "loading" : "error";
