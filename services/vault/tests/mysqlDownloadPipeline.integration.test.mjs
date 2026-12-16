/** @file Cross-process MySQL download and conversion admission regression. */
import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";

test("MySQL retains atomic title handoffs, six independent conversions and durable title rates", {skip: !process.env.SCRIPTARR_TEST_MYSQL_URL, timeout: 180000}, async () => {
  const {stdout} = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./support/mysqlDownloadPipelineProof.mjs", import.meta.url))], {env: process.env, timeout: 170000, maxBuffer: 1024 * 1024});
  assert.deepEqual(JSON.parse(stdout.trim()), {passed: true, balancedTitles: 6, activeConversions: 6, handoffRollback: true, replayAcrossBrokers: true, durableCompletions: 225});
});
