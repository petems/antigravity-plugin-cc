import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, writeExecutable } from "./helpers.mjs";

const SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../plugins/antigravity/scripts/lib/antigravity.mjs"
);

/**
 * Antigravity keeps credentials in the OS keyring, so readiness is probed by
 * running the CLI rather than by reading a settings file:
 *
 *   agy --version  -> binary present
 *   agy models     -> exit 0 signed in, exit 1 needs sign-in
 *
 * These tests stand up a fake `agy` on PATH so the probe logic can be exercised
 * without credentials or network access. The fake also logs every subcommand it
 * receives, which lets us assert *which* probe was used.
 */
function withFakeAgy({ modelsBody = 'echo "gemini-3.6-flash-medium"', installBinary = true, env = {}, fn = "getAntigravityAuthStatus", options = "{ env: process.env }" } = {}) {
  const tmpHome = makeTempDir("auth-test-");
  const binDir = path.join(tmpHome, "bin");
  fs.mkdirSync(binDir);

  const callLog = path.join(tmpHome, "calls.log");

  if (installBinary) {
    writeExecutable(
      path.join(binDir, "agy"),
      [
        "#!/bin/sh",
        `echo "$@" >> ${JSON.stringify(callLog)}`,
        'case "$1" in',
        '  --version) echo "1.1.17" ;;',
        `  models) ${modelsBody} ;;`,
        '  *) echo "unexpected subcommand: $1" >&2; exit 64 ;;',
        "esac"
      ].join("\n")
    );
  }

  const wrapper = [
    `import { ${fn} } from ${JSON.stringify(SCRIPT)};`,
    `const result = await ${fn}(process.cwd(), ${options});`,
    `process.stdout.write(JSON.stringify(result));`
  ].join("\n");
  const wrapperFile = path.join(tmpHome, "probe.mjs");
  fs.writeFileSync(wrapperFile, wrapper);

  const { stdout, stderr } = spawnSync(process.execPath, [wrapperFile], {
    cwd: tmpHome,
    env: {
      ...env,
      HOME: tmpHome,
      // Deliberately a bare PATH so the real `agy` on this machine can never be
      // picked up and turn these into live, credit-burning calls.
      PATH: `${binDir}:/usr/bin:/bin`,
      NODE_NO_WARNINGS: "1"
    },
    encoding: "utf8",
    timeout: 10000
  });

  const calls = fs.existsSync(callLog) ? fs.readFileSync(callLog, "utf8").trim().split("\n") : [];
  return { result: stdout ? JSON.parse(stdout) : {}, stderr, calls };
}

test("reports unavailable when the agy binary is missing", () => {
  const { result } = withFakeAgy({ installBinary: false });
  assert.equal(result.available, false);
  assert.equal(result.loggedIn, false);
  assert.equal(result.source, "availability");
});

test("`agy models` exiting 0 means signed in", () => {
  const { result } = withFakeAgy();
  assert.equal(result.available, true);
  assert.equal(result.loggedIn, true);
  assert.equal(result.source, "agy-models");
  assert.equal(result.authMethod, "keyring");
  assert.equal(result.provider, "antigravity");
});

test("GEMINI_API_KEY is reported as the auth method when signed in", () => {
  const { result } = withFakeAgy({ env: { GEMINI_API_KEY: "test-key" } });
  assert.equal(result.loggedIn, true);
  assert.equal(result.authMethod, "gemini-api-key");
});

test("`agy models` exiting 1 with a sign-in prompt yields the sign-in hint", () => {
  const { result } = withFakeAgy({
    modelsBody: 'echo "Error: Please sign in to view available models." >&2; exit 1'
  });
  assert.equal(result.available, true);
  assert.equal(result.loggedIn, false);
  assert.match(result.detail, /Not signed in to Antigravity/);
  assert.match(result.detail, /complete the Google sign-in/);
});

test("a non-auth `agy models` failure surfaces the CLI message instead of the sign-in hint", () => {
  const { result } = withFakeAgy({
    modelsBody: 'echo "network unreachable" >&2; exit 2'
  });
  assert.equal(result.loggedIn, false);
  assert.match(result.detail, /network unreachable/);
  assert.doesNotMatch(result.detail, /Not signed in/);
});

test("a hanging `agy models` times out instead of blocking forever", () => {
  const { result } = withFakeAgy({
    modelsBody: "sleep 30",
    options: "{ env: process.env, timeout: 500 }"
  });
  assert.equal(result.loggedIn, false);
  assert.match(result.detail, /timed out/);
});

