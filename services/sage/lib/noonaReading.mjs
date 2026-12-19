/** @file Noona's own reading journal. No reader progress writes, prompts or image retention. */
import {createHash, randomUUID} from "node:crypto";
import {publicCard} from "./aiKnowledge.mjs";
import {hasReadyReaderRevision} from "./readerVariants.mjs";

const norm = (x) =>
  String(x || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
/** Require an eligible, published title with at least one readable chapter. */
export const usable = (t) => publicCard(t) && t.ingestStatus === "ready" && t.ingestedChapterCount > 0;
const ready = (c) =>
  c.available &&
  c.qualityStatus === "clean" &&
  c.ingestStatus === "ready" &&
  c.ingestRevision?.startsWith("webp-") &&
  hasReadyReaderRevision(c);
const hash = (s) => createHash("sha256").update(s).digest("hex").slice(0, 32);
/** Bind journal notes to the exact library edition, chapter and WebP revision. */
export const identity = (id, c) => "noona-book-" + hash(JSON.stringify([id, c.id, c.ingestRevision]));
const safe = (x) =>
  String(x || "")
    .replace(/https?:\S+|[<>@|\x00-\x1f]/gi, " ")
    .trim()
    .slice(0, 450);

/** Match the canonical title or an alias after standard catalogue normalization. */
export const matchesReadingTitle = (book, query) =>
  [book.title, ...(Array.isArray(book.aliases) ? book.aliases : [])].some((x) => norm(x) === norm(query));

/** Return only usable titles. Exact aliases may resolve, multiple editions always require clarification. */
export async function findBooks(vault, query, exact = true) {
  if (typeof query !== "string" || !norm(query)) return [];
  const batch = await vault.listRavenTitleCards({q: query.slice(0, 150), pageSize: 25});
  const matches = batch.titles
    .filter(usable)
    .filter((t) => !exact || matchesReadingTitle(t, query));
  return exact && batch.pageInfo?.hasMore ? [] : matches;
}

/** Load ordered chapter metadata, optionally with the caller's verified read flags. */
export async function chaptersFor(vault, id, actor) {
  const rows = [];
  let cursor = "0";
  for (let page = 0; page < 50; page++) {
    const next = await vault.listRavenTitleChapters(id, {
      cursor,
      sort: "number-asc",
      pageSize: 100,
      ...(actor ? {discordUserId: actor} : {}),
    });
    rows.push(...next.chapters);
    if (!next.pageInfo?.hasMore) return rows;
    if (!next.pageInfo.nextCursor || next.pageInfo.nextCursor === cursor) break;
    cursor = next.pageInfo.nextCursor;
  }
  throw new Error("Incomplete chapter list");
}

async function image(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    redirect: "error",
    headers: {Accept: "image/webp"},
  });
  if (!response.ok || response.headers.get("content-type")?.split(";")[0] !== "image/webp") {
    await response.body?.cancel();
    throw new Error("Invalid reader image");
  }
  let size = 0;
  const chunks = [];
  for await (const bytes of response.body) {
    if ((size += bytes.length) > 6000000) throw new Error("Oversize segment");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

// A manual chapter can sample one WebP at a time during ordinary storage contention.
// The latched conversion policy and automatic club reads stay untouched.
function canSample(pool, row, now) {
  if (row.automatic !== false || row.whole || pool.control.guard.reason !== "storage-pressure:core") return false;
  const host = pool.telemetry?.core;
  const m = host?.metrics;
  const fresh = (at) => now - Date.parse(at) >= -5000 && now - Date.parse(at) < 60000;
  const bounded = (value, limit) => Number.isFinite(value) && value >= 0 && value < limit;
  return fresh(host?.receivedAt) && fresh(host?.sampledAt) && m?.arrayDeviceCount > 0 &&
    m.arrayDeviceErrors === 0 && m.availableMemoryBytes >= 8 * 1024 ** 3 &&
    bounded(m.arrayReadAwaitMs, 200) && bounded(m.arrayWriteAwaitMs, 200) &&
    bounded(m.arrayQueueDepth, 16) && !m.readerTimeouts &&
    (m.readerP95Ms == null || bounded(m.readerP95Ms, 500));
}

/** A single coordinator serializes chapter admissions. Only durable, complete revisions are reusable. */
export function readingDesk({vault, knowledge, config, serviceJson, read, change, loadImage = image, clock = Date.now}) {
  const card = async (id) =>
    (await vault.listRavenTitleCards({ids: id, pageSize: 1})).titles.find((t) => t.id === id && usable(t));
  const enqueue = async (t, number, whole = false, automatic = false, watch = null) => {
    const chapters = await chaptersFor(vault, t.id);
    const selected = whole ? chapters : chapters.filter((c) => String(c.chapterNumber) === String(number));
    if (!selected.length || (!whole && selected.length !== 1) || !selected.every(ready)) return false;
    return change((state) => {
      if (state.settings.mode === "off" || !state.settings.reading || (automatic && state.queue.length))
        return false;
      if (state.held.some((x) => selected.some((c) => identity(t.id, c) === x.key))) return false;
      const ids = new Set([...state.queue, ...state.finished].map((x) => x.key));
      const added = selected
        .map((c) => ({
          key: identity(t.id, c),
          title: t.title,
          id: t.id,
          chapter: c.id,
          number: c.chapterNumber,
          revision: c.ingestRevision,
          pages: c.pageCount,
          automatic,
          whole,
        }))
        .filter((x) => !ids.has(x.key));
      if (state.queue.length + added.length > 5000) return false;
      if (watch && !whole && !automatic) {
        const key = identity(t.id, selected[0]);
        state.notices = (state.notices || []).filter(n => n.until > clock());
        if (!state.notices.some(n => n.user === watch.user && n.key === key)) {
          if (state.notices.length >= 500) return false;
          state.notices.push({id: randomUUID(), key, user: watch.user, channel: watch.channel,
            direct: watch.direct, until: clock() + 7 * 86400000});
        }
      }
      // Readers may pass the idle book-club queue without replacing a checkpoint.
      if (!automatic) {
        for (const existing of state.queue) {
          if (selected.some((c) => c.id === existing.chapter) && existing.id === t.id) existing.automatic = false;
        }
      }
      state.queue.push(...added);
      state.queue.sort((a, b) => Number(a.automatic) - Number(b.automatic));
      return true;
    });
  };
  const advance = async (row, problem = "") =>
    change((state) => {
      if (state.queue[0]?.key !== row.key) return;
      state.queue.shift();
      if (problem) state.held.push({...row, problem});
      else
        state.finished = [{...row, at: Date.now()}, ...state.finished.filter((x) => x.key !== row.key)].slice(
          0,
          1000,
        );
    });
  let busy = false, nextAt = 0, activity = "Waiting for a reading slot";
  const step = async () => {
    if (busy || clock() < nextAt) return;
    busy = true;
    let currentKey, limited = false, stage = "capacity";
    try {
      const state = await read(),
        row = state.queue[0];
      activity = "Waiting for the reading worker";
      if (
        !row ||
        (row.automatic && !state.settings.club) ||
        state.settings.mode === "off" ||
        !state.settings.reading ||
        !knowledge.visionAllowed?.()
      )
        return;
      const {payload: pool} = await vault.ravenIngest("GET", "/pool");
      if (!pool?.control || (row.automatic && (pool.activeJobs || pool.queuedJobs))) return;
      limited = !!pool.control.guard?.active;
      if (limited) {
        activity = "Waiting for storage to catch up";
        if (!canSample(pool, row, clock())) return;
        nextAt = clock() + 10000;
      }
      stage = "manifest";
      activity = limited ? "Reading slowly while downloads are busy" : "Reading";
      if (row.automatic) {
        const {payload: tasks} = await serviceJson(config.ravenBaseUrl, "/v1/downloads/tasks", {timeoutMs: 5000});
        if (!(tasks?.tasks || tasks)?.every?.((t) => t.status !== "running")) return;
      }
      // Capacity checks can time out before admission. Only admitted chapters spend a retry.
      currentKey = row.key;
      if (!(await card(row.id))) return advance(row, "Eligibility changed");
      const base = "/v1/reader/" + encodeURIComponent(row.id) + "/" + encodeURIComponent(row.chapter);
      const {ok, payload} = await serviceJson(config.ravenBaseUrl, base, {timeoutMs: 7000});
      if (!ok) throw new Error("Manifest unavailable");
      const {title, chapter, pages} = payload;
      if (
        title?.id !== row.id ||
        chapter?.id !== row.chapter ||
        !ready(chapter) ||
        chapter.ingestRevision !== row.revision ||
        pages?.length !== row.pages
      )
        return advance(row, "Recheck edition or revision");
      const parts = pages.flatMap((p, i) => {
        if (p.index !== i) throw new Error("Page order");
        return p.segments?.length ? p.segments.map((_, segment) => [i, segment]) : [[i, null]];
      });
      if (parts.length !== chapter.expectedSegmentCount) return advance(row, "Incomplete segment manifest");
      const prior = await vault.getJob(row.key);
      const notes = prior?.payload?.notes || [];
      if (notes.length === parts.length && prior?.status === "completed") return advance(row);
      if (notes.length >= parts.length) return advance(row, "Checkpoint mismatch");
      const [index, segment] = parts[notes.length];
      stage = "page";
      const started = clock();
      const bytes = await loadImage(
        config.ravenBaseUrl + base + "/page/" + index + (segment === null ? "" : "?segment=" + segment),
      );
      if (limited && clock() - started > 1000) {
        nextAt = clock() + 60000;
        activity = "Waiting for storage to catch up";
        return;
      }
      stage = "vision";
      const result = await knowledge.vision(bytes);
      const note = typeof result === "string" ? safe(result) : "";
      if (!note || /^(unclear|unreadable)\b/i.test(note)) throw new Error("Unreadable image");
      stage = "checkpoint";
      const live = await read();
      if (
        live.settings.mode === "off" ||
        !live.settings.reading ||
        live.queue[0]?.key !== row.key ||
        !(await card(row.id))
      )
        return;
      const current = await serviceJson(config.ravenBaseUrl, base, {timeoutMs: 7000});
      if (!current.ok) throw Error("Manifest unavailable");
      if (!ready(current.payload?.chapter) || current.payload.chapter.ingestRevision !== row.revision)
        return advance(row, "Edition changed");
      notes.push({page: index + 1, segment, note});
      const complete = notes.length === parts.length;
      await vault.upsertJob(row.key, {
        jobId: row.key,
        kind: "noona-reading",
        ownerService: "scriptarr-sage",
        status: complete ? "completed" : "running",
        payload: {revision: row.revision, notes},
        result: {checked: notes.length, total: parts.length},
      });
      if (complete) await advance(row);
      else
        await change((s) => {
          if (s.queue[0]?.key === row.key)
            Object.assign(s.queue[0], {checked: notes.length, total: parts.length, retries: 0});
        });
    } catch (err) {
      activity = "Waiting to retry a page";
      if (!currentKey || !knowledge.visionAllowed?.()) return;
      if (limited && (["TimeoutError", "AbortError"].includes(err.name) ||
        ["Manifest unavailable", "AI worker unavailable", "Vision unavailable"].includes(err.message))) {
        nextAt = clock() + 60000;
        return;
      }
      await change((s) => {
        const row = s.queue[0];
        if (row && currentKey === row.key && (row.retries = (row.retries || 0) + 1) >= 3) {
          s.held.push({...s.queue.shift(), problem: "Check reading " + stage});
        }
      });
    } finally {
      busy = false;
    }
  };
  const recap = async (t, actor, number) => {
    const chapters = await chaptersFor(vault, t.id, actor);
    const stop = chapters.findIndex((c) => !c.read || !ready(c));
    const allowed = chapters.slice(0, stop === -1 ? chapters.length : stop);
    const c = number ? allowed.find((x) => String(x.chapterNumber) === number) : allowed.at(-1);
    if (!c) return "I can’t verify that you’ve finished that chapter. I’ll keep the plot under wraps.";
    const book = await vault.getJob(identity(t.id, c));
    if (
      book?.status !== "completed" ||
      book.payload?.revision !== c.ingestRevision ||
      book.payload.notes?.length !== c.expectedSegmentCount
    )
      return "I haven’t finished reading chapter " + c.chapterNumber + " yet. Ask me to read it first.";
    const notes = book.payload.notes.filter((n) => !/^blank\b/i.test(n.note));
    if (!notes.length) return "I couldn’t reliably read the dialogue in that chapter.";
    const sample = notes.filter((_, i) => i % Math.max(1, Math.ceil(notes.length / 3)) === 0).slice(0, 3);
    return (
      "**" +
      safe(t.title) +
      " · Chapter " +
      c.chapterNumber +
      "**\n" +
      sample.map((n) => "Page " + n.page + " · " + safe(n.note)).join("\n")
    );
  };
  return {step, enqueue, recap, card, activity: () => activity};
}
