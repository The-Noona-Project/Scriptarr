/** @file User-scoped request participation and independent update acknowledgement storage. */
import {randomUUID,createHash} from "node:crypto";
import {readerChapterReady,recordMysqlReaderChapter} from "./readerUpdateLedger.mjs";

const list=value=>Array.isArray(value)?value:[];
const text=value=>String(value ?? "").trim();
const parse=value=>typeof value==="string"?JSON.parse(value):value;
const fail=(status,message)=>Object.assign(new Error(message),{status});
const tab=status=>status==="completed"?"completed":["denied","blocked","expired","cancelled"].includes(status)?"closed":"active";
const page=query=>({offset:Math.max(0,Number.parseInt(query.cursor,10)||0),size:Math.min(50,Math.max(1,Number.parseInt(query.pageSize,10)||20))});
const participant=(request,user)=>list(request.details?.waitlist).find(row=>row.discordUserId===user);
const readySql=`c.ingest_status='ready' AND c.is_available=1 AND c.page_count>0 AND c.ingested_page_count>=c.page_count
  AND (c.ingest_revision LIKE 'avif-%' OR (c.ingest_revision REGEXP '^webp-[a-f0-9]{16}$'
  AND JSON_EXTRACT(c.ingest_segments_json,'$.segmentsReady')=TRUE
  AND JSON_EXTRACT(c.ingest_segments_json,'$.sourcePageCount')=c.page_count
  AND JSON_EXTRACT(c.ingest_segments_json,'$.ingestedSegmentCount')=JSON_EXTRACT(c.ingest_segments_json,'$.expectedSegmentCount')
  AND JSON_EXTRACT(c.ingest_segments_json,'$.expectedSegmentCount')>=c.page_count))`;

/** Extend the store without changing legacy request or notification contracts.
 * @param {object} store Base authoritative store.
 * @param {{pool?:object,state?:object,toRequest?:Function}} options Driver dependencies.
 * @returns {object} Store with user-facing tracking operations.
 */
