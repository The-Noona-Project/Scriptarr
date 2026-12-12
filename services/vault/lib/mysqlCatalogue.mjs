/** @file Page-scoped MySQL catalogue reads, independent of full title/chapter hydration. */
const ids = value => [...new Set((Array.isArray(value) ? value : String(value || "").split(",")).map(String).map(v => v.trim()).filter(Boolean))].slice(0, 100);
const parse = value => typeof value === "string" ? JSON.parse(value) : value || [];
const date = value => value ? new Date(value).toISOString() : null;
const columns = `title_id,title,media_type,library_type_label,library_type_slug,status_name,latest_chapter,
  cover_accent,summary,release_label,chapter_count,chapters_downloaded,author_name,tags_json,aliases_json,
  metadata_provider,metadata_matched_at,source_url,cover_url,quality_status,clean_chapter_count,
  partial_chapter_count,missing_content_count,quality_summary,ingest_status,ingested_chapter_count,ingest_error,updated_at`;

/** Translate lightweight SQL metadata and optional page-local statistics without truncating search evidence.
 * @param {object} row SQL row.
 * @returns {object} Internal title candidate.
 */
export const catalogueCandidate = row => {
  const count = Number(row.current_chapter_rows || 0);
  const ready = Number(row.current_ready_chapter_count || 0);
  return {id: row.title_id, title: row.title, mediaType: row.media_type, libraryTypeLabel: row.library_type_label,
    libraryTypeSlug: row.library_type_slug, status: row.status_name, latestChapter: row.latest_chapter,
    coverAccent: row.cover_accent, summary: row.summary, releaseLabel: row.release_label,
    chapterCount: row.chapter_count, chaptersDownloaded: row.chapters_downloaded, author: row.author_name,
    tags: parse(row.tags_json), aliases: parse(row.aliases_json), metadataProvider: row.metadata_provider,
    metadataMatchedAt: date(row.metadata_matched_at), sourceUrl: row.source_url, coverUrl: row.cover_url,
    qualityStatus: row.quality_status, cleanChapterCount: row.clean_chapter_count,
    partialChapterCount: row.partial_chapter_count, missingContentCount: row.missing_content_count,
    qualitySummary: row.quality_summary, updatedAt: date(row.updated_at),
    ingestStatus: count ? Number(row.current_failed_chapter_count) > 0 ? "failed"
      : Number(row.current_running_chapter_count) > 0 ? "running" : ready >= count ? "ready" : "pending" : row.ingest_status,
    ingestedChapterCount: count ? ready : row.ingested_chapter_count,
    ingestError: row.current_ingest_error || row.ingest_error || ""};
};

/** Build bounded catalog operations using the shared canonical projection rules.
 * @param {{pool: object, buildPage: Function, catalogKey: Function}} options SQL and canonical helpers.
 * @returns {{list: Function, resolveIds: Function}} Catalogue operations.
 */
