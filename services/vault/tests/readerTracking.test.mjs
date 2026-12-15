/** @file Request participation, update snapshots and content-preservation regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import {createStore} from "../lib/createStore.mjs";
import {proveReaderTracking} from "./support/readerTrackingContract.mjs";

test("reader tracking preserves content and separates seen updates from reading",async()=>{const store=createStore();await store.init();await proveReaderTracking(store);});
