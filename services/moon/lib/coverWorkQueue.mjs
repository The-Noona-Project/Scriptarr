/** @file Bounded, coalesced cold-cover work; authorization remains caller-owned. */

/** Limit expensive cold artwork jobs without changing Sharp's process-wide settings.
 * @param {number} [capacity] Concurrent jobs.
 * @returns {(key: string, work: Function) => Promise<any>} Coalesced dispatcher.
 */
export const createCoverWorkQueue = (capacity = 2) => {
  const pending = new Map(), waiters = [];
  let active = 0;
  return (key, work) => {
    if (pending.has(key)) return pending.get(key);
    if (pending.size >= 128) return Promise.reject(Object.assign(new Error("Cover queue is busy."), {status: 503}));
    const task = (async () => {
      if (active >= capacity) await new Promise(resolve => waiters.push(resolve));
      else active++;
      try {return await work();}
      finally {const next = waiters.shift(); if (next) next(); else active--;}
    })();
    pending.set(key, task);
    void task.finally(() => pending.delete(key)).catch(() => {});
    return task;
  };
};
