/** @file Lifecycle-owned safety evaluation and live download admission refresh. */

/** Refresh Raven through its configured internal origin without cancelling active titles. */
export const reloadConversionDownloadRuntime = ({config, serviceJson}) => serviceJson(config.ravenBaseUrl, "/v1/downloads/runtime/reload", {
  method: "POST", body: {}, timeoutMs: 15000,
  headers: {Authorization: `Bearer ${config.serviceTokens?.["scriptarr-raven"] || ""}`}
});

/** Start one bounded safety loop; status GETs remain observational. */
export const startConversionSafetyRuntime = ({config, vaultClient, serviceJson, logger, intervalMs = 30000}) => {
  let running = false, lastRevision = -1;
  const tick = async () => {
    if (running) return; running = true;
    try {
      const response = await vaultClient.ravenIngest("POST", "/control/evaluate", {}), policy = response.payload;
      if (response.status >= 400) throw Object.assign(new Error("Conversion policy is temporarily unavailable."), {code: "CONVERSION_SAFETY_UNAVAILABLE"});
      if (policy?.managed && policy.configured && policy.revision !== lastRevision) {
        const result = await reloadConversionDownloadRuntime({config, serviceJson});
        if (result.status < 300) lastRevision = policy.revision;
      }
    } catch (error) { logger?.warn?.("Conversion safety evaluation is waiting for its broker.", {code: error.code || "CONVERSION_SAFETY_UNAVAILABLE"}); }
    finally { running = false; }
  };
  const timer = setInterval(() => void tick(), intervalMs); timer.unref?.(); void tick();
  return () => clearInterval(timer);
};

/** Apply the safety cap without modifying the owner's saved download preference. */
export const applyConversionDownloadAdmission = async (vaultClient, setting) => {
  const pool = await vaultClient.ravenIngest("GET", "/pool"), control = pool.payload?.control;
  if (pool.status >= 400) throw Object.assign(new Error("Conversion admission is temporarily unavailable."), {status: 503, code: "CONVERSION_ADMISSION_UNAVAILABLE"});
  if (!control?.managed || !control.configured || !setting?.value) return setting;
  const configured = Math.max(1, Math.min(4, Number(setting.value.activeTitleDownloadsPerType) || 1));
  const target = Math.max(1, Math.min(8, Number(setting.value.activeTitleDownloads) || 2));
  return {...setting, value: {...setting.value, configuredActiveTitleDownloads: target,
    activeTitleDownloads: Math.min(target, control.downloadCapacity ?? 2),
    configuredActiveTitleDownloadsPerType: configured, activeTitleDownloadsPerType: Math.min(configured, control.downloadPerTypeLimit)}};
};
