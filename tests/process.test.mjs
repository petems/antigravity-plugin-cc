import fs from "node:fs";
import process from "node:process";
import test from "node:test";
import assert from "node:assert/strict";

import {
  runCommand,
  runCommandChecked,
  terminateProcessTree
} from "../plugins/antigravity/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: "ERROR: The process \"1234\" not found.",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

// ---------------------------------------------------------------------------
// Signal-terminated commands must not look successful
// ---------------------------------------------------------------------------

test("a signal-terminated command reports a null status, not success", () => {
  // spawnSync sets status=null and signal=<name> when the process is killed.
  // Coercing that to 0 made callers accept truncated stdout as a valid result.
  const result = runCommand(process.execPath, [
    "-e",
    "process.kill(process.pid, 'SIGKILL')"
  ]);
  assert.equal(result.signal, "SIGKILL");
  assert.equal(result.status, null);
  assert.notEqual(result.status, 0);
});

test("runCommandChecked throws when the command was killed by a signal", () => {
  assert.throws(
    () => runCommandChecked(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"]),
    /SIGKILL/
  );
});

test("a clean exit still reports status 0", () => {
  const result = runCommand(process.execPath, ["-e", "process.exit(0)"]);
  assert.equal(result.status, 0);
  assert.equal(result.signal, null);
});

// ---------------------------------------------------------------------------
// Process-group teardown falls back to the direct pid
// ---------------------------------------------------------------------------

test("ESRCH on the process group still tries the direct pid", () => {
  // A child that is not a group leader has no group of its own, so kill(-pid)
  // raises ESRCH while the process is very much alive. `agy` is spawned
  // undetached, so this is the normal case -- giving up here would leak it.
  const calls = [];
  const outcome = terminateProcessTree(4242, {
    platform: "linux",
    killImpl(pid, signal) {
      calls.push(pid);
      if (pid < 0) {
        const error = new Error("no such process group");
        error.code = "ESRCH";
        throw error;
      }
      return true;
    }
  });

  assert.deepEqual(calls, [-4242, 4242], "must attempt the group, then the pid");
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "process");
});

test("delivered is false only when the direct pid is also gone", () => {
  const outcome = terminateProcessTree(4243, {
    platform: "linux",
    killImpl() {
      const error = new Error("no such process");
      error.code = "ESRCH";
      throw error;
    }
  });
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, false);
});

// ---------------------------------------------------------------------------
// Windows shell usage is opt-in, so user values never reach a shell
// ---------------------------------------------------------------------------

test("runCommand does not use a shell unless a caller opts in", () => {
  const source = fs.readFileSync(
    new URL("../plugins/antigravity/scripts/lib/process.mjs", import.meta.url),
    "utf8"
  );
  // git receives user-supplied refs (--base), so a Windows shell here would be
  // a command-injection vector.
  assert.match(source, /options\.shell === true/);
});
