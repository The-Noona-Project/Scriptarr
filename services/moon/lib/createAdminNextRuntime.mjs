import {createIsolatedNextRuntime} from "./createIsolatedNextRuntime.mjs";

/**
 * Prepare the admin application in its own module registry behind Moon routing.
 * @param {{logger?: object}} [options] Existing service logger.
 * @returns {Promise<object|null>} Ready runtime, or null in tests or when unavailable.
 */
export const createAdminNextRuntime = async ({logger} = {}) => {
  if (process.env.NODE_ENV === "test") return null;
  try {return await createIsolatedNextRuntime({app: "admin", logger});}
  catch {logger?.warn?.("Moon admin page runtime could not prepare."); return null;}
};

export default createAdminNextRuntime;
