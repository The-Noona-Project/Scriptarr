/** @file Real MySQL row-lock and rollback proof for Discord state commits. */
import test from "node:test";
import assert from "node:assert/strict";
import mysql from "mysql2/promise";
import {randomUUID} from "node:crypto";
import {commitMysqlPortalState} from "../lib/portalStateCommit.mjs";

test("MySQL Discord state claims serialize across two stores and roll back injected failures", {skip: !process.env.SCRIPTARR_TEST_MYSQL_URL, timeout: 60000}, async () => {
  const url = new URL(process.env.SCRIPTARR_TEST_MYSQL_URL), database = `discord_${randomUUID().replaceAll("-", "")}`;
  const admin = mysql.createPool(process.env.SCRIPTARR_TEST_MYSQL_URL);
  const config = {driver: "mysql", mysql: {host: url.hostname, port: Number(url.port || 3306), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), database}};
  const first = mysql.createPool(config.mysql), second = mysql.createPool(config.mysql); let inspect;
  try {
    await admin.query("CREATE DATABASE ??", [database]);
    inspect = mysql.createPool(config.mysql);
    await inspect.query("CREATE TABLE settings (setting_key VARCHAR(190) PRIMARY KEY, setting_value JSON NOT NULL, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)");
    const results = await Promise.all(Array.from({length: 12}, (_, i) => commitMysqlPortalState(i % 2 ? first : second, "portal.trivia.state", 0, {winner: i})));
    assert.equal(results.filter(r => r.committed).length, 1);
    const [[row]] = await inspect.query("SELECT setting_value FROM settings WHERE setting_key = ?", ["portal.trivia.state"]);
    const original = typeof row.setting_value === "string" ? JSON.parse(row.setting_value) : row.setting_value;
    await inspect.query("CREATE TRIGGER reject_discord_state BEFORE UPDATE ON settings FOR EACH ROW BEGIN IF JSON_EXTRACT(NEW.setting_value, '$.fault') = TRUE THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='isolated Discord rollback'; END IF; END");
    await assert.rejects(commitMysqlPortalState(first, "portal.trivia.state", 1, {...original, fault: true}), /isolated Discord rollback/);
    const [[after]] = await inspect.query("SELECT setting_value FROM settings WHERE setting_key = ?", ["portal.trivia.state"]);
    assert.deepEqual(typeof after.setting_value === "string" ? JSON.parse(after.setting_value) : after.setting_value, original);
    await inspect.query("DROP TRIGGER reject_discord_state");
    assert.equal((await commitMysqlPortalState(second, "portal.trivia.state", 1, {...original, finished: true})).committed, true);
  } finally {
    await first.end(); await second.end(); await inspect?.end();
    await admin.query("DROP DATABASE IF EXISTS ??", [database]); await admin.end();
  }
});
