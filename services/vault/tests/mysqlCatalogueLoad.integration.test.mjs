/** @file Real MySQL load proof, enabled only with an explicitly isolated test URL. */
import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {fileURLToPath} from "node:url";
test("catalogue remains available with 40,000 chapters and two checkpoint streams", {
  skip: !process.env.SCRIPTARR_TEST_MYSQL_URL, timeout: 180000
}, async () => {
  const {stdout} = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./support/mysqlCatalogueLoadProof.mjs", import.meta.url))],
    {env: process.env, timeout: 170000, maxBuffer: 1024 * 1024});
  assert.equal(JSON.parse(stdout.trim()).passed, true);
});
