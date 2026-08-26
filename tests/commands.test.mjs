import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "antigravity");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

test("review command uses AskUserQuestion and background Bash while staying review-only", () => {
  const source = read("commands/review.md");
  assert.match(source, /AskUserQuestion/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /antigravity-companion\.mjs" review/);
  assert.match(source, /\[--scope auto\|working-tree\|branch\]/);
});

test("adversarial review command uses AskUserQuestion and background Bash while staying review-only", () => {
  const source = read("commands/adversarial-review.md");
  assert.match(source, /AskUserQuestion/);
  assert.match(source, /\bBash\(/);
  assert.match(source, /Do not fix issues/i);
  assert.match(source, /review-only/i);
  assert.match(source, /antigravity-companion\.mjs" adversarial-review/);
});

test("all expected commands are present", () => {
  const commandFiles = fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort();
  assert.deepEqual(commandFiles, [
    "adversarial-review.md",
    "cancel.md",
    "rescue.md",
    "result.md",
    "review.md",
    "setup.md",
    "status.md"
  ]);
});

test("rescue command routes through the antigravity-rescue subagent via Agent tool (not context: fork)", () => {
  const rescue = read("commands/rescue.md");
  const agent = read("agents/antigravity-rescue.md");
  const runtimeSkill = read("skills/antigravity-cli-runtime/SKILL.md");

  // Regression: rescue must NOT use context: fork (causes recursion into the command
  // instead of invoking the subagent — same bug documented in codex-plugin-cc #234).
  assert.doesNotMatch(rescue, /^context:\s*fork\b/m);

  // Must route via Agent tool with explicit subagent_type.
  assert.match(rescue, /subagent_type.*antigravity:antigravity-rescue/);
  assert.match(rescue, /Agent/);

  // Anti-recursion guard: must warn against calling Skill(antigravity:rescue).
  assert.match(rescue, /do not call.*Skill\(antigravity:rescue\)/i);

  assert.match(rescue, /--background\|--wait/);
  assert.match(rescue, /--resume\|--fresh/);
  assert.match(rescue, /--model/);
  assert.match(rescue, /--effort/);
  assert.match(rescue, /task-resume-candidate/);
  assert.match(rescue, /AskUserQuestion/);
  assert.match(agent, /--resume/);
  assert.match(agent, /--fresh/);
  assert.match(agent, /thin forwarding wrapper/i);
  assert.match(agent, /Use exactly one `Bash` call/i);
  assert.match(agent, /Do not inspect the repository/i);
  assert.match(runtimeSkill, /only job is to invoke `task` once and return that stdout unchanged/i);
  assert.match(runtimeSkill, /Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel`/i);
});

test("result and cancel commands are deterministic runtime entrypoints", () => {
  const result = read("commands/result.md");
  const cancel = read("commands/cancel.md");
  const resultHandling = read("skills/antigravity-result-handling/SKILL.md");

  assert.match(result, /disable-model-invocation:\s*true/);
  assert.match(result, /antigravity-companion\.mjs" result/);
  assert.match(cancel, /disable-model-invocation:\s*true/);
  assert.match(cancel, /antigravity-companion\.mjs" cancel/);
  assert.match(resultHandling, /do not turn a failed or incomplete Antigravity run into a Claude-side implementation attempt/i);
});

test("internal docs use task terminology for rescue runs", () => {
  const runtimeSkill = read("skills/antigravity-cli-runtime/SKILL.md");
  const promptingSkill = read("skills/antigravity-prompting/SKILL.md");

  assert.match(runtimeSkill, /antigravity-companion\.mjs" task "<raw arguments>"/);
  assert.match(runtimeSkill, /Use `task` for every rescue request/i);
  assert.match(runtimeSkill, /task --resume-last/i);
});

test("hooks keep session-end cleanup and stop gating enabled", () => {
  const source = read("hooks/hooks.json");
  assert.match(source, /SessionStart/);
  assert.match(source, /SessionEnd/);
  assert.match(source, /stop-review-gate-hook\.mjs/);
  assert.match(source, /session-lifecycle-hook\.mjs/);
});

test("setup command reports readiness without installing or authenticating", () => {
  const setup = read("commands/setup.md");
  assert.match(setup, /argument-hint:.*--verify/);
  assert.match(setup, /argument-hint:.*--enable-review-gate/);
  assert.match(setup, /antigravity-companion\.mjs" setup/);

  // Setup must not run the installer itself: agy ships as a shell installer, and
  // piping a remote script into a shell is the user's call, not Claude's. The
  // allowlist must not grant the shell access that would make it possible.
  assert.doesNotMatch(setup, /AskUserQuestion/);
  assert.doesNotMatch(setup, /allowed-tools:.*curl/);
  assert.doesNotMatch(setup, /allowed-tools:.*Bash\(npm/);

  // Sign-in is an interactive browser flow, so it must be delegated too.
  assert.match(setup, /terminal outside Claude Code/);
  // The permission gate is the most common cause of an empty review.
  assert.match(setup, /permissions\.allow/);
});