export const withReaderTracking = (store,{pool,state,toRequest}={}) => {
  let queue=Promise.resolve();
  const atomic=work=>pool?pool.transaction(work):(() => {const next=queue.catch(()=>{}).then(work);queue=next;return next;})();
  const lockUser=async user=>{if(pool){const [rows]=await pool.query("SELECT discord_user_id FROM users WHERE discord_user_id=? FOR UPDATE",[user]);if(!rows.length)throw fail(403,"Reader account not found.");}};
  const seenKey=(user,id)=>JSON.stringify([user,id]);
  const memorySeen=()=>state.readerSeen ||= new Map();
  const maxSequence=async id=>pool?Number((await pool.query("SELECT COALESCE(MAX(sequence_id),0) AS seq FROM reader_ready_chapters WHERE title_id=?",[id]))[0][0].seq):Math.max(0,...[...(state.readerLedger||new Map()).values()].filter(r=>r.titleId===id).map(r=>r.sequence));
  const api={...store,
    async reconcileReaderLedger() {
      if(!pool)return {recorded:0};
      return pool.transaction(async connection=>{
        const [rows]=await connection.query(`SELECT c.* FROM raven_chapters c LEFT JOIN reader_ready_chapters l
          ON c.title_id COLLATE utf8mb4_unicode_ci=l.title_id AND c.chapter_id COLLATE utf8mb4_unicode_ci=l.chapter_id
          WHERE l.chapter_id IS NULL AND ${readySql} ORDER BY c.title_id,c.chapter_id LIMIT 200`);
        for(const row of rows){
          await connection.query("SELECT title_id FROM raven_titles WHERE title_id=? FOR UPDATE",[row.title_id]);
          const [current]=await connection.query("SELECT * FROM raven_chapters WHERE title_id=? AND chapter_id=? FOR UPDATE",[row.title_id,row.chapter_id]);
          if(!current.length)continue;const c=current[0],segments=parse(c.ingest_segments_json)||{};
          await recordMysqlReaderChapter(connection,c.title_id,{id:c.chapter_id,label:c.label_name,chapterNumber:c.chapter_number,
            pageCount:c.page_count,ingestedPageCount:c.ingested_page_count,available:Boolean(c.is_available),ingestStatus:c.ingest_status,ingestRevision:c.ingest_revision,...segments});
        }
        return {recorded:rows.length};
      });
    },
    async readerRequestTasks(ids) {
      if(!Array.isArray(ids)||ids.length>50)throw fail(400,"At most 50 task identities are allowed.");
      if(!ids.length)return [];
      if(!pool)return ids.map(id=>state.ravenDownloadTasks.get(id)).filter(Boolean).map(t=>({taskId:t.taskId,titleId:t.titleId,status:t.status,percent:t.percent,
        details:{stage:t.stage||t.details?.stage,phase:t.details?.pipeline?.phase,
          downloadedAt:t.details?.pipeline?.downloadCompletedAt,convertingAt:t.details?.pipeline?.conversionAdmittedAt,
          verifiedDownloads:t.details?.verifiedDownloads,converted:t.details?.ingestCompletedChapters,
          failureCode:t.details?.failureCode,repairChapter:t.details?.imageRepair?.chapterNumber,expectedChapterCount:list(t.details?.selectedDownload?.expectedChapters).length}}));
      const [rows]=await pool.query(`SELECT task_id,title_id,status_name,percent_value,
        JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.stage')) AS stage,
        JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.pipeline.phase')) AS phase,
        JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.pipeline.downloadCompletedAt')) AS downloaded_at,
        JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.pipeline.conversionAdmittedAt')) AS converting_at,
        JSON_EXTRACT(details_json,'$.verifiedDownloads') AS downloaded,
        JSON_EXTRACT(details_json,'$.ingestCompletedChapters') AS converted,
        JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.failureCode')) AS failure_code,
        JSON_UNQUOTE(JSON_EXTRACT(details_json,'$.imageRepair.chapterNumber')) AS repair_chapter,
        JSON_LENGTH(JSON_EXTRACT(details_json,'$.selectedDownload.expectedChapters')) AS planned_chapters
        FROM raven_download_tasks WHERE task_id IN (${ids.map(()=>"?").join(",")})`,ids);
      return rows.map(r=>({taskId:r.task_id,titleId:r.title_id,status:r.status_name,percent:Number(r.percent_value),details:{stage:r.stage,phase:r.phase,
        downloadedAt:r.downloaded_at,convertingAt:r.converting_at,verifiedDownloads:r.downloaded,converted:r.converted,
        failureCode:r.failure_code,repairChapter:r.repair_chapter,expectedChapterCount:Number(r.planned_chapters||0)}}));
    },
    async readerShelf(user,query={}) {
      const {offset,size}=page(query),saved=query.tab==="saved",key=`moon.${saved?"savedTitles":"following"}.${user}`;
      if(!pool){
        let rows=list((await store.getSetting(key))?.value).map(e=>({...e,current:state.ravenTitles.get(e.titleId)}));
        const updates=query.tab==="updates"?await api.readerUpdates(user,rows.map(e=>e.titleId).slice(0,100)):[];
        rows=rows.filter(e=>(query.tab!=="updates"||updates.some(u=>u.titleId===e.titleId))&&(!query.q||String(e.current?.title||e.title).toLowerCase().includes(text(query.q).toLowerCase()))&&(!query.type||String(e.current?.libraryTypeSlug||e.libraryTypeSlug||e.mediaType).toLowerCase()===query.type));
        rows.sort((a,b)=>query.sort==="title"?String(a.current?.title||a.title).localeCompare(String(b.current?.title||b.title)):String(b.current?.updatedAt||b.savedAt).localeCompare(String(a.current?.updatedAt||a.savedAt)));
        return {entries:rows.slice(offset,offset+size).map(({current,...e})=>e),pageInfo:{hasMore:offset+size<rows.length,nextCursor:String(offset+size),total:rows.length}};
      }
      const source=`settings s JOIN JSON_TABLE(s.setting_value,'$[*]' COLUMNS(titleId VARCHAR(191) PATH '$.titleId',title VARCHAR(1024) PATH '$.title',libraryTypeSlug VARCHAR(30) PATH '$.libraryTypeSlug',mediaType VARCHAR(30) PATH '$.mediaType')) j
        LEFT JOIN raven_titles t ON t.title_id=j.titleId COLLATE utf8mb4_unicode_ci`;
      const conditions=["s.setting_key=?"],params=[key];
      if(query.q){conditions.push("LOWER(COALESCE(t.title,j.title COLLATE utf8mb4_unicode_ci)) LIKE ?");params.push(`%${text(query.q).toLowerCase().replace(/[\\%_]/g,"\\$&")}%`);}
      if(query.type){conditions.push("LOWER(COALESCE(t.library_type_slug,j.libraryTypeSlug COLLATE utf8mb4_unicode_ci,j.mediaType COLLATE utf8mb4_unicode_ci))=?");params.push(query.type);}
      if(query.tab==="updates"){
        conditions.push(`EXISTS(SELECT 1 FROM reader_ready_chapters l JOIN reader_update_seen seen ON seen.title_id=l.title_id AND seen.discord_user_id=?
          JOIN raven_chapters c ON c.title_id COLLATE utf8mb4_unicode_ci=l.title_id AND c.chapter_id COLLATE utf8mb4_unicode_ci=l.chapter_id WHERE l.title_id=j.titleId COLLATE utf8mb4_unicode_ci AND l.sequence_id>seen.sequence_id AND l.baseline=FALSE
          AND ${readySql})`);params.push(user);
      }
      const where=conditions.join(" AND "),[totals]=await pool.query(`SELECT COUNT(*) AS total FROM ${source} WHERE ${where}`,params);
      const order=query.sort==="title"?"COALESCE(t.title,j.title COLLATE utf8mb4_unicode_ci),j.titleId":query.tab==="updates"?"(SELECT MAX(sequence_id) FROM reader_ready_chapters recent WHERE recent.title_id=j.titleId COLLATE utf8mb4_unicode_ci) DESC,j.titleId":"t.updated_at DESC,j.titleId";
      const [rows]=await pool.query(`SELECT j.titleId,COALESCE(t.title,j.title COLLATE utf8mb4_unicode_ci) AS title,COALESCE(t.library_type_slug,j.libraryTypeSlug COLLATE utf8mb4_unicode_ci,j.mediaType COLLATE utf8mb4_unicode_ci) AS libraryTypeSlug FROM ${source} WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`,[...params,size,offset]);
      const total=Number(totals[0].total);return {entries:rows,pageInfo:{hasMore:offset+size<total,nextCursor:String(offset+size),total}};
    },
    async listReaderRequests(user,query={}) {
      const {offset,size}=page(query),whereTab=["active","completed","closed"].includes(query.tab)?query.tab:"active";
      if(!pool){
        const rows=[...state.requests.values()].filter(r=>(r.requestedBy===user || participant(r,user))
          && (!query.q || r.title.toLowerCase().includes(text(query.q).toLowerCase())) && (!query.type || r.requestType.toLowerCase()===query.type.toLowerCase()));
        const counts=Object.fromEntries(["active","completed","closed"].map(t=>[t,rows.filter(r=>tab(r.status)===t).length]));
        const selected=rows.filter(r=>tab(r.status)===whereTab).sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)) || Number(b.id)-Number(a.id));
        return {requests:structuredClone(selected.slice(offset,offset+size)),tabs:counts,pageInfo:{hasMore:offset+size<selected.length,nextCursor:String(offset+size),total:selected.length}};
      }
      const where=["(requested_by=? OR JSON_CONTAINS(COALESCE(JSON_EXTRACT(request_details_json,'$.waitlist'),JSON_ARRAY()),JSON_OBJECT('discordUserId',?)))"],params=[user,user];
      if(query.q){where.push("title LIKE ?");params.push(`%${text(query.q).replace(/[\\%_]/g,"\\$&")}%`);}
      if(query.type){where.push("LOWER(request_type)=?");params.push(text(query.type).toLowerCase());}
      const [grouped]=await pool.query(`SELECT status_name,COUNT(*) AS n FROM requests WHERE ${where.join(" AND ")} GROUP BY status_name`,params);
      const counts={active:0,completed:0,closed:0};for(const r of grouped)counts[tab(r.status_name)]+=Number(r.n);
      const statusSql=whereTab==="active"?"status_name NOT IN ('completed','denied','blocked','expired','cancelled')":whereTab==="completed"?"status_name='completed'":"status_name IN ('denied','blocked','expired','cancelled')";
      const [rows]=await pool.query(`SELECT * FROM requests WHERE ${where.join(" AND ")} AND ${statusSql} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,[...params,size,offset]);
      return {requests:rows.map(toRequest),tabs:counts,pageInfo:{hasMore:offset+size<counts[whereTab],nextCursor:String(offset+size),total:counts[whereTab]}};
    },
    async readerRequestAction(user,id,body={}) {
      return atomic(async()=>{
        await lockUser(user);
        const receiptKey=body.requestId?`reader.request.${createHash("sha256").update(JSON.stringify([user,body.requestId])).digest("hex")}`:"";
        const fingerprint=JSON.stringify([String(id),body.action,body.followWhenReady]);
        if(receiptKey){
          const old=(await store.getSetting(receiptKey))?.value;
          if(old){if(old.fingerprint!==fingerprint)throw fail(409,"This action identity has different options.");return old.request;}
        }
        if(pool)await pool.query("SELECT id FROM requests WHERE id=? FOR UPDATE",[id]);
        const request=await store.getRequest(id);if(!request)throw fail(404,"Request not found.");
        const owner=request.requestedBy===user,existing=participant(request,user),details=request.details||{};
        const preferences={...(owner?details.readerPreferences:existing?.preferences)||{}};
        if(!["track","untrack","preferences"].includes(body.action))throw fail(400,"Unknown request action.");
        if(body.action==="untrack" && owner)throw fail(409,"Use the request cancellation control for your own request.");
        if(body.action==="preferences" && !owner && !existing)throw fail(403,"Track this request first.");
        if(body.followWhenReady!==undefined && typeof body.followWhenReady!=="boolean")throw fail(400,"followWhenReady must be a Boolean.");
        let waitlist=list(details.waitlist);
        if(body.action==="untrack")waitlist=waitlist.filter(r=>r.discordUserId!==user);
        else {
          if(!preferences.generation)preferences.generation=randomUUID();
          if(body.followWhenReady!==undefined)preferences.followWhenReady=body.followWhenReady;
          else if(body.action==="track" && !existing)preferences.followWhenReady=true;
          if(!owner)waitlist=[...waitlist.filter(r=>r.discordUserId!==user),{...existing,discordUserId:user,source:"moon",attachedAt:existing?.attachedAt||new Date().toISOString(),preferences}];
        }
        const updated=await store.updateRequest(id,{details:{...details,waitlist,...(owner?{readerPreferences:preferences}:{})},expectedRevision:request.revision,appendStatusEvent:false});
        if(receiptKey)await store.setSetting(receiptKey,{fingerprint,request:updated});
        return updated;
      });
    },
    async listAutoFollowRequests({cursor=0,pageSize=25}={}) {
      if(!pool)return [...state.requests.values()].filter(r=>r.status==="completed").filter(r=>r.details?.readerPreferences?.followWhenReady || list(r.details?.waitlist).some(p=>p.preferences?.followWhenReady)).sort((a,b)=>Number(a.id)-Number(b.id)).filter(r=>Number(r.id)>Number(cursor)).slice(0,pageSize);
      const [rows]=await pool.query(`SELECT * FROM requests WHERE status_name='completed' AND id>?
        AND (JSON_EXTRACT(request_details_json,'$.readerPreferences.followWhenReady')=TRUE
          OR JSON_SEARCH(request_details_json,'one','moon',NULL,'$.waitlist[*].source') IS NOT NULL)
        ORDER BY id LIMIT ?`,[Number(cursor)||0,Math.min(50,pageSize)]);
      return rows.map(toRequest);
    },
    async ensureReaderSeen(user,id,{reset=false}={}) {
      return atomic(async()=>{
        if(pool)await pool.query("SELECT title_id FROM raven_titles WHERE title_id=? FOR UPDATE",[id]);
        const sequence=await maxSequence(id);
        if(pool)await pool.query(`INSERT INTO reader_update_seen(discord_user_id,title_id,sequence_id) VALUES (?,?,?)
          ON DUPLICATE KEY UPDATE sequence_id=${reset?"GREATEST(sequence_id,VALUES(sequence_id))":"sequence_id"}`,[user,id,sequence]);
        else if(reset || !memorySeen().has(seenKey(user,id)))memorySeen().set(seenKey(user,id),sequence);
        return {titleId:id,sequence};
      });
    },
    async readerUpdates(user,ids) {
      if(!Array.isArray(ids)||ids.length>100)throw fail(400,"At most 100 titles are allowed.");
      if(!ids.length)return [];
      if(!pool){
        const all=[...(state.readerLedger||new Map()).values()].filter(r=>ids.includes(r.titleId)&&!r.baseline&&r.sequence>(memorySeen().get(seenKey(user,r.titleId))??Infinity)
          &&readerChapterReady(state.ravenChapters.get(r.titleId)?.get(r.chapterId)));
        return ids.flatMap(id=>{const rows=all.filter(r=>r.titleId===id).sort((a,b)=>String(a.chapterNumber).localeCompare(String(b.chapterNumber),"en",{numeric:true}));
          return rows.slice(0,50).map(r=>({...structuredClone(r),totalCount:rows.length,lastChapterLabel:rows.at(-1)?.label,snapshotSequence:Math.max(...rows.map(e=>e.sequence))}));});
      }
      const [rows]=await pool.query(`SELECT ranked.* FROM (SELECT l.*,COUNT(*) OVER(PARTITION BY l.title_id) AS total_count,
        MAX(l.sequence_id) OVER(PARTITION BY l.title_id) AS snapshot_sequence,
        LAST_VALUE(l.label_text) OVER(PARTITION BY l.title_id ORDER BY CAST(NULLIF(l.chapter_number,'') AS DECIMAL(15,4)),l.chapter_id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS last_label,
        ROW_NUMBER() OVER(PARTITION BY l.title_id ORDER BY CAST(NULLIF(l.chapter_number,'') AS DECIMAL(15,4)),l.chapter_id) AS chapter_rank
        FROM reader_ready_chapters l
        JOIN reader_update_seen s ON s.title_id=l.title_id AND s.discord_user_id=? AND l.sequence_id>s.sequence_id
        JOIN raven_chapters c ON c.title_id COLLATE utf8mb4_unicode_ci=l.title_id AND c.chapter_id COLLATE utf8mb4_unicode_ci=l.chapter_id
        WHERE l.title_id IN (${ids.map(()=>"?").join(",")}) AND l.baseline=FALSE AND ${readySql}) ranked
        WHERE chapter_rank<=50 ORDER BY title_id,chapter_rank`,[user,...ids]);
      return rows.map(r=>({sequence:Number(r.sequence_id),titleId:r.title_id,chapterId:r.chapter_id,label:r.label_text,chapterNumber:r.chapter_number,readyAt:new Date(r.ready_at).toISOString(),totalCount:Number(r.total_count),snapshotSequence:Number(r.snapshot_sequence),lastChapterLabel:r.last_label}));
    },
    async markReaderUpdatesSeen(user,snapshots) {
      if(!Array.isArray(snapshots)||snapshots.length>100)throw fail(400,"A bounded update snapshot is required.");
      return atomic(async()=>{
        for(const row of snapshots){
          if(!/^[\w-]{1,150}$/.test(row.titleId||"")||!Number.isSafeInteger(row.sequence)||row.sequence<0)throw fail(400,"Invalid update snapshot.");
          if(row.sequence>await maxSequence(row.titleId))throw fail(409,"The update snapshot is not available.");
        }
        for(const row of [...snapshots].sort((a,b)=>String(a.titleId).localeCompare(String(b.titleId)))){
          if(!/^[\w-]{1,150}$/.test(row.titleId||"")||!Number.isSafeInteger(row.sequence)||row.sequence<0)throw fail(400,"Invalid update snapshot.");
          if(pool)await pool.query("SELECT title_id FROM raven_titles WHERE title_id=? FOR UPDATE",[row.titleId]);
          if(row.sequence>await maxSequence(row.titleId))throw fail(409,"The update snapshot is not available.");
          if(pool)await pool.query(`UPDATE reader_update_seen SET sequence_id=GREATEST(sequence_id,?) WHERE discord_user_id=? AND title_id=?`,[row.sequence,user,row.titleId]);
          else if(memorySeen().has(seenKey(user,row.titleId)))memorySeen().set(seenKey(user,row.titleId),Math.max(memorySeen().get(seenKey(user,row.titleId)),row.sequence));
        }
        return {ok:true};
      });
    }
  };
  return api;
};
