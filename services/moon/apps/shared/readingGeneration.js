/** @file Page-lifetime reading generation; old pending writes never acquire a fresh epoch. */
let generation = null;
let resetting = false;

/** Read the generation used by this app instance.
 * @returns {object} Same-origin request header.
 */
export const readingGenerationHeaders = () => generation == null ? {} : {"X-Reading-Generation":generation};

/** Reject a stale tab and clear its local UI caches before reloading.
 * @param {object} result Parsed server result.
 * @returns {void}
 */
export const observeReadingGeneration = result => {
  if (typeof window === "undefined") return;
  const next = result.payload?.readingGeneration;
  if (result.payload?.code === "READING_STATE_RESET" || (next != null && generation != null && String(next) !== generation)) {
    if (resetting) return;
    resetting = true;
    // Store no mutation payload for replay. A reload loads fresh authoritative reading state.
    window.dispatchEvent(new CustomEvent("moon-reading-state-reset"));
    Promise.resolve(window.caches?.delete("moon-user-json-v1")).catch(()=>{}).finally(()=>{
      // Do not reopen an old reader automatically and create a new zero-page autosave.
      if(window.location.pathname.startsWith("/reader"))window.location.replace("/");
      else window.location.reload();
    });
  } else if (next != null && generation == null) generation = String(next);
};
