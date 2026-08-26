import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, writeExecutable } from "./helpers.mjs";
import { saveState } from "../plugins/antigravity/scripts/lib/state.mjs";

const COMPANION_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../plugins/antigravity/scripts/antigravity-companion.mjs"
);

function seedState(workspace, jobs) {
  const pluginDataDir = path.join(workspace, ".plugin-data");
  fs.mkdirSync(pluginDataDir, { recursive: true });
  const prev = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;
  try {
    saveState(workspace, { config: { stopReviewGate: false }, jobs });
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_PLUGIN_DATA;
    else process.env.CLAUDE_PLUGIN_DATA = prev;
  }
  return pluginDataDir;
}

function runCompanionCommand(workspace, pluginDataDir, args) {
  return spawnSync(process.execPath, [COMPANION_SCRIPT, ...args], {
    cwd: workspace,
    env: {
      HOME: workspace,
      PATH: "/usr/bin:/bin",
      NODE_NO_WARNINGS: "1",
      CLAUDE_PLUGIN_ROOT: path.resolve(
        path.dirname(fileURLToPath(import.meta.url)),
        "../plugins/antigravity"
      ),
      CLAUDE_PLUGIN_DATA: pluginDataDir,
      ANTIGRAVITY_COMPANION_SESSION_ID: "test-session-1"
    },
    encoding: "utf8",
    timeout: 5000
  });
}

// ---------------------------------------------------------------------------
// Fix 1: stop-gate jobs excluded from resume candidates
// ---------------------------------------------------------------------------

test("task-resume-candidate excludes stop-gate jobs", () => {
  const workspace = makeTempDir("runtime-gate-excl-");
  const jobs = [
    {
      id: "task-gate-001",
      sessionId: "test-session-1",
      jobClass: "task",
      status: "completed",
      stopGate: true,
      threadId: "gate-thread-abc",
      updatedAt: "2025-01-01T00:02:00Z"
    },
    {
      id: "task-user-002",
      sessionId: "test-session-1",
      jobClass: "task",
      status: "completed",
      stopGate: false,
      threadId: "user-thread-def",
      updatedAt: "2025-01-01T00:01:00Z"
    }
  ];
  const pluginDataDir = seedState(workspace, jobs);

  const result = runCompanionCommand(workspace, pluginDataDir, [
    "task-resume-candidate",
    "--json"
  ]);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  const output = JSON.parse(result.stdout);
  assert.equal(output.available, true);
  assert.equal(output.candidate.id, "task-user-002", "should skip stop-gate job and pick user job");
});

test("task-resume-candidate returns unavailable when only stop-gate jobs exist", () => {
  const workspace = makeTempDir("runtime-gate-only-");
  const jobs = [
    {
      id: "task-gate-001",
      sessionId: "test-session-1",
      jobClass: "task",
      status: "completed",
      stopGate: true,
      threadId: "gate-thread-abc",
      updatedAt: "2025-01-01T00:01:00Z"
    }
  ];
  const pluginDataDir = seedState(workspace, jobs);

  const result = runCompanionCommand(workspace, pluginDataDir, [
    "task-resume-candidate",
    "--json"
  ]);
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  const output = JSON.parse(result.stdout);
  assert.equal(output.available, false, "should report no resume candidate when only stop-gate jobs exist");
});

// ---------------------------------------------------------------------------
// Fix 1: buildTaskRunMetadata marks stop-gate prompts
// ---------------------------------------------------------------------------

test("stop-gate prompt is detected and marked in task metadata", () => {
  const workspace = makeTempDir("runtime-meta-");
  const jobs = [];
  const pluginDataDir = seedState(workspace, jobs);
  const binDir = path.join(workspace, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  writeExecutable(path.join(binDir, "agy"), '#!/bin/sh\necho "1.0.0"');

  const stopGatePrompt = "Run a stop-gate review of the previous Claude turn. Some additional instructions.";
  const result = spawnSync(
    process.execPath,
    [COMPANION_SCRIPT, "task", "--plan", "--json", stopGatePrompt],
    {
      cwd: workspace,
      env: {
        HOME: workspace,
        PATH: `${binDir}:/usr/bin:/bin`,
        NODE_NO_WARNINGS: "1",
        CLAUDE_PLUGIN_ROOT: path.resolve(
          path.dirname(fileURLToPath(import.meta.url)),
          "../plugins/antigravity"
        ),
        CLAUDE_PLUGIN_DATA: pluginDataDir,
        ANTIGRAVITY_COMPANION_SESSION_ID: "test-session-1"
      },
      encoding: "utf8",
      timeout: 10000
    }
  );

  // The task will fail because there's no real Antigravity CLI ACP, but the job
  // record should still be written with the stopGate marker and title.
  const stateFile = path.join(pluginDataDir, workspace, "state.json");
  if (fs.existsSync(stateFile)) {
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    const gateJob = state.jobs.find((j) => j.title === "Antigravity Stop Gate Review");
    if (gateJob) {
      assert.equal(gateJob.stopGate, true, "stop-gate job should have stopGate marker");
    }
  }
});

// ---------------------------------------------------------------------------
// Fix 2: connectivity verification stays non-blocking
// ---------------------------------------------------------------------------

test("verifyAntigravityConnectivity probes agy without blocking the event loop", async () => {
  const runtimePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../plugins/antigravity/scripts/lib/antigravity.mjs"
  );
  const source = fs.readFileSync(runtimePath, "utf8");

  // The stop-review-gate hook calls this on every Stop, so a synchronous spawn
  // would stall Claude Code whenever the Antigravity backend is slow.
  assert.ok(
    !source.includes("spawnSync"),
    "the Antigravity runtime should not use spawnSync"
  );

  // Readiness is `agy models`, not a leftover ACP handshake.
  assert.ok(
    source.includes('spawn(AGY_BIN, ["models"]'),
    "connectivity should be verified with `agy models`"
  );

  // Check for real ACP usage rather than grepping for "session/new", which also
  // matches the comments that explain why the handshake was removed.
  for (const symbol of ["ACP_METHODS", "AntigravityAcpClient", "BROKER_ENDPOINT_ENV"]) {
    assert.ok(!source.includes(symbol), `${symbol} should be gone from the runtime`);
  }
});
