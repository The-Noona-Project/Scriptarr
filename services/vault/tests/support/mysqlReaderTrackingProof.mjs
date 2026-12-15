/** @file Exercise real SQL tracking and ledger behavior in a disposable guarded schema. */
import mysql from "mysql2/promise";
import {randomUUID} from "node:crypto";
import {createStore} from "../../lib/createStore.mjs";
import assert from "node:assert/strict";
import {proveReaderTracking} from "./readerTrackingContract.mjs";
const url=new URL(process.env.SCRIPTARR_TEST_MYSQL_URL);
if(!/^library_qa_/.test(url.pathname.slice(1)))throw new Error("An isolated library_qa database URL is required.");
const database="library_qa_tracking_"+randomUUID().replaceAll("-","");
const config={host:url.hostname,port:Number(url.port||3306),user:decodeURIComponent(url.username),password:decodeURIComponent(url.password)},sql=mysql.createPool({...config,connectionLimit:1});
let created=false;
try{
  await sql.query(`CREATE DATABASE \`${database}\``);created=true;
  const store=createStore({driver:"mysql",mysql:{...config,database}});
  const observed=new Proxy(store,{get(target,key){const value=target[key];return typeof value!=="function"?value:async(...args)=>{try{return await value.apply(target,args);}catch(error){error.message=`${String(key)}: ${error.message}`;throw error;}};}});
  await observed.init();await proveReaderTracking(observed);
  const inspect=mysql.createPool({...config,database,connectionLimit:1});
  try{
    await store.setSetting("moon.following.1",[{titleId:"tracked-book",title:"Tracked book"},{title:"Malformed legacy entry"}]);
    const before=JSON.stringify((await store.getRavenTitle("tracked-book")).chapters);
    // Reproduce an upgrade from a catalogue created before the ledger existed; this schema is disposable.
    await inspect.query("DELETE FROM reader_ready_chapters");await inspect.query("DELETE FROM reader_update_seen");
    await inspect.query("DELETE FROM settings WHERE setting_key='reader.updates.baseline.v1'");
    await store.init();assert.equal((await store.readerUpdates("1",["tracked-book"])).length,0);
    assert.equal(JSON.stringify((await store.getRavenTitle("tracked-book")).chapters),before);
    assert.equal((await store.getSetting("moon.following.1")).value.length,2);
  }finally{await inspect.end();}
  console.log(JSON.stringify({passed:true,transactionalTracking:true,seenReadingSeparation:true,contentPreserved:true}));
}catch(error){console.error(error.message+"\n"+error.stack);process.exitCode=1;}
finally{if(created)await sql.query(`DROP DATABASE \`${database}\``);await sql.end();}
process.exit(process.exitCode||0);
