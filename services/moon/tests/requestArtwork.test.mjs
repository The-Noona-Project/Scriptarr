import test from "node:test";
import assert from "node:assert/strict";
import {createRequestArtwork} from "../lib/requestArtwork.mjs";

test("request artwork is issued only for trusted search covers and rechecks access on every read", async () => {
  const coverUrl="https://uploads.mangadex.org/covers/series/edition.jpg.512.jpg";
  let reads=0, access=true;
  const artwork=createRequestArtwork({
    getSessionToken:req=>req.session,
    fetchSageJson:async(_,path)=>{
      assert.equal(path,"/api/auth/status");
      return {ok:access,status:access?200:403,payload:{authenticated:access}};
    },
    ensureCoverCached:async input=>{
      assert.equal(input.coverUrl,coverUrl);
      assert.equal(input.redirect,"error");
      reads++;
      return {buffer:Buffer.from("preview")};
    }
  });
  const results=[coverUrl,"https://uploads.mangadex.org.example.org/art","http://uploads.mangadex.org/art",
    "https://user@uploads.mangadex.org/art","https://uploads.mangadex.org:9000/art",""].map(coverUrl=>({coverUrl}));
  artwork.decorate({}, {results});
  assert.equal(results[0].coverThumbUrl,undefined);
  artwork.decorate({session:"reader"},{results});
  assert.ok(results.slice(1).every(x=>!x.coverThumbUrl));
  const match=results[0].coverThumbUrl.match(/^\/api\/moon-v3\/user\/requests\/artwork\/([a-f0-9-]+)\.webp$/);
  const res={set(){},sendStatus:code=>code,type:value=>{assert.equal(value,"image/webp");return res;},send:b=>b.toString()};
  const read=session=>artwork.serve({session,params:{key:match[1]}},res);
  assert.equal(await read(""),401);
  assert.equal(await read("other"),404);
  assert.equal(await read("reader"),"preview");
  access=false;
  assert.equal(await read("reader"),403);
  assert.equal(reads,1);
});
