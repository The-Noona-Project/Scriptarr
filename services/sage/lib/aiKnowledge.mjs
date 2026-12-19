/** @file Derived, rebuildable retrieval data. Catalogue and approved guidance remain authoritative in Vault. */
import {createHash, randomUUID} from "node:crypto";
import {createAiWorkerBroker} from "./aiWorkerBroker.mjs";
import {createModerationRollout} from "./moderationRollout.mjs";

const key = "ai.knowledge.v1";
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clean = value => String(value || "").replace(/https?:\/\/\S+|<[^>]+>|[\u0000-\u001f]/gi," ").replace(/\s+/g," ").trim();
const names = items => Array.isArray(items) ? items.map(v => clean(v?.name || v)).join(", ") : "";
const defaults = [
  {id:"requests", kind:"help", text:"To request a title, open My Requests and choose Request a title. Confirm the edition and submit it for staff review. In Discord use /request."},
  {id:"access", kind:"rules", text:"Read the rules in Discord, then choose Accept Rules & Get Reader in #roles. The minimum age is 14 or the higher local Discord minimum. No adult content is allowed."},
  {id:"updates", kind:"help", text:"Follow a title for chapter alerts. Choose individual library or chat game notifications in #roles."}
];
const makeDoc = (id,text) => ({id,text,revision:hash([id,text])});
const validVector = row => Array.isArray(row) && row.length === 1024 && row.every(Number.isFinite)
  && Math.abs(Math.hypot(...row) - 1) < 0.02;
const instances = new WeakMap();

/** @param {object} row Compact library card. @returns {boolean} Whether a card may appear in public results. */
export const publicCard = row => Boolean(row?.id || row?.titleId) && !row.nsfw && !row.isAdult && !row.restricted
  && !/(?:^|,\s*)(adult|hentai|18\+|mature|ecchi|explicit|pornographic)(?:,|$)/i.test(names(row.tags || row.genres));

/**
 * Build a catalogue batch without owner data, source addresses or chapter manifests.
 * @param {object} row Compact card.
 * @returns {object} Versioned public content.
 */
export function catalogueDocument(row) {
  return makeDoc(row.id || row.titleId, clean([row.title,names(row.aliases),row.libraryTypeSlug,row.status,
    row.author,names(row.tags),row.summary].filter(Boolean).join(" • ")).slice(0,1100));
}

/**
 * Share the queue per Sage runtime without starting background work in unconfigured installations.
 * @param {object} config Sage broker configuration.
 * @param {object} vault Authenticated storage client.
 * @returns {object} Knowledge service.
 */
export function knowledgeFor(config, vault) {
  if (!instances.has(vault)) instances.set(vault, createKnowledge({vault, credentials:config?.aiWorkers || {}}));
  return instances.get(vault);
}

/**
 * Reconcile bounded batches, with a separate, private moderation corpus and immutable collection generations.
 * @param {{vault:object,credentials:object,broker?:object}} options Broker, credentials and storage.
 * @returns {object} Retrieval and administration operations.
 */
