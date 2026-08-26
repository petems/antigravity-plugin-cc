/**
 * Antigravity CLI (`agy`) print-mode client.
 *
 * `agy` has no ACP / JSON-RPC-over-stdio mode, so this replaces the old
 * GeminiAcpClient with the officially supported headless transport:
 *
 *   agy --print --input-format stream-json --output-format stream-json
 *
 * One NDJSON line on stdin starts a turn; the CLI streams `init`,
 * `step_update` and `result` events back on stdout. Session configuration
 * (model, effort, mode, permissions) is fixed at spawn time because print mode
 * has no mid-session control channel.
 *
 * Event shapes here were captured from agy 1.1.17, not taken from the docs --
 * see tests/fixtures/agy/*.ndjson. The docs disagree with reality in several
 * places (`state` is ACTIVE/DONE not RUNNING; `conversation_id` is a sibling of
 * `init` rather than a member of it; tool parameters are PascalCase).
 *
 * To keep the tested downstream state machine (`applySessionUpdate`) intact,
 * this client translates agy events into the ACP-shaped `session/update`
 * notifications that code already understands.
 */
import { spawn } from "node:child_process";
import process from "node:process";

/**
 * Normalized payload returned by AgyClient#prompt.
 *
 * @typedef {object} AgyTurnResult
 * @property {string | null} status Raw agy status (SUCCESS, ERROR, WAITING, ...)
 * @property {string} stopReason Mapped stop reason for the renderer
 * @property {string | null} error Human-readable error, when the status implies one
 * @property {string} response Authoritative final assistant text
 * @property {Record<string, number> | null} usage Cumulative token counts
 * @property {number | null} numTurns
 * @property {number | null} durationSeconds
 * @property {string | null} conversationId agy conversation id, for --conversation
 * @property {Record<string, unknown> | null} structuredOutput Parsed --json-schema result
 * @property {string[]} notices Non-NDJSON lines agy printed to stdout
 * @property {{tool: string, type: string | null, message: string}[]} toolErrors
 */

export const AGY_BIN = "agy";

/** Steps that carry no information for the progress stream. */
const IGNORED_STEP_TYPES = new Set(["user_input", "checkpoint"]);

/**
 * agy tool parameters use PascalCase keys. `TargetFile` is confirmed from a
 * real `write_to_file` call; the snake_case variants are kept because other
 * tools have not been probed yet and extra keys are harmless.
 */
export const TOOL_PATH_PARAM_KEYS = Object.freeze([
  "TargetFile",
  "AbsolutePath",
  "Path",
  "File",
  "absolute_path",
  "path",
  "file_path",
  "filepath"
]);

/**
 * Map an agy `result.status` onto the stopReason vocabulary the renderer uses.
 *
 * NOTE: SUCCESS does not mean the requested work happened -- under `--mode plan`
 * the agent reports SUCCESS after merely writing a plan artifact and asking for
 * approval. Callers must inspect the response, not just the status.
 */
export function mapResultStatus(status) {
  switch (status) {
    case "SUCCESS":
      return { stopReason: "end_turn", error: null };
    case "CANCELED":
      return { stopReason: "cancelled", error: null };
    case "WAITING":
      return {
        stopReason: "waiting",
        error: "agy is waiting for a tool approval that print mode cannot grant."
      };
    case "INTERRUPTED":
      return { stopReason: "interrupted", error: "The agy run was interrupted." };
    case "INVALID":
      return { stopReason: "error", error: "agy rejected the request as invalid." };
    case "ERROR":
      return { stopReason: "error", error: "agy reported an error." };
    default:
      return { stopReason: "error", error: `Unrecognised agy status: ${status}` };
  }
}

/**
 * Build the argv for a print-mode run.
 *
 * `--input-format stream-json` requires `--output-format stream-json`, so the
 * two are always emitted together.
 */
export function buildAgyArgs(options = {}) {
  // Deliberately no `--print`. It takes an OPTIONAL value, so `--print
  // --input-format` makes agy treat "--input-format" as the prompt and exit 2.
  // `--input-format stream-json` already implies non-interactive print mode.
  const args = ["--input-format", "stream-json", "--output-format", "stream-json"];

  if (options.model) args.push("--model", options.model);
  if (options.effort) args.push("--effort", options.effort);
  if (options.mode) args.push("--mode", options.mode);
  if (options.skipPermissions) args.push("--dangerously-skip-permissions");
  if (options.sandbox) args.push("--sandbox");
  if (options.conversationId) args.push("--conversation", options.conversationId);
  if (options.jsonSchema) args.push("--json-schema", options.jsonSchema);
  if (options.disableSlashCommands) args.push("--disable-slash-commands");
  if (options.agent) args.push("--agent", options.agent);

  for (const dir of options.addDirs ?? []) {
    args.push("--add-dir", dir);
  }

  if (options.printTimeout) args.push("--print-timeout", options.printTimeout);

  return args;
}