export const createMysqlCatalogue = ({pool, buildPage, catalogKey}) => {
  const resolveIds = async requested => {
    const original = ids(requested), current = [...original], seen = original.map(() => new Set());
    for (let guard = 0; guard < 5 && current.length; guard++) {
      const pending = [...new Set(current.filter((id, i) => !seen[i].has(id)))];
      if (!pending.length) break;
      const placeholders = pending.map(() => "?").join(",");
      const [rows] = await pool.query(`SELECT t.title_id AS requested_id,t.title_id AS existing_id,NULL AS canonical_title_id
        FROM raven_titles t WHERE t.title_id IN (${placeholders}) UNION ALL
        SELECT a.alias_title_id AS requested_id,NULL AS existing_id,a.canonical_title_id
        FROM raven_title_aliases a WHERE a.alias_title_id IN (${placeholders})`, [...pending, ...pending]);
      const existing = new Set(rows.filter(r => r.existing_id).map(r => r.requested_id));
      const aliases = new Map(rows.filter(r => r.canonical_title_id).map(r => [r.requested_id, r.canonical_title_id]));
      let changed = false;
      current.forEach((id, i) => {
        if (seen[i].has(id)) return;
        seen[i].add(id);
        if (!existing.has(id) && aliases.get(id) && aliases.get(id) !== id) {current[i] = aliases.get(id); changed = true;}
      });
      if (!changed) break;
    }
    return current;
  };
  const statistics = async requested => {
    if (!requested.length) return new Map();
    const placeholders = requested.map(() => "?").join(",");
    const [rows] = await pool.query(`SELECT title_id,COUNT(*) AS current_chapter_rows,
      SUM(CASE WHEN ingest_status='ready' AND (LOWER(COALESCE(ingest_revision,'')) LIKE 'avif-%'
        OR (LOWER(COALESCE(ingest_revision,'')) REGEXP '^webp-[a-f0-9]{16}$'
          AND JSON_EXTRACT(ingest_segments_json,'$.segmentsReady')=TRUE
          AND CAST(JSON_UNQUOTE(JSON_EXTRACT(ingest_segments_json,'$.sourcePageCount')) AS UNSIGNED)=page_count
          AND ingested_page_count=page_count AND page_count>0
          AND CAST(JSON_UNQUOTE(JSON_EXTRACT(ingest_segments_json,'$.expectedSegmentCount')) AS UNSIGNED)>=page_count
          AND JSON_EXTRACT(ingest_segments_json,'$.ingestedSegmentCount')=JSON_EXTRACT(ingest_segments_json,'$.expectedSegmentCount')))
        THEN 1 ELSE 0 END) AS current_ready_chapter_count,
      SUM(ingest_status='failed') AS current_failed_chapter_count,
      SUM(ingest_status='running') AS current_running_chapter_count
      FROM raven_chapters WHERE title_id IN (${placeholders}) GROUP BY title_id`, requested);
    const result = new Map(rows.map(r => [r.title_id, r]));
    const failed = rows.filter(r => Number(r.current_failed_chapter_count) > 0).map(r => r.title_id);
    if (failed.length) {
      const [errors] = await pool.query(`SELECT title_id,ingest_error FROM raven_chapters
        WHERE title_id IN (${failed.map(() => "?").join(",")}) AND ingest_status='failed' AND COALESCE(ingest_error,'')<>''
        ORDER BY updated_at DESC,chapter_id ASC`, failed);
      for (const error of errors) if (!result.get(error.title_id).current_ingest_error) result.get(error.title_id).current_ingest_error = error.ingest_error;
    }
    return result;
  };
  return {resolveIds, async list(query = {}) {
    if (query.identityOf) {
      const [resolved] = await resolveIds([query.identityOf]);
      const [rows] = await pool.query(`SELECT t.title_id FROM raven_titles t
        JOIN raven_titles requested ON requested.title_id=?
        WHERE t.title_id=requested.title_id OR (t.library_type_slug=requested.library_type_slug
          AND COALESCE(NULLIF(TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(t.title),'[^a-z0-9]+','-')),''),'manga')
            =COALESCE(NULLIF(TRIM(BOTH '-' FROM REGEXP_REPLACE(LOWER(requested.title),'[^a-z0-9]+','-')),''),'manga'))
        ORDER BY t.title ASC,t.title_id ASC LIMIT 101`, [resolved]);
      if (rows.length > 100) throw new Error("Title identity has too many candidates.");
      return {candidateIds: rows.map(row => row.title_id)};
    }
    const exact = ids(query.ids), resolved = exact.length ? [...new Set(await resolveIds(exact))] : [];
    const [rows] = await pool.query(`SELECT ${columns} FROM raven_titles${resolved.length ? ` WHERE title_id IN (${resolved.map(() => "?").join(",")})` : ""}`, resolved);
    const groups = new Map();
    for (const row of rows) {
      const key = catalogKey(catalogueCandidate(row)) || row.title_id;
      groups.set(key, [...(groups.get(key) || []), row.title_id]);
    }
    // Only duplicate candidates need live stats before canonical selection; unique off-page titles do not.
    const duplicateIds = [...groups.values()].filter(group => group.length > 1).flat();
    const stats = await statistics(duplicateIds);
    const candidates = rows.map(row => catalogueCandidate({...row, ...stats.get(row.title_id)}));
    const page = buildPage(candidates, {...query, ids: resolved.length ? resolved : exact});
    const pageStats = await statistics(page.titles.map(t => t.id).filter(id => !stats.has(id)));
    const byId = new Map(rows.map(row => [row.title_id, row]));
    const hydrated = buildPage(page.titles.map(t => catalogueCandidate({...byId.get(t.id), ...stats.get(t.id), ...pageStats.get(t.id)})),
      {ids: page.titles.map(t => t.id), pageSize: 100});
    const cards = new Map(hydrated.titles.map(t => [t.id, t]));
    return {...page, titles: page.titles.map(t => cards.get(t.id) || t)};
  }};
};
