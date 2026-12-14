/**
 * @file Scriptarr Sage module: services/sage/lib/serviceAuth.mjs.
 */

const getBearerToken = (header) => {
  if (!header) {
    return "";
  }
  const [scheme, token] = String(header).split(" ");
  return scheme?.toLowerCase() === "bearer" ? token || "" : "";
};

/**
 * Create a Sage internal-service auth middleware factory. The caller is
 * resolved from `SCRIPTARR_SERVICE_TOKENS`, and individual routes can restrict
 * which first-party services are allowed to use them.
 *
 * @param {{serviceTokens?: Record<string, string>}} config
 * @returns {(allowedServices: string | string[]) => import("express").RequestHandler}
 */
export const createServiceAuth = (config) => {
  const isWorker = name => /^scriptarr-raven-worker(?:-[a-z][a-z0-9-]{0,31})?$/.test(name);
  for (const [name, token] of Object.entries(config.serviceTokens || {})) if (isWorker(name) && token && Object.entries(config.serviceTokens).some(([other, value]) => other !== name && value === token)) throw new Error("Every conversion worker service token must be distinct from every other service identity.");
  const identities = config.conversionWorkerIdentities || {};
  if (!identities || typeof identities !== "object" || Array.isArray(identities)
    || Object.entries(identities).some(([name, id]) => !isWorker(name) || !config.serviceTokens?.[name] || !/^[A-Za-z0-9_-]{1,100}$/.test(id))
    || new Set(Object.values(identities)).size !== Object.keys(identities).length) throw new Error("Conversion worker credentials require distinct assigned identities.");
  for (const name of Object.keys(config.serviceTokens || {})) if (isWorker(name) && name !== "scriptarr-raven-worker" && !identities[name]) throw new Error("Named worker credentials require an assigned worker identity.");
  const tokenToService = new Map(
    Object.entries(config.serviceTokens || {})
      .filter(([, token]) => typeof token === "string" && token.trim())
      .map(([serviceName, token]) => [token, serviceName])
  );

  return (allowedServices) => {
    const allowed = new Set(Array.isArray(allowedServices) ? allowedServices : [allowedServices]);
    return async (req, res, next) => {
      const token = getBearerToken(req.headers.authorization);
      const identity = tokenToService.get(token);
      const serviceName = isWorker(identity) ? "scriptarr-raven-worker" : identity;
      if (!serviceName) {
        res.status(401).json({error: "Missing or invalid service token."});
        return;
      }
      if (allowed.size && !allowed.has(serviceName)) {
        res.status(403).json({error: "This service is not allowed to call that broker route."});
        return;
      }
      req.serviceName = serviceName;
      if (isWorker(identity)) req.conversionWorkerId = identities[identity];
      next();
    };
  };
};

export default createServiceAuth;
