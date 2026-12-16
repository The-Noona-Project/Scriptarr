import {createIsolatedNextRuntime} from "./createIsolatedNextRuntime.mjs";

/**
 * Prepare the reader application in its own module registry behind Moon routing.
 * @param {{logger?: object}} [options] Existing service logger.
 * @returns {Promise<object|null>} Ready runtime, or null in tests or when unavailable.
 */
export const createReaderNextRuntime = async ({logger} = {}) => {
  if (process.env.NODE_ENV === "test") return null;
  try {return await createIsolatedNextRuntime({app: "reader", logger});}
  catch {logger?.warn?.("Moon reader page runtime could not prepare."); return null;}
};

export default createReaderNextRuntime;
