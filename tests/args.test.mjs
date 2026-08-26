import test from "node:test";
import assert from "node:assert/strict";

import { parseArgs, splitRawArgumentString } from "../plugins/antigravity/scripts/lib/args.mjs";

/**
 * Regressions in option parsing. Both bugs here were silent: the wrong value was
 * used and nothing reported a problem.
 */

test("an inline value containing = is kept whole", () => {
  // JS split with a limit truncates rather than keeping the remainder the way
  // Python's maxsplit does, so "cwd=/a=b" previously became "/a".
  const { options } = parseArgs(["--cwd=/tmp/a=b/c"], { valueOptions: ["cwd"] });
  assert.equal(options.cwd, "/tmp/a=b/c");
});

test("an inline value that is just = is preserved", () => {
  const { options } = parseArgs(["--cwd=="], { valueOptions: ["cwd"] });
  assert.equal(options.cwd, "=");
});

test("an option with no inline value still consumes the next argument", () => {
  const { options } = parseArgs(["--cwd", "/tmp/x"], { valueOptions: ["cwd"] });
  assert.equal(options.cwd, "/tmp/x");
});

test("an empty inline value stays empty rather than consuming the next argument", () => {
  const { options, positionals } = parseArgs(["--cwd=", "keepme"], {
    valueOptions: ["cwd"]
  });
  assert.equal(options.cwd, "");
  assert.deepEqual(positionals, ["keepme"]);
});

test("boolean options still accept =false", () => {
  const { options } = parseArgs(["--json=false", "--write"], {
    booleanOptions: ["json", "write"]
  });
  assert.equal(options.json, false);
  assert.equal(options.write, true);
});

// ---------------------------------------------------------------------------
// Shell-like tokenizer
// ---------------------------------------------------------------------------

test("backslashes survive inside single quotes", () => {
  // POSIX shells treat a backslash literally inside single quotes, so a quoted
  // Windows path must keep its separators.
  const tokens = splitRawArgumentString(String.raw`--cwd 'C:\Users\foo'`);
  assert.deepEqual(tokens, ["--cwd", String.raw`C:\Users\foo`]);
});

test("backslashes still escape outside quotes and inside double quotes", () => {
  assert.deepEqual(splitRawArgumentString(String.raw`a\ b`), ["a b"]);
  assert.deepEqual(splitRawArgumentString(String.raw`"a\"b"`), ['a"b']);
});

test("quoted whitespace does not split tokens", () => {
  assert.deepEqual(splitRawArgumentString(`--prompt 'fix the bug'`), ["--prompt", "fix the bug"]);
});
