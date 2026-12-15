/** @file Strict deployment-owned pool and per-worker encoding bounds. */

/** @param {unknown} value Requested pool capacity. @returns {number} A bounded global chapter limit. */
export const conversionCapacity = value => {
  if (!/^[1-8]$/.test(String(value))) throw new Error("Conversion pool capacity must be 1 through 8.");
  return Number(value);
};

/** @param {unknown} input Worker-to-lane map, or its environment JSON. @returns {object|null} Explicit worker limits; null preserves legacy identity behavior. */
export const conversionWorkerLimits = input => {
  if (input == null || input === "") return null;
  let value;
  try { value = typeof input === "string" ? JSON.parse(input) : input; }
  catch { throw new Error("Conversion worker limits must be a JSON object."); }
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length || Object.keys(value).length > 4
    || Object.entries(value).some(([id, lanes]) => !/^[A-Za-z0-9_-]{1,100}$/.test(id) || ![1, 2, 3, 4].includes(lanes))
    || Object.values(value).reduce((sum, lanes) => sum + lanes, 0) > 8) throw new Error("Conversion worker limits require distinct bounded identities and at most eight total lanes.");
  return {...value};
};
