import test from "node:test";
import assert from "node:assert/strict";

import { resolveModelSelection } from "../plugins/antigravity/scripts/antigravity-companion.mjs";

/**
 * agy bakes the reasoning tier into the model slug (gemini-3.7-flash-medium) and
 * also accepts a separate --effort flag. It is undefined which wins, so the
 * resolver collapses them into one unambiguous choice.
 *
 * Slugs asserted here come from `agy models` on 1.1.17.
 */

test("a family alias plus effort resolves to one suffixed slug and no --effort", () => {
  assert.deepEqual(resolveModelSelection("flash", "high"), {
    model: "gemini-3.7-flash-high",
    effort: null
  });
});

test("a family alias without effort uses the medium tier", () => {
  assert.deepEqual(resolveModelSelection("flash", null), {
    model: "gemini-3.7-flash-medium",
    effort: null
  });
});

test("pro has no medium tier, so medium falls back to high rather than inventing a slug", () => {
  assert.deepEqual(resolveModelSelection("pro", "medium"), {
    model: "gemini-3.1-pro-high",
    effort: null
  });
  assert.deepEqual(resolveModelSelection("pro", "low"), {
    model: "gemini-3.1-pro-low",
    effort: null
  });
});

test("non-Google models keep effort as a separate flag", () => {
  // These slugs have no tier variants to conflict with.
  assert.deepEqual(resolveModelSelection("sonnet", "high"), {
    model: "claude-sonnet-4-6",
    effort: "high"
  });
  assert.deepEqual(resolveModelSelection("opus", null), {
    model: "claude-opus-4-6-thinking",
    effort: null
  });
});

test("an already-suffixed slug is passed through and suppresses --effort", () => {
  assert.deepEqual(resolveModelSelection("gemini-3.6-flash-low", "high"), {
    model: "gemini-3.6-flash-low",
    effort: null
  });
});

test("no model means agy's own default, with effort passed through", () => {
  assert.deepEqual(resolveModelSelection(null, "low"), { model: null, effort: "low" });
  assert.deepEqual(resolveModelSelection(null, null), { model: null, effort: null });
});

test("an unknown model is forwarded so agy can reject it", () => {
  assert.deepEqual(resolveModelSelection("some-future-model", "high"), {
    model: "some-future-model",
    effort: "high"
  });
});

test("aliases are case-insensitive", () => {
  assert.equal(resolveModelSelection("FLASH", "low").model, "gemini-3.7-flash-low");
});
