/** @file Read-only session lookup retries bounded inside Moon's auth deadline. */

/** Return whether a session read may safely retry.
 * @param {any} error Transport or HTTP error.
 * @returns {boolean} Transient read failure.
 */
export const isTransientSessionError = error => [502, 503, 504].includes(error?.status)
  || ["AbortError", "TimeoutError"].includes(error?.name)
  || /fetch failed|timed out|aborted|econnreset|socket/i.test(error?.message || "");

/** Verify a session using at most two reads under a single deadline.
 * @param {Function} read One read accepting a per-attempt timeout.
 * @param {number} [budgetMs] Total deadline, including retry delay.
 * @returns {Promise<any>} Authoritative user or null for an invalid session.
 */
export const lookupSession = async (read, budgetMs = 4000) => {
  const deadline = Date.now() + budgetMs;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const timeoutMs = Math.min(1800, remaining);
    try { return await read(timeoutMs); }
    catch (error) {
      lastError = error;
      if (!isTransientSessionError(error) || attempt === 1) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(150, Math.max(0, deadline - Date.now()))));
    }
  }
  throw lastError || Object.assign(new Error("Session lookup timed out."), {name: "TimeoutError"});
};
