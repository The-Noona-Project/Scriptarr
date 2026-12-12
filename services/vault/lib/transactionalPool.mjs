/** @file Reuse the same bounded connection throughout a composed store transaction. */
import {AsyncLocalStorage} from "node:async_hooks";

/** Compose existing store operations without opening independent transactions.
 * @param {object} pool Bounded MySQL pool.
 * @returns {object} Pool with transaction-scoped queries.
 */
export const transactionalPool = pool => {
  const context = new AsyncLocalStorage();
  return {...pool,
    query: (...args) => (context.getStore() || pool).query(...args),
    execute: (...args) => (context.getStore() || pool).execute(...args),
    async transaction(handler) {
      const current = context.getStore();
      if (current) return handler(current);
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        const result = await context.run(connection, () => handler(connection));
        await connection.commit();
        return result;
      } catch (error) {await connection.rollback(); throw error;}
      finally {connection.release();}
    }
  };
};
