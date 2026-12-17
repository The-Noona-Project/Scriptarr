/** Bounded profile queries scoped to the authenticated account. Dates use the storage UTC calendar. */
export async function profileActivity({pool, store}, user, query = {}, now = Date.now()) {
  const days = [7, 30, 0].includes(Number(query.days)) ? Number(query.days) : 7;
  const page = Math.max(1, Math.min(100000, parseInt(query.page, 10) || 1)),
    offset = (page - 1) * 20;
  const since = days ? new Date(now - (days - 1) * 86400000).toISOString().slice(0, 10) : "1000-01-01";
  let entries, counts, bars;
  if (pool) {
    const args = [user, since];
    const [[summary], [series], [rows]] = await Promise.all([
      pool.query(
        "SELECT COUNT(*) chapters, COUNT(DISTINCT media_id) titles, COUNT(DISTINCT DATE(read_at)) activeDays FROM media_chapter_reads WHERE discord_user_id=? AND read_at>=?",
        args,
      ),
      pool.query(
        "SELECT DATE_FORMAT(read_at, '%Y-%m-%d') dayKey, COUNT(*) chapters FROM media_chapter_reads WHERE discord_user_id=? AND read_at>=? GROUP BY dayKey ORDER BY dayKey DESC LIMIT 30",
        args,
      ),
      pool.query(
        "SELECT r.media_id mediaId,r.chapter_id chapterId,r.read_at readAt,c.label_name label FROM media_chapter_reads r LEFT JOIN raven_chapters c ON c.title_id=r.media_id AND c.chapter_id=r.chapter_id WHERE r.discord_user_id=? AND r.read_at>=? ORDER BY r.read_at DESC,r.media_id,r.chapter_id LIMIT 20 OFFSET ?",
        [...args, offset],
      ),
    ]);
    entries = rows;
    counts = summary[0];
    bars = Object.fromEntries(series.map((x) => [x.dayKey, Number(x.chapters)]));
  } else {
    const reads = (await store.getReadStateByUser(user)).chapterReads
      .filter((x) => x.readAt >= since)
      .sort((a, b) => b.readAt.localeCompare(a.readAt));
    bars = {};
    for (const x of reads) {
      const k = x.readAt.slice(0, 10);
      bars[k] = (bars[k] || 0) + 1;
    }
    counts = {
      chapters: reads.length,
      titles: new Set(reads.map((x) => x.mediaId)).size,
      activeDays: Object.keys(bars).length,
    };
    entries = reads.slice(offset, offset + 20).map(({mediaId, chapterId, readAt}) => ({mediaId, chapterId, readAt}));
  }
  const series = Array.from({length: days || 30}, (_, i) => {
    const date = new Date(now - ((days || 30) - 1 - i) * 86400000).toISOString().slice(0, 10);
    return {date, count: bars[date] || 0};
  });
  return {page, days, counts, entries, series};
}
