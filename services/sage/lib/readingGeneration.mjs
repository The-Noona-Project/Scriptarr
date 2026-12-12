/** @file Reading-state generation captured before payload reads and preserved through mutations. */

/** Decorate authenticated user handlers without changing session/permission enforcement.
 * @param {Function} requireUser Existing authentication middleware.
 * @param {object} vaultClient Authoritative state broker.
 * @returns {Function} Generation-aware authentication middleware.
 */
export const withReadingGeneration = (requireUser, vaultClient) => async (req,res,next) => requireUser(req,res,async()=>{
  req.readingGeneration = req.get("X-Reading-Generation") || req.body?.readingGeneration || "0";
  // Revisioned page chunks and image/probe responses are shared immutable assets, never reading-state payloads.
  const readingPayload = req.method === "GET" && !req.path.includes("/page/") && !req.path.endsWith("/pages")
    && (req.path.includes("/reader/") || req.path.includes("/title/") || req.path.endsWith("/home"));
  if (!readingPayload) return next();
  const current = vaultClient.getReadingGeneration ? await vaultClient.getReadingGeneration() : "0";
  const json = res.json.bind(res);
  res.json = payload => json(res.statusCode < 300 && payload && typeof payload === "object" && !Array.isArray(payload)
    ? {...payload,readingGeneration:String(current)} : payload);
  return next();
});
