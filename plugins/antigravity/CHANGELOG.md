# Changelog

## 1.0.0

- First public release as a standalone open-source repository.
- Fixed Codex leftover references in stop-review-gate prompt.
- Aligned model alias documentation with verified Antigravity CLI model IDs.
- Added comprehensive README, test suite, CI/CD, and version management tooling.
- Consolidated general-purpose delegation into `/antigravity:rescue` (removed standalone `/antigravity:delegate`).
- Removed hardcoded `DEFAULT_MODEL` fallback; Antigravity now picks its own default when `--model` is unset.
- Fixed remaining `!antigravity` / `GEMINI_API_KEY` auth remediation strings in stop-gate and settings discovery.
- Hardened `.gitignore` to ignore `.antigravity/` and `.env.*` (prevents accidental credential commits).
- Added `/reload-plugins` to README install flow (matches upstream baseline).
- Removed `--worktree` flag (ACP mode does not support Antigravity's `-w` worktree creation).
- Fixed setup auth guidance to use `antigravity auth` instead of nonexistent `!antigravity auth`.
- Added ACP capability probe to readiness check (catches incompatible Antigravity builds).
- Fixed stop-gate auth remediation to use `/antigravity:setup` instead of generic `GEMINI_API_KEY` suggestion.
- Fixed stop-gate review sessions polluting rescue resume state (`--resume` no longer picks up gate threads).
- Fixed `setup --verify` hanging against live Antigravity CLI (switched to async spawn, added `mcpServers: []`).
- Removed false ACP filesystem capabilities (client no longer advertises unimplemented `readTextFile`/`writeTextFile`).
- Added runtime test coverage for stop-gate exclusion, ACP capabilities, and verify connectivity.

## 0.1.0

- Initial version of the Antigravity plugin for Claude Code.
- Codex-parity architecture: background jobs, workspace-keyed state,
  ACP broker for multiplexed concurrent sessions, Stop-hook review gate,
  `/antigravity:setup`, `/antigravity:rescue`, `/antigravity:review`,
  `/antigravity:adversarial-review`, `/antigravity:status`, `/antigravity:result`,
  `/antigravity:cancel` commands.
- `antigravity-rescue` subagent (Bash-only forwarder) with default `--yolo --sandbox`.
- Integrates with Google's Antigravity CLI via `antigravity --acp` (JSON-RPC 2.0 over stdio).
