import {createIsolatedNextRuntime} from "./createIsolatedNextRuntime.mjs";

/**
 * Prepare the user application in its own module registry behind Moon routing.
 * @param {{logger?: object}} [options] Existing service logger.
 * @returns {Promise<object|null>} Ready runtime, or null in tests.
 */
export const createUserNextRuntime = async ({logger} = {}) => {
  if (process.env.NODE_ENV === "test") return null;
  return createIsolatedNextRuntime({app: "user", logger});
};

export default createUserNextRuntime;