export function createKnowledge({vault, credentials, broker = createAiWorkerBroker(credentials)}) {
  const enabled = Boolean(credentials.primary);
  let settings, initializing, running, timer, requested = false, tail = Promise.resolve();
  let progress = {phase: enabled ? "waiting" : "disabled", indexed:0};
  const read = async () => {
    if (settings) return settings;
    initializing ||= vault.getSetting(key).then(row => {
      settings = {paused:false, live:false, examples:false, entries:[], revisions:{}, ...row?.value};
      broker.setPaused(settings.paused);
      return settings;
    }).finally(() => {initializing = null;});
    return initializing;
  };
  const save = change => {
    const update = tail.then(async () => {
      const next = {...await read(), ...change(settings)};
      await vault.setSetting(key,next);
      settings = next;
      broker.setPaused(next.paused);
    });
    tail = update.catch(() => {});
    return update;
  };
  const search = async (scope, query, timeout = 1800) => {
    if (!enabled || !broker.available("primary") || !query?.trim()) return [];
    const state = await read();
    if (!state.live || !state.revisions[scope] || (scope === "examples" && !state.examples)) return [];
    const rows = await broker.run("search",{scope,query:query.slice(0,650)}, {priority:scope === "examples" ? 0 : 1,timeout});
    if (!Array.isArray(rows)) return [];
    return rows.filter(item => typeof item?.id === "string" && Number.isFinite(item.score)).slice(0,60);
  };
  const guidance = async (scope, query) => {
    const hits = await search(scope,query,scope === "examples" ? 450 : 1400).catch(() => []);
    const entries = [...defaults,...(settings?.entries || [])];
    return hits.filter(hit => hit.score >= 0.5).flatMap(hit => {
      const doc = entries.find(e => e.id === hit.id && (scope === "examples") === (e.kind === "example"));
      return doc && makeDoc(doc.id,doc.text).revision === hit.revision ? [doc.text] : [];
    }).slice(0,2);
  };
  const background = (op,data) => broker.run(op,data,{priority:3,timeout:30000});
  const rebuild = async force => {
    const state = await read();
    const docs = new Map(), seen = new Set(), scanned = new Set();
    let cursor = "", total;
    progress = {phase:"scanning",indexed:0};
    do {
      const batch = await vault.listRavenTitleCards({view:"card",pageSize:100,cursor});
      if (!Array.isArray(batch.titles) || !Number.isInteger(batch.pageInfo?.total)
          || (total != null && total !== batch.pageInfo.total)) throw new Error("Catalogue changed");
      total = batch.pageInfo.total;
      for (const row of batch.titles) {
        const id = row.id || row.titleId;
        if (!id || scanned.has(id)) throw new Error("Incomplete catalogue");
        scanned.add(id);
        if (!publicCard(row)) continue;
        const doc = catalogueDocument(row);
        docs.set(doc.id,doc);
      }
      cursor = batch.pageInfo.nextCursor || "";
      if (Boolean(cursor) !== Boolean(batch.pageInfo.hasMore) || seen.has(cursor)) throw new Error("Incomplete catalogue");
      seen.add(cursor);
    } while (cursor);
    if (scanned.size !== total) throw new Error("Catalogue count changed");
    const entries = [...defaults,...state.entries];
    const groups = {help:entries.filter(e=>e.kind !== "example"),examples:entries.filter(e=>e.kind === "example"),catalogue:[...docs.values()]};
    for (const [scope,rows] of Object.entries(groups)) {
      const records = rows.map(row => makeDoc(row.id,row.text)).sort((a,b)=>a.id.localeCompare(b.id));
      const revision = hash(["qwen3-embedding-0.6b-v1",records.map(r=>r.revision)]);
      const meta = {scope,revision,count:records.length};
      if (!force && state.revisions[scope]?.revision === revision && await background("current",meta)) continue;
      progress = {phase:"indexing",scope,indexed:0,total:records.length};
      const generation = await background("begin",meta);
      for (let i=0;i<records.length;i+=4) {
        const batch = records.slice(i,i+4);
        const ids = batch.map(({id,revision})=>({id,revision}));
        const missing = force ? ids.map(doc=>doc.id) : await background("reuse",{scope,generation,ids});
        const fresh = batch.filter(doc => missing.includes(doc.id));
        if (fresh.length) {
          const vectors = await background(scope === "catalogue" ? "embed-public" : "embed", {texts:fresh.map(doc=>doc.text)});
          if (!Array.isArray(vectors) || vectors.length !== fresh.length || !vectors.every(validVector)) throw new Error("Invalid embedding");
          await background("write",{scope,generation,points:fresh.map(({id,revision},j)=>({id,revision,vector:vectors[j]}))});
        }
        progress.indexed += batch.length;
      }
      await background("activate",{...meta,generation});
      await save(current=>({revisions:{...current.revisions,[scope]:meta}}));
    }
    progress = {phase:"ready", indexed:docs.size, checkedAt:new Date().toISOString()};
  };
  const start = (force=false) => {
    if (!enabled || running || !broker.available("primary")) return false;
    running = rebuild(force).catch(()=>{progress={...progress,phase:"retrying"};}).finally(()=>{
      running=null;
      if (requested) {
        requested=false;
        start();
      }
    });
    return true;
  };
  const tick = () => {
    if (!enabled || timer) return;
    read().then(()=>start()).catch(()=>{});
    timer = setInterval(()=>{
      if (progress.phase !== "ready" || Date.now()-Date.parse(progress.checkedAt) >= 300000) start();
    }, 15000);
    timer.unref();
  };
  const control = async ({action,kind,text,id,confirmed,onlyExample}) => {
    if (!enabled) throw new Error("Not configured");
    if (action === "rebuild") {
      if (!start(true)) throw new Error("Worker unavailable or busy");
      return;
    }
    if (action === "enableExamples" && !(await createModerationRollout({vault}).status()).benchmarkPassed)
      throw new Error("Validate the current model first");
    if (["pause","resume","enable","disable","enableExamples","disableExamples"].includes(action)) {
      await save(current=>{
        if (action === "enable" && !current.revisions.catalogue) throw new Error("Index incomplete");
        if (action.endsWith("Examples")) return {examples:action === "enableExamples"};
        return ["pause","resume"].includes(action) ? {paused:action === "pause"} : {live:action === "enable"};
      });
      return;
    }
    if (action === "remove") await save(current=>({entries:current.entries.filter(e=>e.id !== id || (onlyExample && e.kind !== "example"))}));
    else if (action === "publish" && confirmed === true && ["help","rules","example"].includes(kind)
      && typeof text === "string" && text.trim().length >= 12 && text.length <= 450
      && !/@|https?:|www\.|\d{6}|<|>|token|password|secret|discord\.gg|(?:\d{1,3}\.){3}\d/i.test(text)) {
      await save(current=>{
        if (current.entries.length >= 250) throw new Error("Guidance limit reached");
        return {entries:[...current.entries,{kind,id:randomUUID(),text:clean(text)}]};
      });
    } else throw new Error("Invalid guidance");
    if (running) requested=true;
    else start();
  };
  return {vision:broker.vision,visionAllowed:broker.visionAllowed,handle:broker.handle,metrics:broker.metrics,tick,search,guidance,start,control,
    version:()=> settings?.live && settings?.examples ? hash(settings.entries.filter(e=>e.kind === "example")).slice(0,16) : "",
    status:async()=>{
      const {live,examples,entries,revisions} = enabled ? await read() : {};
      return {enabled,progress,...broker.status(),live,examples,entries,revisions,
        moderation:await createModerationRollout({vault}).status()};
    }};
}
