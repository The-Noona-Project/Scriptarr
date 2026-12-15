import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";

test("MySQL retains conversion admission, drains, publication metrics and atomic rollback across brokers", {
  skip: !process.env.SCRIPTARR_TEST_MYSQL_URL, timeout: 180000
}, async () => {
  const {stdout} = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./support/mysqlConversionControlProof.mjs", import.meta.url))], {env: process.env, timeout: 170000, maxBuffer: 1024 * 1024});
  assert.deepEqual(JSON.parse(stdout.trim()), {passed: true, capacities: [6, 7, 8], durableDrain: true, rollback: true, publicationCount: 1});
});
