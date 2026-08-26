# agy stream-json fixtures

Real `agy` output, captured live and scrubbed (home paths replaced, conversation
ids zeroed). The event shapes are undocumented, so these are the reference for
`lib/agy-client.mjs`.

| Fixture | agy | What it captures |
|---|---|---|
| `trace-trivial.ndjson` | 1.1.21 | Minimal turn: `init`, `agent_response` deltas, `result` |
| `trace-json-schema.ndjson` | 1.1.21 | `--json-schema` run, showing `result.structured_output` |
| `trace-permission-denied.ndjson` | 1.1.21 | Every tool auto-denied: `SUCCESS` with an empty response, plus the plain-text `jetski:` notice |
| `trace-plan-mode-tool-call.ndjson` | 1.1.17 | `--mode plan` writing a plan artifact and deferring; the `tool` step pair with PascalCase `TargetFile`. Retained deliberately: this is why reviews do not use plan mode. |

## Regenerating

```sh
cd "$(mktemp -d)"
echo '{"event":"user","message":{"content":"Reply with exactly: OK"}}' \
  | agy --input-format stream-json --output-format stream-json --model gemini-3.7-flash-low
```

Do not pass `--print`: it takes an optional value and will swallow the next flag.

Shapes drift between releases. 1.1.21 dropped the `checkpoint` step that 1.1.17
emitted and split `agent_response` into more deltas, so assert on reassembled
text rather than on chunk counts.
