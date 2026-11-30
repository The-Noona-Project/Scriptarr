/** @file Retain metadata search origins server-side for later intake detail failures. */
import {createHash} from "node:crypto";

const KEY = "sage.metadata-source-links";
const identity = row => row?.provider && row?.providerSeriesId
  ? createHash("sha256").update(JSON.stringify([row.provider, row.providerSeriesId])).digest("hex") : "";
const safeUrl = value => {
  try {const url = new URL(value); return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password ? url.href : "";}
  catch {return "";}
};

/** Keep exact metadata origins out of browser round trips without losing intake fallbacks.
 * @param {object} vault Durable broker client.
 * @returns {{remember: Function, restore: Function}} Search capture and intake restoration.
 */
export const createMetadataSourceLinks = vault => {
  let tail = Promise.resolve();
  const read = async () => (await vault.getSetting(KEY))?.value || {};
  return {
    remember: rows => {
      const work = tail.catch(() => {}).then(async () => {
        const additions = rows.filter(row => identity(row) && safeUrl(row.url));
        if (!additions.length) return;
        const entries = await read();
        for (const row of additions) entries[identity(row)] = {url: safeUrl(row.url), seenAt: new Date().toISOString()};
        const bounded = Object.fromEntries(Object.entries(entries).sort((a, b) => b[1].seenAt.localeCompare(a[1].seenAt)).slice(0, 5000));
        await vault.setSetting(KEY, bounded);
      });
      tail = work; return work;
    },
    async restore(row) {
      await tail.catch(() => {});
      if (!identity(row)) return row;
      const saved = (await read())[identity(row)];
      return saved?.url ? {...row, url: saved.url} : row;
    }
  };
};
