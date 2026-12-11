/** @file Bounded recovery for read-only title, reader metadata and chrome requests. */

/** Whether this request is a protected reading GET covered by recovery.
 * @param {string} url Same-origin request path.
 * @param {object} options Request options.
 * @returns {boolean} Safe retry scope.
 */
export const isRecoverableRead = (url, options = {}) => (!options.method || options.method.toUpperCase() === "GET")
  && (/^\/api\/moon\/chrome\/bootstrap(?:\?|$)/.test(url)
    || /^\/api\/moon-v3\/user\/title\/[^/]+\/(?:summary|chapters)(?:\?|$)/.test(url)
    || /^\/api\/moon-v3\/user\/reader\/title\/[^/]+\/(?:chapters|chapter\/[^/]+\/(?:session|pages))(?:\?|$)/.test(url));

/** Recognize a transient response without treating denial as an outage.
 * @param {object} result Parsed JSON result.
 * @returns {boolean} Retriable response.
 */
export const isTransientRead = result => ![401, 403].includes(result.status) && ![401, 403].includes(result.payload?.authFailure?.status)
  && ((!result.ok && [0, 502, 503, 504].includes(result.status) && !result.payload?.aborted)
    || (result.ok && Boolean(result.payload?.errors?.auth || result.payload?.errors?.bootstrap)));

const cancelled = () => ({ok: false, status: 0, payload: {aborted: true}});
const pause = (ms, signal) => new Promise(resolve => {
  if (signal.aborted) {resolve(); return;}
  const finish = () => {clearTimeout(timer); signal.removeEventListener("abort", finish); resolve();};
  const timer = setTimeout(finish, ms);
  signal.addEventListener("abort", finish, {once: true});
});

/** Retry only supported reads, preserving cancellation and the last real failure.
 * @param {Function} request Single-attempt JSON requester.
 * @param {string} url Same-origin request path.
 * @param {object} [options] Request options and optional onRecovery callback.
 * @param {object} [policy] Injectable timing for isolated tests.
 * @returns {Promise<object>} Last response, success, or cancellation.
 */
export const requestWithReadRecovery = async (request, url, options = {}, policy = {}) => {
  const {onRecovery, ...fetchOptions} = options;
  if (!isRecoverableRead(url, options)) return request(url, fetchOptions);
  const budgetMs = policy.budgetMs ?? 20000, attemptMs = policy.attemptMs ?? 8000;
  const delays = policy.delays ?? [1000, 3000];
  const deadline = Date.now() + budgetMs;
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, {once: true});
  if (options.signal?.aborted) controller.abort();
  let last = {ok: false, status: 503, payload: {error: "Connection delayed. Please try again.", retryable: true}};
  try {
    for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
      if (controller.signal.aborted) return cancelled();
      const child = new AbortController(), cancelChild = () => child.abort();
      controller.signal.addEventListener("abort", cancelChild, {once: true});
      const timer = setTimeout(cancelChild, Math.min(attemptMs, Math.max(1, deadline - Date.now())));
      try { last = await request(url, {...fetchOptions, signal: child.signal}); }
      finally {clearTimeout(timer); controller.signal.removeEventListener("abort", cancelChild);}
      if (controller.signal.aborted) return cancelled();
      if (last.payload?.aborted) last = {ok: false, status: 504, payload: {error: "Connection delayed. Please try again.", retryable: true}};
      if (!isTransientRead(last)) return last;
      if (attempt === 2) break;
      onRecovery?.({attempt: attempt + 1, message: "Checking your session…"});
      await pause(Math.min((delays[attempt] ?? 0) + (policy.jitterMs ?? Math.floor(Math.random() * 250)), Math.max(0, deadline - Date.now())), controller.signal);
    }
    return {...last, payload: {...last.payload, recoveryExhausted: true}};
  } finally {
    options.signal?.removeEventListener("abort", abort);
    onRecovery?.(null);
  }
};
