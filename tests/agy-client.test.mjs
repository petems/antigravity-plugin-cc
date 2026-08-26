import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { makeTempDir, writeExecutable } from "./helpers.mjs";
import {
  AgyClient,
  buildAgyArgs,
  formatPrintTimeout,
  mapResultStatus
} from "../plugins/antigravity/scripts/lib/agy-client.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(HERE, "fixtures", "agy");

/**
 * Stand up a fake `agy` that consumes one NDJSON turn from stdin and replays a
 * captured trace. The fixtures are real agy 1.1.17 output, so this exercises the
 * translator against ground truth rather than against the docs.
 */
function fakeAgy(fixtureName) {
  const dir = makeTempDir("agy-client-");
  const bin = path.join(dir, "agy");
  const argvLog = path.join(dir, "argv.log");

  writeExecutable(
    bin,
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}`,
      "head -n 1 > /dev/null",
      `cat ${JSON.stringify(path.join(FIXTURES, fixtureName))}`
    ].join("\n")
  );

  return {
    bin,
    argv: () => (fs.existsSync(argvLog) ? fs.readFileSync(argvLog, "utf8").trim() : "")
  };
}

async function runTurn(fixtureName, options = {}) {
  const { bin, argv } = fakeAgy(fixtureName);
  const updates = [];

  const client = await AgyClient.connect(process.cwd(), { ...options, bin });
  client.setNotificationHandler((message) => updates.push(message));

  const result = await client.prompt("probe");
  await client.close();

  return { result, updates, argv: argv(), client };
}

// ---------------------------------------------------------------------------
// argv construction
// ---------------------------------------------------------------------------

test("print mode always pairs stream-json input with stream-json output", () => {
  const args = buildAgyArgs({});
  assert.deepEqual(args, [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json"
  ]);
});

test("`--print` is never passed, because it would swallow the next flag", () => {
  // `--print` takes an optional value, so `--print --input-format` makes agy
  // treat "--input-format" as the prompt and exit 2. Regression guard: this was
  // only caught by running the real CLI, since the test double ignores argv.
  for (const opts of [{}, { mode: "plan" }, { model: "gemini-3.7-flash-low", effort: "low" }]) {
    assert.ok(!buildAgyArgs(opts).includes("--print"));
  }
});

test("session controls map onto agy flags", () => {
  const args = buildAgyArgs({
    model: "gemini-3.7-flash-low",
    effort: "high",
    mode: "plan",
    sandbox: true,
    conversationId: "abc",
    addDirs: ["/one", "/two"],
    printTimeout: "90s"
  });

  assert.ok(args.includes("--model") && args.includes("gemini-3.7-flash-low"));
  assert.ok(args.includes("--effort") && args.includes("high"));
  assert.ok(args.includes("--mode") && args.includes("plan"));
  assert.ok(args.includes("--sandbox"));
  assert.ok(args.includes("--conversation") && args.includes("abc"));
  assert.equal(args.filter((a) => a === "--add-dir").length, 2);
  assert.ok(args.includes("--print-timeout") && args.includes("90s"));
});

test("review argv is read-only by construction", () => {
  // The old ACP path hard-failed if plan mode was refused. Print mode has no
  // such negotiation, so this argv shape is the enforceable part of the
  // guarantee -- assert it explicitly.
  const args = buildAgyArgs({ mode: "plan", model: "gemini-3.7-flash-low" });
  assert.ok(args.includes("--mode"));
  assert.ok(args.includes("plan"));
  assert.ok(!args.includes("--dangerously-skip-permissions"));
});

test("write mode opts in explicitly", () => {
  const args = buildAgyArgs({ skipPermissions: true });
  assert.ok(args.includes("--dangerously-skip-permissions"));
});

test("formatPrintTimeout renders a Go duration and rejects nonsense", () => {
  assert.equal(formatPrintTimeout(90_000), "90s");
  assert.equal(formatPrintTimeout(1_500), "2s");
  assert.equal(formatPrintTimeout(0), null);
  assert.equal(formatPrintTimeout(Number.NaN), null);
});

// ---------------------------------------------------------------------------
// result status mapping
// ---------------------------------------------------------------------------

test("result statuses map onto stop reasons", () => {
  assert.equal(mapResultStatus("SUCCESS").stopReason, "end_turn");
  assert.equal(mapResultStatus("CANCELED").stopReason, "cancelled");
  assert.equal(mapResultStatus("INTERRUPTED").stopReason, "interrupted");
  assert.equal(mapResultStatus("ERROR").stopReason, "error");
  assert.equal(mapResultStatus("INVALID").stopReason, "error");
  assert.match(mapResultStatus("WAITING").error, /approval/);
  assert.match(mapResultStatus("nonsense").error, /Unrecognised/);
});

// ---------------------------------------------------------------------------
// replay of captured agy 1.1.17 traces
// ---------------------------------------------------------------------------

test("a trivial captured trace yields the final response and conversation id", async () => {
  const { result, updates, client } = await runTurn("trace-trivial.ndjson");

  assert.equal(result.status, "SUCCESS");
  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.response, "OK\n");
  // conversation_id is a sibling of `init`, not a member of it.
  assert.equal(client.conversationId, "00000000-0000-4000-8000-000000000000");
  assert.ok(result.usage.total_tokens > 0);

  // Assert the reassembled text, not the chunk count: agy 1.1.21 splits this
  // into two deltas where 1.1.17 sent one, and either is valid.
  const text = updates
    .filter((u) => u.params.update.sessionUpdate === "agent_message_chunk")
    .map((u) => u.params.update.content.text)
    .join("");
  assert.equal(text, "OK\n");
});

test("bookkeeping steps produce no progress noise", async () => {
  // user_input, and the `checkpoint` step 1.1.17 emitted, carry nothing useful.
  const { updates } = await runTurn("trace-trivial.ndjson");
  const kinds = new Set(updates.map((u) => u.params.update.sessionUpdate));
  assert.deepEqual([...kinds], ["agent_message_chunk"]);
});

test("a --json-schema run exposes agy's parsed structured output", async () => {
  const { result } = await runTurn("trace-json-schema.ndjson");

  // Already validated by agy, so reviews need not scrape JSON out of the prose.
  assert.equal(result.structuredOutput.verdict, "approve");
  assert.deepEqual(result.structuredOutput.findings, []);
  assert.ok("summary" in result.structuredOutput);
});

test("a real all-denied trace is reported as a permission failure", async () => {
  // Captured from agy 1.1.21 with no permissions.allow rules: every tool is
  // auto-denied, yet the CLI still reports SUCCESS with an empty response.
  const { result } = await runTurn("trace-permission-denied.ndjson");

  assert.equal(result.status, "SUCCESS");
  assert.equal(result.stopReason, "permission_denied");
  assert.match(result.error, /auto-denied|permission/i);
  assert.ok(result.toolErrors.length > 0);
});

test("text_delta is accumulated across partial chunks", async () => {
  const { updates } = await runTurn("trace-plan-mode-tool-call.ndjson");
  const text = updates
    .filter((u) => u.params.update.sessionUpdate === "agent_message_chunk")
    .map((u) => u.params.update.content.text)
    .join("");

  // The trace splits this sentence mid-word across two deltas.
  assert.match(text, /^I have created the implementation plan for creating/);
});

test("tool steps become a tool_call followed by a tool_call_update", async () => {
  const { updates } = await runTurn("trace-plan-mode-tool-call.ndjson");
  const toolEvents = updates.filter((u) =>
    ["tool_call", "tool_call_update"].includes(u.params.update.sessionUpdate)
  );

  assert.deepEqual(
    toolEvents.map((u) => u.params.update.sessionUpdate),
    ["tool_call", "tool_call_update"]
  );

  const [first, second] = toolEvents.map((u) => u.params.update.toolCall);
  assert.equal(first.toolCallId, second.toolCallId, "same step_index is one logical call");
  assert.equal(first.title, "write_to_file");
  assert.equal(first.status, "in_progress");
  assert.equal(second.status, "completed");

  // PascalCase, as agy actually emits it.
  assert.ok(second.rawInput.TargetFile.endsWith("create_canary_file_plan.md"));
});

test("plan mode reports SUCCESS for work it merely deferred", async () => {
  // Guard against treating SUCCESS as "the task was done": in this real trace
  // the agent wrote a plan artifact and asked permission instead of acting.
  const { result } = await runTurn("trace-plan-mode-tool-call.ndjson");
  assert.equal(result.status, "SUCCESS");
  assert.match(result.response, /Please review the plan/);
});

test("non-NDJSON stdout noise is ignored rather than failing the turn", async () => {
  const dir = makeTempDir("agy-noise-");
  const bin = path.join(dir, "agy");
  writeExecutable(
    bin,
    [
      "#!/bin/sh",
      "head -n 1 > /dev/null",
      'echo "Fetching available models..."',
      'echo "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"SUCCESS\\",\\"response\\":\\"fine\\"}}"'
    ].join("\n")
  );

  const client = await AgyClient.connect(process.cwd(), { bin });
  const result = await client.prompt("probe");
  await client.close();

  assert.equal(result.status, "SUCCESS");
  assert.equal(result.response, "fine");
});

test("a turn rejects when agy dies before returning a result", async () => {
  const dir = makeTempDir("agy-die-");
  const bin = path.join(dir, "agy");
  writeExecutable(bin, ["#!/bin/sh", 'echo "boom" >&2', "exit 3"].join("\n"));

  const client = await AgyClient.connect(process.cwd(), { bin });
  // Which error surfaces is a race: on Linux the stdin write fails with EPIPE
  // first, on macOS the exit handler wins. The guarantee under test is that the
  // turn rejects rather than hanging or crashing the process, so accept either.
  await assert.rejects(() => client.prompt("probe"), (error) => {
    assert.match(String(error?.message ?? error), /EPIPE|agy exited unexpectedly|boom/);
    return true;
  });
  await client.close();
});

test("concurrent turns on one client are refused", async () => {
  const { bin } = fakeAgy("trace-trivial.ndjson");
  const client = await AgyClient.connect(process.cwd(), { bin });

  const first = client.prompt("one");
  await assert.rejects(() => client.prompt("two"), /already in flight/);
  await first;
  await client.close();
});

test("a hard agy failure surfaces result.error verbatim", async () => {
  // Observed shape when the CLI is not signed in.
  const dir = makeTempDir("agy-autherr-");
  const bin = path.join(dir, "agy");
  writeExecutable(
    bin,
    [
      "#!/bin/sh",
      "head -n 1 > /dev/null",
      'echo "{\\"event\\":\\"result\\",\\"result\\":{\\"conversation_id\\":\\"\\",\\"status\\":\\"ERROR\\",\\"response\\":\\"\\",\\"error\\":\\"authentication failed or timed out\\"}}"'
    ].join("\n")
  );

  const client = await AgyClient.connect(process.cwd(), { bin });
  const result = await client.prompt("probe");
  await client.close();

  assert.equal(result.status, "ERROR");
  assert.equal(result.error, "authentication failed or timed out");
});

test("an all-denied run is reported as a failure, not an empty success", async () => {
  // agy reports SUCCESS with an empty response when every tool was auto-denied,
  // and explains itself only in a non-NDJSON line on stdout.
  const dir = makeTempDir("agy-denied-");
  const bin = path.join(dir, "agy");
  writeExecutable(
    bin,
    [
      "#!/bin/sh",
      "head -n 1 > /dev/null",
      'echo "{\\"event\\":\\"step_update\\",\\"step_update\\":{\\"step_index\\":1,\\"state\\":\\"ERROR\\",\\"step_type\\":\\"tool\\",\\"tool_name\\":\\"list_dir\\",\\"tool_info\\":{\\"name\\":\\"list_dir\\",\\"error\\":{\\"type\\":\\"TOOL_ERROR\\",\\"message\\":\\"permission check failed for read_file\\"}}}}"',
      'echo "jetski: no output produced - a tool required the read_file permission that headless mode cannot prompt for, so it was auto-denied."',
      'echo "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"SUCCESS\\",\\"response\\":\\"\\"}}"'
    ].join("\n")
  );

  const client = await AgyClient.connect(process.cwd(), { bin });
  const result = await client.prompt("probe");
  await client.close();

  assert.equal(result.status, "SUCCESS");
  assert.equal(result.stopReason, "permission_denied");
  assert.match(result.error, /auto-denied/);
  assert.equal(result.toolErrors.length, 1);
  assert.match(result.notices.join(" "), /jetski/);
});

test("the workspace is always declared with --add-dir", () => {
  // Without --add-dir, agy ignores the process cwd, edits a copy under
  // ~/.gemini/antigravity-cli/scratch and still reports SUCCESS -- so a rescue
  // silently does nothing. Regression guard for that.
  const args = buildAgyArgs({ addDirs: ["/repo"] });
  const at = args.indexOf("--add-dir");
  assert.ok(at !== -1, "--add-dir must be present");
  assert.equal(args[at + 1], "/repo");
});

test("stdin EPIPE rejects the turn instead of crashing the process", async () => {
  // agy exits 2 when it rejects the argv, which can race the prompt write. With
  // no 'error' listener on stdin, Node turns that EPIPE into an uncaught
  // exception that kills the companion. Observed on Linux CI, not on macOS.
  const dir = makeTempDir("agy-epipe-");
  const bin = path.join(dir, "agy");
  writeExecutable(bin, ["#!/bin/sh", 'echo "bad argv" >&2', "exit 2"].join("\n"));

  const client = await AgyClient.connect(process.cwd(), { bin });
  await assert.rejects(() => client.prompt("probe"));
  await client.close();
});
