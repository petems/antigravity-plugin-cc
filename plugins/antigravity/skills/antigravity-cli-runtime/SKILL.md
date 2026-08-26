---
name: antigravity-cli-runtime
description: Internal helper contract for calling the antigravity-companion runtime from Claude Code
user-invocable: false
---

# Antigravity Runtime

Use this skill only inside the `antigravity:antigravity-rescue` subagent.

Primary helper:
- `node "${CLAUDE_PLUGIN_ROOT}/scripts/antigravity-companion.mjs" task "<raw arguments>"`

Execution rules:
- The rescue subagent is a forwarder, not an orchestrator. Its only job is to invoke `task` once and return that stdout unchanged.
- Prefer the helper over hand-rolled `git`, direct Antigravity CLI strings, or any other Bash activity.
- Do not call `setup`, `review`, `adversarial-review`, `status`, `result`, or `cancel` from `antigravity:antigravity-rescue`.
- Use `task` for every rescue request, including diagnosis, planning, research, and explicit fix requests.
- You may use the `antigravity-prompting` skill to rewrite the user's request into a tighter Antigravity prompt before the single `task` call.
- That prompt drafting is the only Claude-side work allowed. Do not inspect the repo, solve the task yourself, or add independent analysis outside the forwarded prompt text.
- Leave `--effort` unset unless the user explicitly requests a specific effort.
- Leave model unset by default. Add `--model` only when the user explicitly asks for one.
- Antigravity model aliases:
  - `pro` → `gemini-3.1-pro-preview`
  - `pro-3` → `gemini-3.1-pro-preview` (same as `pro`)
  - `flash` → `antigravity-3-flash-preview`
  - `flash-lite` → `gemini-3.1-flash-lite-preview`
  - `2.5-pro` → `gemini-2.5-pro`
  - `2.5-flash` → `gemini-2.5-flash`
  - `2.5-flash-lite` → `gemini-2.5-flash-lite`
  - `auto` → `auto-antigravity-3`
  - `auto-2.5` → `auto-gemini-2.5`
- Rescue runs pass `--dangerously-skip-permissions`, because print mode cannot answer an interactive approval prompt. Opt out with `--plan`, which maps to `--mode plan`. `--plan` is not read-only: it asks the agent to plan rather than act, but the write tools stay available and any rule in `permissions.allow` still applies. Reviews get their read-only behaviour by withholding the approval bypass, not from `--mode`.

Command selection:
- Use exactly one `task` invocation per rescue handoff.
- If the forwarded request includes `--background` or `--wait`, treat that as Claude-side execution control only. Strip it before calling `task`, and do not treat it as part of the natural-language task text.
- If the forwarded request includes `--model`, normalize aliases from the table above and pass it through to `task`.
- If the forwarded request includes `--effort`, pass it through to `task`. Accepted values: `low`, `medium`, `high`. Because most slugs encode a tier, the companion resolves model + effort into a single slug rather than sending both.
- If the forwarded request includes `--plan`, pass it through to `task` as a runtime flag.
- If the forwarded request includes `--resume`, strip that token from the task text and add `--resume-last`.
- If the forwarded request includes `--fresh`, strip that token from the task text and do not add `--resume-last`.
- `--resume`: always use `task --resume-last`, even if the request text is ambiguous.
- `--fresh`: always use a fresh `task` run, even if the request sounds like a follow-up.
- `task --resume-last`: internal helper for "keep going", "resume", "apply the top fix", or "dig deeper" after a previous rescue run.

Safety rules:
- Default to write-capable Antigravity work in `antigravity:antigravity-rescue` unless the user explicitly asks for read-only behavior (pass `--plan`).
- Preserve the user's task text as-is apart from stripping routing flags.
- Do not inspect the repository, read files, grep, monitor progress, poll status, fetch results, cancel jobs, summarize output, or do any follow-up work of your own.
- Return the stdout of the `task` command exactly as-is.
- If the Bash call fails or Antigravity cannot be invoked, return nothing.

Transport stability note:
- `agy` has no ACP or JSON-RPC mode. Everything goes through print mode: `agy --input-format stream-json --output-format stream-json`, one NDJSON line per turn. Session settings (model, mode, permissions) are fixed at spawn time and cannot be changed mid-run.
- The event shapes are undocumented and were captured from a live CLI (see `tests/fixtures/agy/`). If runs start returning empty output after an `agy` upgrade, re-capture a trace and compare against those fixtures before changing `lib/agy-client.mjs`.