/** Milliseconds -> the Go duration string `--print-timeout` expects. */
export function formatPrintTimeout(timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return null;
  return `${Math.ceil(timeoutMs / 1000)}s`;
}

export class AgyClient {
  /**
   * @param {string} cwd
   * @param {object} options
   */
  constructor(cwd, options = {}) {
    this.cwd = cwd;
    this.options = options;
    // Stamped onto every synthesized update so the downstream capture state
    // machine can filter by session without waiting for `init`.
    this.sessionKey = options.sessionKey ?? "agy-session";
    this.transport = "print";
    this.stderr = "";
    this.closed = false;
    this.conversationId = null;
    this.initInfo = null;
    this.lastResult = null;
    this.lineBuffer = "";
    this.notificationHandler = null;
    this.toolStepsSeen = new Set();
    /** Non-NDJSON lines agy printed to stdout (permission notices, warnings). */
    this.notices = [];
    /** Tool calls agy reported as errored, usually permission denials. */
    this.toolErrors = [];
    /** @type {null | ((value: any) => void)} */
    this.resolveTurn = null;
    /** @type {null | ((reason: any) => void)} */
    this.rejectTurn = null;

    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  static async connect(cwd, options = {}) {
    const client = new AgyClient(cwd, options);
    await client.start();
    return client;
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  async start() {
    const args = buildAgyArgs(this.options);

    this.proc = spawn(this.options.bin ?? AGY_BIN, args, {
      cwd: this.cwd,
      env: this.options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      // Deliberately NOT detached. The old ACP client needed its own process
      // group because `gemini` was a Node shebang that re-exec'd a child, so
      // signalling the wrapper left the real process orphaned. `agy` is a single
      // native binary, so staying in the caller's process group is both
      // sufficient and necessary: job cancellation works by
      // terminateProcessTree(job.pid), which would not reach a detached child.
      windowsHide: true
    });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stdout.on("data", (chunk) => this.handleChunk(chunk));
    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    // agy can exit before a prompt line is flushed -- notably when it rejects
    // the argv and exits 2. Node emits 'error' on the stream as well as passing
    // it to the write callback, and with no listener that becomes an uncaught
    // exception that kills the companion, so the caller never sees the failure.
    this.proc.stdin.on("error", (error) => {
      const reject = this.rejectTurn;
      this.resolveTurn = null;
      this.rejectTurn = null;
      if (reject) reject(error);
    });

    this.proc.on("error", (error) => this.handleExit(error));
    this.proc.on("exit", (code, signal) => {
      const failed = code !== 0 && !this.closed;
      this.handleExit(
        failed
          ? new Error(
              `agy exited unexpectedly (${signal ? `signal ${signal}` : `exit ${code}`}).` +
                (this.stderr.trim() ? ` ${this.stderr.trim()}` : "")
            )
          : null
      );
    });
  }

  /** Split stdout into NDJSON lines, tolerating chunk boundaries mid-line. */
  handleChunk(chunk) {
    this.lineBuffer += chunk;
    let index = this.lineBuffer.indexOf("\n");
    while (index !== -1) {
      const line = this.lineBuffer.slice(0, index);
      this.lineBuffer = this.lineBuffer.slice(index + 1);
      this.handleLine(line);
      index = this.lineBuffer.indexOf("\n");
    }
  }

  handleLine(line) {
    if (!line.trim()) return;

    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // agy interleaves human-readable notices with NDJSON on stdout, and they
      // carry the only explanation for some failures -- notably the "jetski: no
      // output produced ... auto-denied" line when a tool hits the permission
      // gate. Keep them instead of dropping them, or a denied run looks like a
      // silent empty success.
      const notice = line.trim();
      if (notice) this.notices.push(notice);
      return;
    }

    this.handleEvent(message);
  }

  handleEvent(message) {
    switch (message?.event) {
      case "init":
        // conversation_id is a sibling of `init`, not a member of it.
        this.conversationId = message.conversation_id ?? null;
        this.initInfo = message.init ?? null;
        return;
      case "step_update":
        this.handleStepUpdate(message.step_update ?? {});
        return;
      case "result":
        this.handleResult(message.result ?? {});
        return;
      default:
        return;
    }
  }

  emitUpdate(update) {
    if (!this.notificationHandler) return;
    this.notificationHandler({
      method: "session/update",
      params: { sessionId: this.sessionKey, update }
    });
  }

  handleStepUpdate(step) {
    if (step.conversation_id && !this.conversationId) {
      this.conversationId = step.conversation_id;
    }

    const type = step.step_type;
    if (!type || IGNORED_STEP_TYPES.has(type)) return;

    if (type === "agent_response") {
      // text_delta is a genuine delta; the downstream state machine accumulates.
      if (typeof step.text_delta === "string" && step.text_delta) {
        this.emitUpdate({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: step.text_delta }
        });
      }
      return;
    }

    if (type === "thinking" || type === "agent_thought") {
      // Not observed in captured traces (thinking_tokens was 0). Handled
      // defensively so reasoning shows up if a higher-effort run emits it.
      const text = step.text_delta ?? step.thought ?? step.text;
      if (typeof text === "string" && text) {
        this.emitUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
      }
      return;
    }

    if (type === "tool") {
      const info = step.tool_info ?? {};
      if (info.error) {
        this.toolErrors.push({
          tool: step.tool_name ?? info.name ?? "tool",
          type: info.error.type ?? null,
          message: info.error.message ?? String(info.error)
        });
      }
      const toolCallId = `step-${step.step_index}`;
      const toolCall = {
        toolCallId,
        title: info.name ?? step.tool_name ?? "tool",
        kind: step.tool_name ?? info.name ?? "tool",
        status: step.state === "DONE" ? "completed" : "in_progress",
        rawInput: info.parameters ?? null
      };

      // agy sends the same step_index twice (ACTIVE then DONE); the first is a
      // new call, the second an update.
      const seen = this.toolStepsSeen.has(toolCallId);
      this.toolStepsSeen.add(toolCallId);
      this.emitUpdate({
        sessionUpdate: seen ? "tool_call_update" : "tool_call",
        toolCall
      });
    }
  }

