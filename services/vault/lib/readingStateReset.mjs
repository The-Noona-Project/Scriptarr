/** @file Reading-only resets and generation fencing, independent of catalogue maintenance. */
import {randomUUID} from "node:crypto";
import {profileActivity} from "./profileActivity.mjs";
const GENERATION = "moon.reader.generation";
const BOOKMARKS = "moon.reader.bookmarks.";
const WRITES = ["upsertProgress", "deleteProgress", "markTitleRead", "markTitleUnread", "markChapterRead", "markChapterUnread"];

/** Install reading reset operations and fence every supported reading mutation.
 * @param {object} store Uncached authoritative store.
 * @param {{pool?:object,state?:object}} adapter Storage context.
 * @returns {object} Store with transactional reading operations.
 */
export const withReadingStateReset = (store, {pool, state}) => {
  let chain = Promise.resolve();
  const serial = work => {const next = chain.then(work); chain = next.catch(() => {}); return next;};
  const atomic = work => pool ? pool.transaction(work) : serial(async()=>{
    const maps = Object.fromEntries(["progress","titleReadStates","chapterReadStates"].map(key=>[key,new Map(state[key])]));
    const settings = new Map([...state.settings].filter(([key])=>key.startsWith("moon.reader.")));
    try {return await work();} catch(error) {
      for(const [key,value] of Object.entries(maps))state[key]=value;
      for(const key of [...state.settings.keys()])if(key.startsWith("moon.reader."))state.settings.delete(key);
      for(const [key,value] of settings)state.settings.set(key,value);
      throw error;
    }
  });
  const generation = async (lock = false) => {
    if (pool) {
      if (lock) await pool.query("INSERT IGNORE INTO settings (setting_key,setting_value,updated_at) VALUES (?, JSON_OBJECT('generation','0'), NOW())", [GENERATION]);
      const [rows] = await pool.query(`SELECT JSON_UNQUOTE(JSON_EXTRACT(setting_value,'$.generation')) AS generation FROM settings WHERE setting_key=?${lock ? " FOR UPDATE" : ""}`, [GENERATION]);
      return String(rows[0]?.generation ?? "0");
    }
    return String((await store.getSetting(GENERATION))?.value?.generation ?? "0");
  };
  const guard = (expected, work) => atomic(async () => {
    const current = await generation(true);
    if (String(expected ?? "0") !== current) throw Object.assign(new Error("Reading activity was reset. Refresh before continuing."), {status:409, code:"READING_STATE_RESET"});
    return work();
  });
  const counts = async () => {
    if (!pool) return {positions:state.progress.size,titleStates:state.titleReadStates.size,chapterReads:state.chapterReadStates.size,
      bookmarks:[...state.settings.keys()].filter(key=>key.startsWith(BOOKMARKS)).length};
    const result = {};
    for (const [key, table] of [["positions","media_progress"],["titleStates","media_title_state"],["chapterReads","media_chapter_reads"]]) {
      const [rows] = await pool.query(`SELECT COUNT(*) AS count FROM ${table}`); result[key] = Number(rows[0].count);
    }
    const [rows] = await pool.query("SELECT COUNT(*) AS count FROM settings WHERE setting_key LIKE 'moon.reader.bookmarks.%'");
    result.bookmarks = Number(rows[0].count);
    return result;
  };
  const wrapped = {...store,
    getReadingGeneration: () => generation(),
    profileActivity:(user, query)=>profileActivity({pool,store},user,query),
    async getHomeReadingState(discordUserId) {
      if(!pool) {
        const progress=(await store.getProgressByUser(discordUserId)).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0,8);
        const read=await store.getReadStateByUser(discordUserId);
        return {progress,readState:{titleStates:read.titleStates.filter(row=>!row.completedAt).slice(0,8),chapterReads:[]}};
      }
      const [positions]=await pool.query("SELECT * FROM media_progress WHERE discord_user_id=? ORDER BY updated_at DESC LIMIT 8",[discordUserId]);
      const [titles]=await pool.query("SELECT * FROM media_title_state WHERE discord_user_id=? AND completed_at IS NULL ORDER BY updated_at DESC LIMIT 8",[discordUserId]);
      const timestamp=value=>value?new Date(value).toISOString():null;
      return {progress:positions.map(row=>({mediaId:row.media_id,discordUserId:row.discord_user_id,chapterLabel:row.chapter_label,
        positionRatio:Number(row.position_ratio),bookmark:typeof row.bookmark_json === "string" ? JSON.parse(row.bookmark_json) : row.bookmark_json,updatedAt:timestamp(row.updated_at)})),
        readState:{titleStates:titles.map(row=>({mediaId:row.media_id,discordUserId:row.discord_user_id,startedAt:timestamp(row.started_at),completedAt:null,updatedAt:timestamp(row.updated_at)})),chapterReads:[]}};
    },
    previewReadingReset: async () => ({generation:await generation(),counts:await counts()}),
    async executeReadingReset({operationId, actorId = ""} = {}) {
      if (!/^[a-zA-Z0-9_-]{8,100}$/.test(operationId || "")) throw Object.assign(new Error("A stable reading reset operationId is required."), {status:400});
      return atomic(async () => {
        await generation(true);
        const key = `moon.reader.reset.${operationId}`, existing = await store.getSetting(key);
        if (existing) return existing.value;
        const before = await counts(), next = randomUUID();
        if (pool) {
          for (const table of ["media_progress","media_title_state","media_chapter_reads"]) await pool.query(`DELETE FROM ${table}`);
          await pool.query("DELETE FROM settings WHERE setting_key LIKE 'moon.reader.bookmarks.%'");
        } else {
          state.progress.clear(); state.titleReadStates.clear(); state.chapterReadStates.clear();
          for (const setting of [...state.settings.keys()]) if (setting.startsWith(BOOKMARKS)) state.settings.delete(setting);
        }
        const receipt = {operationId,actorId,generation:next,counts:before,completedAt:new Date().toISOString()};
        await store.setSetting(GENERATION,{generation:next});
        await store.setSetting(key,receipt);
        await store.appendEvent({domain:"library",eventType:"reading-state-reset",actorType:"user",actorId,
          targetType:"reading-state",targetId:operationId,message:"Reading activity was reset. Follows and saved titles were preserved.",metadata:before});
        return receipt;
      });
    },
    setSetting: (key,value,options = {}) => key.startsWith(BOOKMARKS)
      ? guard(options.readingGeneration, () => store.setSetting(key,value)) : store.setSetting(key,value)
  };
  for (const name of WRITES) wrapped[name] = payload => guard(payload?.readingGeneration, () => store[name](payload));
  return wrapped;
};
