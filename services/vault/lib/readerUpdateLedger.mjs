/** @file Durable, first-readiness chapter observations, independent of Discord and reading history. */
import {hasAllRavenSegments} from "./ravenIngestSegments.mjs";

/** Accept complete logical pages, including legacy AVIF and every WebP segment. */
export const readerChapterReady = chapter => chapter?.available !== false && chapter.ingestStatus === "ready"
  && Number(chapter.pageCount) > 0 && Number(chapter.ingestedPageCount) >= Number(chapter.pageCount)
  && (/^webp-[a-f0-9]{16}$/.test(chapter.ingestRevision || "") || String(chapter.ingestRevision || "").startsWith("avif-")) && hasAllRavenSegments(chapter);

/** Persist one observation using the catalogue publisher's existing transaction and title lock. */
export const recordMysqlReaderChapter = async (connection, titleId, chapter, baseline = false) => {
  if (!readerChapterReady(chapter)) return;
  await connection.query(`INSERT IGNORE INTO reader_ready_chapters
    (title_id,chapter_id,label_text,chapter_number,baseline,ready_at) VALUES (?,?,?,?,?,CURRENT_TIMESTAMP(3))`,
  [titleId,chapter.id,String(chapter.label || "").replace(/\s+Last Read\b.*$/i,""),chapter.chapterNumber || "",baseline ? 1 : 0]);
};

/** Record only the first valid publication, never an encoder rebuild or metadata edit. */
export const recordMemoryReaderChapter = (state,titleId,chapter,baseline = false) => {
  if (!readerChapterReady(chapter)) return;
  const ledger = state.readerLedger ||= new Map(), key = JSON.stringify([titleId,chapter.id]);
  if (!ledger.has(key)) ledger.set(key,{sequence:ledger.size + 1,titleId,chapterId:chapter.id,
    label:String(chapter.label || "").replace(/\s+Last Read\b.*$/i,""),chapterNumber:chapter.chapterNumber || "",baseline,readyAt:new Date().toISOString()});
};

/** Create additive ledger tables; baseline existing chapters exactly once, in bounded batches. */
export const initReaderUpdateLedger = async (pool,toChapter) => {
  await pool.query(`CREATE TABLE IF NOT EXISTS reader_ready_chapters (
    sequence_id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,title_id VARCHAR(191) NOT NULL,chapter_id VARCHAR(191) NOT NULL,
    label_text VARCHAR(1024) NOT NULL,chapter_number VARCHAR(100) NOT NULL,baseline BOOLEAN NOT NULL DEFAULT FALSE,
    ready_at DATETIME(3) NOT NULL,UNIQUE KEY reader_chapter_identity(title_id,chapter_id),KEY reader_title_sequence(title_id,sequence_id))
    ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  await pool.query(`CREATE TABLE IF NOT EXISTS reader_update_seen (
    discord_user_id VARCHAR(64) NOT NULL,title_id VARCHAR(191) NOT NULL,sequence_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY(discord_user_id,title_id)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`);
  const initialized=(await pool.query("SELECT setting_key FROM settings WHERE setting_key='reader.updates.baseline.v1'"))[0].length;
  if(initialized)return;
  let afterTitle = "",afterChapter = "";
  for (;;) {
    const [rows] = await pool.query(`SELECT * FROM raven_chapters WHERE title_id>? OR (title_id=? AND chapter_id>?)
      ORDER BY title_id,chapter_id LIMIT 200`,[afterTitle,afterTitle,afterChapter]);
    if (!rows.length) break;
    await pool.transaction(async connection => {
      for (const row of rows) await recordMysqlReaderChapter(connection,row.title_id,toChapter(row),true);
    });
    const last=rows.at(-1); afterTitle=last.title_id; afterChapter=last.chapter_id;
  }
  await pool.query(`INSERT IGNORE INTO reader_update_seen(discord_user_id,title_id,sequence_id)
    SELECT SUBSTRING(s.setting_key,16),j.titleId,COALESCE(MAX(l.sequence_id),0)
    FROM settings s JOIN JSON_TABLE(s.setting_value,'$[*]' COLUMNS(titleId VARCHAR(191) PATH '$.titleId')) j
    LEFT JOIN reader_ready_chapters l ON l.title_id=j.titleId COLLATE utf8mb4_unicode_ci AND l.baseline=TRUE
    WHERE s.setting_key LIKE 'moon.following.%' AND JSON_TYPE(s.setting_value)='ARRAY' AND j.titleId IS NOT NULL AND j.titleId<>'' GROUP BY s.setting_key,j.titleId`);
  await pool.query("INSERT IGNORE INTO settings(setting_key,setting_value,updated_at) VALUES ('reader.updates.baseline.v1','true',NOW())");
};