  handleResult(result) {
    if (result.conversation_id && !this.conversationId) {
      this.conversationId = result.conversation_id;
    }

    this.lastResult = result;
    const mapped = mapResultStatus(result.status);

    const response = typeof result.response === "string" ? result.response : "";

    // agy reports SUCCESS even when every tool was auto-denied and it produced
    // nothing at all. Treat an empty response as a failure and attach the
    // notice/denial text, which is the only actionable explanation available.
    // agy sets result.error on hard failures (e.g. "authentication failed or
    // timed out"), which is more specific than anything mapped from the status.
    let error = typeof result.error === "string" && result.error ? result.error : mapped.error;
    let stopReason = mapped.stopReason;
    if (!error && !response.trim() && !result.structured_output) {
      const denied = this.toolErrors.filter((e) => /permission/i.test(e.message));
      const detail = this.notices.join(" ") || denied.map((e) => e.message).join("; ");
      error = detail
        ? `agy produced no output. ${detail}`
        : "agy produced no output and gave no reason.";
      stopReason = denied.length > 0 ? "permission_denied" : "empty";
    }

    const payload = {
      status: result.status ?? null,
      stopReason,
      error,
      response,
      // Present when --json-schema is used; already validated and parsed by agy,
      // so callers should prefer this over scraping JSON out of the prose.
      structuredOutput: result.structured_output ?? null,
      usage: result.usage ?? null,
      numTurns: result.num_turns ?? null,
      durationSeconds: result.duration_seconds ?? null,
      conversationId: this.conversationId,
      notices: [...this.notices],
      toolErrors: [...this.toolErrors]
    };

    const resolve = this.resolveTurn;
    this.resolveTurn = null;
    this.rejectTurn = null;
    resolve?.(payload);
  }

  handleExit(error) {
    if (this.exitResolved) return;
    this.exitResolved = true;

    const reject = this.rejectTurn;
    this.resolveTurn = null;
    this.rejectTurn = null;
    if (reject && error) reject(error);
    else if (reject) reject(new Error("agy exited before returning a result."));

    this.resolveExit(undefined);
  }

  /**
   * Run one turn. Resolves with the normalized `result` payload.
   * @param {string} text
   */
  prompt(text) {
    if (this.closed) {
      return Promise.reject(new Error("agy client is closed."));
    }
    if (this.resolveTurn) {
      return Promise.reject(new Error("An agy turn is already in flight."));
    }

    return new Promise((resolve, reject) => {
      this.resolveTurn = resolve;
      this.rejectTurn = reject;

      const line = `${JSON.stringify({ event: "user", message: { content: text } })}\n`;
      const stdin = this.proc?.stdin;
      if (!stdin) {
        this.resolveTurn = null;
        this.rejectTurn = null;
        reject(new Error("agy stdin is not available."));
        return;
      }

      stdin.write(line, (error) => {
        if (error) {
          this.resolveTurn = null;
          this.rejectTurn = null;
          reject(error);
        }
      });
    });
  }

  async close() {
    if (this.closed) {
      await this.exitPromise;
      return;
    }
    this.closed = true;

    const proc = this.proc;
    if (proc && proc.exitCode === null && !proc.killed) {
      try {
        proc.stdin.end();
      } catch {
        /* already closed */
      }

      const killChild = (signal) => {
        if (!this.proc || this.proc.exitCode !== null) return;
        try {
          this.proc.kill(signal);
        } catch {
          /* already gone */
        }
      };

      const term = setTimeout(() => killChild("SIGTERM"), 50);
      term.unref?.();
      const kill = setTimeout(() => killChild("SIGKILL"), 750);
      kill.unref?.();
    }

    await this.exitPromise;
  }
}
