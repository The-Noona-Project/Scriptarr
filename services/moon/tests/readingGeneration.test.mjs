/** @file Old tabs cannot adopt a new epoch or replay their pending reading activity. */
import test from "node:test";
import assert from "node:assert/strict";

test("SSR generation is retained and reset returns an old reader home without touching page caches",async(t)=>{
  const old=globalThis.window,events=[],deleted=[],navigation=[];
  globalThis.window={dispatchEvent:event=>events.push(event.type),caches:{delete:async name=>deleted.push(name)},
    location:{pathname:"/reader/manga/title/chapter",replace:path=>navigation.push(path),reload:()=>assert.fail("old reader reopened")}};
  t.after(()=>{if(old===undefined)delete globalThis.window;else globalThis.window=old;});
  const module=await import("../apps/shared/readingGeneration.js?reader-test");
  module.observeReadingGeneration({payload:{readingGeneration:"before"}});
  assert.deepEqual(module.readingGenerationHeaders(),{"X-Reading-Generation":"before"});
  module.observeReadingGeneration({payload:{readingGeneration:"after"}});
  module.observeReadingGeneration({payload:{code:"READING_STATE_RESET"}});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(module.readingGenerationHeaders(),{"X-Reading-Generation":"before"});
  assert.deepEqual(deleted,["moon-user-json-v1"]);assert.deepEqual(navigation,["/"]);assert.equal(events.length,1);
});
