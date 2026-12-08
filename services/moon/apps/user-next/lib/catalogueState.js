/** @file Complete-page and advancing-cursor checks for the compact catalogue. */

/** Reject error and partial responses before caching or showing empty results.
 * @param {object} payload API response.
 * @returns {boolean} Whether this is a complete card page.
 */
export const validCataloguePage = payload => {
  if (!payload || payload.error || payload.degraded || !Array.isArray(payload.titles) || !payload.counts || !payload.pageInfo) return false;
  const {cursor, hasMore, nextCursor, total} = payload.pageInfo;
  if (typeof hasMore !== "boolean" || !Number.isInteger(Number(total)) || Number(total) < payload.titles.length || !/^\d+$/.test(String(cursor ?? ""))) return false;
  const ids = payload.titles.map(title => title?.id);
  return ids.every(id => typeof id === "string" && id.length > 0) && new Set(ids).size === ids.length
    && (!hasMore || (/^\d+$/.test(String(nextCursor)) && Number(nextCursor) > Number(cursor) && ids.length > 0));
};

/** Ensure a returned page belongs to the requested cursor.
 * @param {object} payload API response.
 * @param {string} cursor Requested cursor.
 * @returns {boolean} Whether append can advance.
 */
export const canAppendCataloguePage = (payload, cursor) => validCataloguePage(payload) && String(payload.pageInfo.cursor) === String(cursor);

/** Keep internal database diagnostics out of the reader interface.
 * @param {number} status HTTP status.
 * @returns {string} Reader-safe message.
 */
export const catalogueFailureMessage = status => status === 403 ? "You do not have access to this library."
  : "The library is temporarily unavailable. Your filters have been kept. Please try again.";
