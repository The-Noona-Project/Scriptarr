/** @file AI settings loading and failure-state regressions. */
import test from "node:test";
import assert from "node:assert/strict";
import {hasOracleSettings, resolveAiSettingsPageState} from "../apps/admin-next/lib/adminAiState.js";

test("failed or malformed initial settings cannot remain loading or expose fallback controls", () => {
  assert.equal(resolveAiSettingsPageState({loading: true, draft: null}), "loading");
  assert.equal(resolveAiSettingsPageState({loading: false, draft: null}), "error");
  assert.equal(hasOracleSettings({}), false);
  assert.equal(hasOracleSettings({enabled: true}), false);
  assert.equal(resolveAiSettingsPageState({loading: false, draft: null, settings: {enabled: true, provider: "localai"}}), "loading", "wait for the initialization effect without flashing an error");
  assert.equal(resolveAiSettingsPageState({loading: true, draft: null}), "loading", "an explicit retry can load again");
  assert.equal(resolveAiSettingsPageState({loading: false, draft: {enabled: true, provider: "localai"}}), "ready");
  assert.equal(resolveAiSettingsPageState({loading: false, draft: {enabled: false, provider: "openai"}}), "ready", "saved disabled settings remain editable");
});
