/** @file Atomic revision guards for Discord workflow state. */
const keys = new Set(["portal.community", "portal.githubUpdateDigest", "portal.trivia.state", "portal.onboarding.state"]);

/** Validate a Discord state commit and build the next server-owned revision.
 * @param {string} key Allowed state key.
 * @param {number} expectedRevision Revision observed by the caller.
 * @param {object} value Proposed state.
 * @param {object|null} current Current setting row.
 * @returns {object} Conflict or committed setting row.
 */
export const preparePortalStateCommit = (key, expectedRevision, value, current) => {
  if ((!keys.has(key) && !/^request-review\.[a-zA-Z0-9_-]{1,80}$/.test(key)) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0
    || !value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("Invalid Discord state commit."), {status: 400});
  }
  if (Number(current?.value?.revision || 0) !== expectedRevision) return {committed: false, setting: current};
  return {committed: true, setting: {key, value: structuredClone({...value, version: 2, revision: expectedRevision + 1}), updatedAt: new Date().toISOString()}};
};

/** Commit under a MySQL row lock, including the initially absent row.
 * @param {object} pool MySQL pool.
 * @param {string} key Allowed state key.
 * @param {number} expectedRevision Observed revision.
 * @param {object} value Next state.
 * @returns {Promise<object>} Commit result.
 */
export const commitMysqlPortalState = async (pool, key, expectedRevision, value) => {
  preparePortalStateCommit(key, expectedRevision, value, null);
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    await connection.query("INSERT INTO settings (setting_key, setting_value, updated_at) VALUES (?, ?, NOW()) ON DUPLICATE KEY UPDATE setting_key = VALUES(setting_key)", [key, JSON.stringify({revision: 0})]);
    const [rows] = await connection.query("SELECT * FROM settings WHERE setting_key = ? FOR UPDATE", [key]);
    const row = rows[0];
    const result = preparePortalStateCommit(key, expectedRevision, value, {key, value: typeof row.setting_value === "string" ? JSON.parse(row.setting_value) : row.setting_value, updatedAt: new Date(row.updated_at).toISOString()});
    if (result.committed) await connection.query("UPDATE settings SET setting_value = ?, updated_at = NOW() WHERE setting_key = ?", [JSON.stringify(result.setting.value), key]);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally { connection.release(); }
};
