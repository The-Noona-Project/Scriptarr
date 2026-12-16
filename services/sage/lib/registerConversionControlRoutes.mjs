/** @file Owner-only conversion admission and maintenance operations behind Moon. */
import {reloadConversionDownloadRuntime} from "./conversionSafetyRuntime.mjs";

/** Register additive controls without exposing credentials or resource overrides. */
export const registerConversionControlRoutes = (app, {root, vaultClient, serviceJson, config}) => {
  app.post("/api/moon-v3/admin/ingest/control", root(async (req, res) => {
    if (!req.user?.isOwner && req.user?.role !== "owner") { res.status(403).json({error: "Only the site owner can change conversion admission."}); return; }
    const body = req.body || {};
    if (!["drain", "resume", "admit", "validate", "acknowledge"].includes(body.action)) { res.status(400).json({error: "Unsupported conversion control action."}); return; }
    const allowed = ["action", "requestId", "expectedRevision", "workerId", "drainId", "capacity", "workerLimits", "downloadPerTypeLimit", "downloadCapacity", "readerBaselineMs"];
    const payload = Object.fromEntries(allowed.filter(k => Object.hasOwn(body, k)).map(k => [k, body[k]]));
    const result = await vaultClient.ravenIngest("POST", "/control/action", payload);
    if (result.status < 300 && ["admit", "acknowledge"].includes(body.action)) {
      try { const reload = await reloadConversionDownloadRuntime({config, serviceJson}); if (reload.status >= 300) result.payload = {...result.payload, runtimeRefreshPending: true}; }
      catch { result.payload = {...result.payload, runtimeRefreshPending: true}; }
    }
    res.status(result.status).json(result.payload);
  }));
};