test("auth is probed with `agy models`, never with `agy agents`", () => {
  // `agy agents` exits 0 even when unauthenticated, so using it as an auth probe
  // would report every unauthenticated user as signed in.
  const { calls } = withFakeAgy();
  assert.ok(
    calls.some((line) => line.startsWith("models")),
    `expected an \`agy models\` call, got: ${JSON.stringify(calls)}`
  );
  assert.ok(
    !calls.some((line) => line.startsWith("agents")),
    `\`agy agents\` must not be used as an auth probe, got: ${JSON.stringify(calls)}`
  );
});

test("verifyAntigravityConnectivity confirms a live backend round-trip", () => {
  const { result } = withFakeAgy({ fn: "verifyAntigravityConnectivity", options: "{}" });
  assert.equal(result.verified, true);
  assert.match(result.detail, /reached the Antigravity backend/);
});

test("verifyAntigravityConnectivity fails closed when sign-in is required", () => {
  const { result } = withFakeAgy({
    fn: "verifyAntigravityConnectivity",
    options: "{}",
    modelsBody: 'echo "Please sign in to view available models." >&2; exit 1'
  });
  assert.equal(result.verified, false);
  assert.match(result.detail, /Not signed in to Antigravity/);
});

test("verifyAntigravityConnectivity fails closed when the binary is missing", () => {
  const { result } = withFakeAgy({ fn: "verifyAntigravityConnectivity", options: "{}", installBinary: false });
  assert.equal(result.verified, false);
  assert.match(result.detail, /not available/);
});

// ---------------------------------------------------------------------------
// agy permission allowlist: a broad `permissions.allow` defeats `--mode plan`
// ---------------------------------------------------------------------------

function permissionRisk(settings) {
  const dir = makeTempDir("agy-perms-");
  const settingsFile = path.join(dir, "settings.json");
  if (settings !== undefined) {
    fs.writeFileSync(settingsFile, typeof settings === "string" ? settings : JSON.stringify(settings));
  }

  const wrapper = path.join(dir, "probe.mjs");
  fs.writeFileSync(
    wrapper,
    [
      `import { getAgyPermissionRisk } from ${JSON.stringify(SCRIPT)};`,
      `process.stdout.write(JSON.stringify(getAgyPermissionRisk({ settingsFile: ${JSON.stringify(settingsFile)} })));`
    ].join("\n")
  );

  const { stdout } = spawnSync(process.execPath, [wrapper], {
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, NODE_NO_WARNINGS: "1" }
  });
  return JSON.parse(stdout);
}

test("a missing agy settings file means reads are blocked", () => {
  const risk = permissionRisk(undefined);
  assert.equal(risk.exists, false);
  assert.equal(risk.blocksReads, true);
  assert.deepEqual(risk.writeCapable, []);
});

test("file-writing rules are flagged as write-capable", () => {
  const risk = permissionRisk({
    permissions: { allow: ["write_file(src/)", "sed_file(.)", "read_file(.)"] }
  });
  assert.deepEqual(risk.writeCapable, ["write_file(src/)", "sed_file(.)"]);
});

test("shell rules are reported separately, since they are dual-use", () => {
  // Reviews need command(git) to read a diff, but it also permits git checkout.
  const risk = permissionRisk({
    permissions: { allow: ["command(git)", "run_terminal(npm test)"] }
  });
  assert.deepEqual(risk.execCapable, ["command(git)", "run_terminal(npm test)"]);
  assert.deepEqual(risk.writeCapable, []);
});

test("an empty allowlist blocks reads, so reviews would return nothing", () => {
  // Headless agy auto-denies anything without a rule, including read_file.
  const risk = permissionRisk({ permissions: { allow: [] } });
  assert.equal(risk.exists, true);
  assert.equal(risk.blocksReads, true);
  assert.deepEqual(risk.writeCapable, []);
});

test("a shell-only allowlist still blocks reads", () => {
  // command(git) does not permit read_file/list_dir/grep_search, so it must not
  // suppress the warning: reviews would still auto-deny and return nothing.
  const risk = permissionRisk({ permissions: { allow: ["command(git)"] } });
  assert.deepEqual(risk.execCapable, ["command(git)"]);
  assert.equal(risk.blocksReads, true);
});

test("a read rule unblocks reviews", () => {
  const risk = permissionRisk({ permissions: { allow: ["read_file(.)"] } });
  assert.equal(risk.blocksReads, false);
});

test("toolPermission always-proceed unblocks reads without explicit rules", () => {
  const risk = permissionRisk({ toolPermission: "always-proceed", permissions: { allow: [] } });
  assert.equal(risk.blocksReads, false);
});

test("unreadable agy settings degrade safely instead of throwing", () => {
  const risk = permissionRisk("{ not json");
  assert.equal(risk.unreadable, true);
  assert.deepEqual(risk.writeCapable, []);
});
