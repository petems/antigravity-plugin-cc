/**
 * Antigravity runtime adapter. Mirrors the codex.mjs contract so
 * antigravity-companion.mjs can call runAntigravityTurn / runAntigravityReview
 * without caring about transport details. The transport itself lives in
 * agy-client.mjs (`agy` print mode over NDJSON).
 *
 * @typedef {((update: string | { message: string, phase?: string | null, sessionId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import { AgyClient, formatPrintTimeout, TOOL_PATH_PARAM_KEYS } from "./agy-client.mjs";
import { binaryAvailable } from "./process.mjs";
import { resolveStateDir } from "./state.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const TASK_SESSION_PREFIX = "Antigravity Companion Task";
export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current session state. Pick the next highest-value step and follow through until the task is resolved.";

const DEFAULT_TASK_TIMEOUT_MS = 30 * 60 * 1000;

function resolveTaskTimeoutMs() {
  const raw = process.env.ANTIGRAVITY_TASK_TIMEOUT_MS;
  if (!raw) return DEFAULT_TASK_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TASK_TIMEOUT_MS;
  return parsed;
}

// agy conversation ids replace ACP session ids; the old index is not portable.
const TASK_SESSION_INDEX_FILE = ".antigravity-conversations.json";

// agy exposes reasoning effort directly as `--effort low|medium|high`, so unlike
// the ACP path this is passed through rather than silently dropped. Note that
// most agy model slugs also bake an effort tier into the name
// (e.g. gemini-3.7-flash-medium); an explicit --effort wins.
const VALID_EFFORTS = new Set(["low", "medium", "high"]);

export function cleanAntigravityStderr(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => {
      if (!line) {
        return false;
      }
      // Drop known Antigravity CLI startup warnings that leak to stderr but do not
      // indicate a real failure for the ACP session.
      if (line.startsWith("MCP server ")) return false;
      if (line.startsWith("Prompt with name ") && line.includes(" is already registered")) return false;
      if (line.startsWith("Tool with name ") && line.includes(" is already registered")) return false;
      if (line.startsWith("Skill ") && line.includes(" is overriding the built-in skill")) return false;
      if (line.startsWith("[STARTUP] Phase ")) return false;
      if (line.startsWith("[DEBUG] ")) return false;
      return true;
    })
    .join("\n");
}

function shorten(text, limit = 72) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function buildTaskSessionName(prompt) {
  const excerpt = shorten(prompt, 56);
  return excerpt ? `${TASK_SESSION_PREFIX}: ${excerpt}` : TASK_SESSION_PREFIX;
}

function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) return;
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function emitLogEvent(onProgress, options = {}) {
  if (!onProgress) return;
  onProgress({
    message: options.message ?? "",
    phase: options.phase ?? null,
    stderrMessage: options.stderrMessage ?? null,
    logTitle: options.logTitle ?? null,
    logBody: options.logBody ?? null
  });
}

function createTurnCaptureState(sessionId, options = {}) {
  let resolveCompletion;
  let rejectCompletion;
  const completion = new Promise((resolve, reject) => {
    resolveCompletion = resolve;
    rejectCompletion = reject;
  });

  return {
    sessionId,
    turnId: null,
    completion,
    resolveCompletion,
    rejectCompletion,
    completed: false,
    stopReason: null,
    lastAgentMessage: "",
    agentMessageBuffer: "",
    thoughts: [],
    toolCalls: new Map(),
    touchedFiles: new Set(),
    error: null,
    onProgress: options.onProgress ?? null
  };
}

function collectToolTouchedFiles(state, toolCall) {
  // Heuristic: when Antigravity reports a tool_call or tool_call_update with a
  // file-writing kind, try to pull a path out of rawInput/rawOutput.
  const rawInput = toolCall?.rawInput;
  if (rawInput && typeof rawInput === "object") {
    for (const key of TOOL_PATH_PARAM_KEYS) {
      const value = rawInput[key];
      if (typeof value === "string" && value) {
        state.touchedFiles.add(value);
      }
    }
  }
}

function applySessionUpdate(state, params) {
  if (!params || params.sessionId !== state.sessionId) return;
  const update = params.update ?? {};
  const kind = update.sessionUpdate;

  switch (kind) {
    case "agent_message_chunk": {
      const text =
        (typeof update.content === "object" && typeof update.content?.text === "string"
          ? update.content.text
          : "") ||
        (typeof update.text === "string" ? update.text : "");
      if (text) {
        state.agentMessageBuffer += text;
      }
      break;
    }
    case "agent_thought_chunk": {
      const text =
        (typeof update.content === "object" && typeof update.content?.text === "string"
          ? update.content.text
          : "") ||
        (typeof update.thought === "string" ? update.thought : "") ||
        (typeof update.text === "string" ? update.text : "");
      if (text) {
        state.thoughts.push(text.trim());
        emitLogEvent(state.onProgress, {
          message: `Reasoning: ${shorten(text, 96)}`,
          phase: "investigating"
        });
      }
      break;
    }
    case "tool_call": {
      const toolCall = update.toolCall ?? update;
      if (toolCall?.toolCallId) {
        state.toolCalls.set(toolCall.toolCallId, toolCall);
      }
      collectToolTouchedFiles(state, toolCall);
      const title = toolCall?.title || toolCall?.kind || "tool";
      emitProgress(state.onProgress, `Tool call: ${shorten(title, 96)}`, "investigating");
      break;
    }
    case "tool_call_update": {
      const toolCall = update.toolCall ?? update;
      if (toolCall?.toolCallId) {
        state.toolCalls.set(toolCall.toolCallId, {
          ...(state.toolCalls.get(toolCall.toolCallId) ?? {}),
          ...toolCall
        });
      }
      collectToolTouchedFiles(state, toolCall);
      const status = toolCall?.status ?? "updated";
      const title = toolCall?.title || toolCall?.kind || "tool";
      emitProgress(state.onProgress, `Tool ${status}: ${shorten(title, 96)}`, "investigating");
      break;
    }
    case "plan":
      emitProgress(state.onProgress, "Plan updated.", "starting");
      break;
    case "available_commands_update":
      // Ignore — the available-commands list is informational.
      break;
    case "user_message_chunk":
      // Echo of the user prompt; ignore.
      break;
    default:
      break;
  }
}

function completeTurn(state, stopReason, turn = null) {
  if (state.completed) return;
  state.completed = true;
  state.stopReason = stopReason ?? "end_turn";
  if (state.agentMessageBuffer) {
    state.lastAgentMessage = state.agentMessageBuffer;
  }
  state.resolveCompletion(state);
}

async function captureTurn(client, sessionId, startRequest, options = {}) {
  const state = createTurnCaptureState(sessionId, options);
  const previousHandler = client.notificationHandler;

  client.setNotificationHandler((message) => {
    if (message.method === "session/update") {
      if (message.params?.sessionId === state.sessionId) {
        applySessionUpdate(state, message.params);
      } else if (previousHandler) {
        previousHandler(message);
      }
      return;
    }
    if (previousHandler) previousHandler(message);
  });

  const timeoutMs = resolveTaskTimeoutMs();
  let timeoutHandle = null;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(
        new Error(
          `Antigravity turn exceeded ${timeoutMs}ms timeout. Override with ANTIGRAVITY_TASK_TIMEOUT_MS.`
        )
      );
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([startRequest(), timeoutPromise]);
    const stopReason = response?.stopReason ?? "end_turn";
    completeTurn(state, stopReason);
    return await state.completion;
  } catch (error) {
    if (!state.completed) {
      state.error = error;
      completeTurn(state, "error");
    }
    throw error;
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    client.setNotificationHandler(previousHandler ?? null);
  }
}

/**
 * Resolve plugin-level session options into agy argv options.
 *
 * agy has no mid-session control channel, so mode/model/effort are fixed at
 * spawn time. That is stricter than the ACP path (nothing can be renegotiated
 * mid-run) but it is also unverifiable: agy reports `permission_mode` from its
 * own settings, and `--mode plan` is honoured by agent convention rather than by
 * removing the write tools. See getAgyPermissionRisk for the gap this leaves.
 */
export function resolveAgySessionOptions(cwd, options = {}) {
  const readOnly = options.sandbox === "read-only" || options.approvalMode === "plan";
  const write = options.approvalMode === "yolo" || options.sandbox === "workspace-write";

  const resolved = {
    sessionKey: options.sessionKey ?? "agy-session",
    model: options.model ?? null,
    effort: options.effort && VALID_EFFORTS.has(options.effort) ? options.effort : null,
    // Only set for explicit plan requests. Read-only is enforced by withholding
    // the approval bypass, not by --mode.
    mode: options.approvalMode === "plan" ? "plan" : write ? "accept-edits" : null,
    // Never set for read-only runs: an approval bypass is the one thing that
    // would let a "review" edit the workspace.
    skipPermissions: write && !readOnly,
    sandbox: Boolean(options.sandbox === "workspace-write" && options.useSandbox),
    conversationId: options.resumeSessionId ?? null,
    jsonSchema: options.jsonSchema ?? null,
    agent: options.agent ?? null,
    // MANDATORY. agy does not adopt the process cwd as its workspace: without an
    // explicit --add-dir it searches and edits inside its own scratch directory
    // (~/.gemini/antigravity-cli/scratch), then reports SUCCESS having changed
    // nothing in the repo. Verified against agy 1.1.21.
    addDirs: [cwd, ...(options.addDirs ?? [])].filter(Boolean),
    printTimeout: formatPrintTimeout(resolveTaskTimeoutMs()),
    env: options.env ?? null
  };

  if (readOnly && resolved.skipPermissions) {
    throw new Error("Refusing to run a read-only turn with permission checks disabled.");
  }

  return resolved;
}

async function withAgyClient(cwd, sessionOptions, fn) {
  const client = await AgyClient.connect(cwd, sessionOptions);
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt }];
}

function buildResultStatus(turnState) {
  if (turnState.stopReason !== "end_turn") return 1;
  const message = turnState.lastAgentMessage;
  if (typeof message !== "string" || !message.trim()) return 1;
  return 0;
}

function collectTouchedFilePaths(state) {
  return [...state.touchedFiles];
}

// -----------------------------------------------------------------------------
// Public availability / auth / connectivity probes (Antigravity CLI).
//
// `agy` keeps credentials in the OS keyring, so there is no settings file to
// introspect the way `gemini` exposed `security.auth.selectedType`. Two
// credit-free probes cover readiness:
//
//   agy --version   -> binary is present
//   agy models      -> exit 0 = signed in; exit 1 = "Please sign in ..."
//
// `agy models` is a live metadata round-trip against the backend, so it doubles
// as the connectivity check. `agy agents` exits 0 even when unauthenticated --
// it proves the binary runs, not that anyone is signed in. Do not use it here.
// -----------------------------------------------------------------------------

export const AGY_BIN = "agy";

const AGY_SIGN_IN_HINT =
  "Run `agy` in a terminal outside Claude Code, complete the Google sign-in, then re-run setup.";

const DEFAULT_PROBE_TIMEOUT_MS = 15000;

export function getAntigravityAvailability(cwd) {
  return binaryAvailable(AGY_BIN, ["--version"], { cwd });
}

/**
 * Run `agy models` without blocking the event loop. The stop-review-gate hook
 * calls this on every Stop, so a synchronous spawn would stall Claude Code
 * whenever the Antigravity backend is slow.
 *
 * @returns {Promise<{ status: number | null, stdout: string, stderr: string, error: Error | null, timedOut: boolean }>}
 */
function probeAgyModels(cwd, options = {}) {
  const timeoutMs = options.timeout ?? DEFAULT_PROBE_TIMEOUT_MS;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(AGY_BIN, ["models"], {
        cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", error, timedOut: false });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ status: null, stdout, stderr, error: null, timedOut: true });
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => finish({ status: null, stdout, stderr, error, timedOut: false }));
    child.on("close", (status) => finish({ status, stdout, stderr, error: null, timedOut: false }));
  });
}

function probeMessage(probe) {
  return probe.stderr.trim() || probe.stdout.trim() || `exit ${probe.status}`;
}

function looksLikeSignInPrompt(text) {
  return /sign ?in|sign-in|not authenticated|unauthenticated|log ?in/i.test(text);
}

/**
 * Describe how the user is authenticated. The keyring is the source of truth and
 * is not readable from here, so an API key in the environment is reported as a
 * hint only -- `agy` prefers it when `modelProvider` is set to `gemini` in
 * ~/.gemini/antigravity-cli/settings.json.
 */
function describeAuthMethod(env) {
  if (env.GEMINI_API_KEY) {
    return { authMethod: "gemini-api-key", detail: "Gemini API key present in the environment" };
  }
  return { authMethod: "keyring", detail: "Signed in via the OS keyring" };
}

export async function getAntigravityAuthStatus(cwd, options = {}) {
  const availability = getAntigravityAvailability(cwd);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null,
      provider: null
    };
  }

  const env = options.env ?? process.env;
  const probe = await probeAgyModels(cwd, options);

  if (probe.error) {
    return {
      available: true,
      loggedIn: false,
      detail: `Could not run \`agy models\`: ${probe.error.message}`,
      source: "agy-models",
      authMethod: null,
      verified: false,
      provider: null
    };
  }

  if (probe.timedOut) {
    return {
      available: true,
      loggedIn: false,
      detail: "`agy models` timed out. The Antigravity backend may be unreachable.",
      source: "agy-models",
      authMethod: null,
      verified: false,
      provider: null
    };
  }

  if (probe.status === 0) {
    const { authMethod, detail } = describeAuthMethod(env);
    return {
      available: true,
      loggedIn: true,
      detail,
      source: "agy-models",
      authMethod,
      verified: null,
      provider: "antigravity"
    };
  }

  const message = probeMessage(probe);
  return {
    available: true,
    loggedIn: false,
    detail: looksLikeSignInPrompt(message)
      ? `Not signed in to Antigravity. ${AGY_SIGN_IN_HINT}`
      : `\`agy models\` failed: ${message}`,
    source: "agy-models",
    authMethod: null,
    verified: false,
    provider: "antigravity"
  };
}

/**
 * `agy` reads tool permissions from ~/.gemini/antigravity-cli/settings.json. A
 * broad `permissions.allow` entry lets a review run write files even under
 * `--mode plan`, and the plugin cannot detect that from the transcript -- so
 * surface it at setup time instead of letting a "read-only" review edit code.
 */
export const AGY_SETTINGS_FILE = path.join(
  os.homedir(),
  ".gemini",
  "antigravity-cli",
  "settings.json"
);

const WRITE_CAPABLE_PERMISSION = /^\s*(write_file|replace|edit_file|create_file|multi_replace|sed_file|notebook_edit)\s*\(/i;
const READ_CAPABLE_PERMISSION = /^\s*(read_file|view_file|list_dir|find_by_name|grep_search)\s*\(/i;
// Shell access is dual-use: reviews need `command(git)` to inspect a diff, but
// the same rule permits `git checkout`. Reported separately so setup can say so.
const EXEC_CAPABLE_PERMISSION = /^\s*(command|run_command|run_terminal|send_command_input)\s*\(/i;

export function getAgyPermissionRisk(options = {}) {
  const settingsFile = options.settingsFile ?? AGY_SETTINGS_FILE;

  const empty = {
    settingsFile,
    exists: false,
    allowed: [],
    writeCapable: [],
    readCapable: [],
    execCapable: [],
    // Headless agy auto-denies anything not allowlisted, so with no rules at all
    // a review cannot even read a file.
    blocksReads: true
  };

  if (!fs.existsSync(settingsFile)) return empty;

  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  } catch {
    return { ...empty, exists: true, unreadable: true };
  }

  const allowRaw = settings?.permissions?.allow;
  const allowed = Array.isArray(allowRaw)
    ? allowRaw.filter((entry) => typeof entry === "string")
    : [];

  // `toolPermission: always-proceed` bypasses the prompt entirely, so reads work
  // without explicit rules -- at the cost of writes working too.
  const toolPermission = settings?.toolPermission ?? null;
  const autoProceeds = toolPermission === "always-proceed";

  const readCapable = allowed.filter((entry) => READ_CAPABLE_PERMISSION.test(entry));
  const execCapable = allowed.filter((entry) => EXEC_CAPABLE_PERMISSION.test(entry));

  return {
    settingsFile,
    exists: true,
    allowed,
    toolPermission,
    writeCapable: allowed.filter((entry) => WRITE_CAPABLE_PERMISSION.test(entry)),
    readCapable,
    execCapable,
    // Only read rules unblock reads. A shell rule like command(git) does not
    // permit read_file, list_dir, grep_search or find_by_name, so counting it
    // here suppressed the warning while reviews still auto-denied and returned
    // nothing.
    blocksReads: !autoProceeds && readCapable.length === 0
  };
}

export async function verifyAntigravityConnectivity(cwd, options = {}) {
  const availability = getAntigravityAvailability(cwd);
  if (!availability.available) {
    return { verified: false, detail: `Antigravity CLI is not available: ${availability.detail}` };
  }

  const probe = await probeAgyModels(cwd, options);

  if (probe.error) {
    return { verified: false, detail: `Could not run \`agy models\`: ${probe.error.message}` };
  }
  if (probe.timedOut) {
    return { verified: false, detail: "`agy models` timed out before the backend responded." };
  }
  if (probe.status !== 0) {
    const message = probeMessage(probe);
    return {
      verified: false,
      detail: looksLikeSignInPrompt(message)
        ? `Not signed in to Antigravity. ${AGY_SIGN_IN_HINT}`
        : `\`agy models\` failed: ${message}`
    };
  }

  return {
    verified: true,
    detail: "`agy models` reached the Antigravity backend and returned a model list."
  };
}

export function getSessionRuntimeStatus() {
  // The ACP path ran a shared broker process so multiple jobs could reuse one
  // warm `gemini --acp` session, because the initialize + session/new handshake
  // was expensive. Print mode has no handshake and `--conversation <id>` gives
  // durable resume without a live process, so every job simply spawns its own
  // short-lived `agy`.
  return {
    mode: "direct",
    label: "per-job process",
    detail:
      "Each Antigravity review or task spawns its own `agy` print-mode process. Resume is by conversation id, not by a shared runtime.",
    endpoint: null
  };
}

/**
 * Print mode has no `session/cancel` RPC. Because `agy` is a single native
 * binary spawned undetached inside the job process, killing the job's process
 * tree (which the caller already does via terminateProcessTree) also kills agy.
 * This reports that contract rather than pretending to cancel over a protocol.
 */
export async function interruptAntigravityTurn(cwd, { sessionId }) {
  if (!sessionId) {
    return { attempted: false, interrupted: false, transport: null, detail: "missing sessionId" };
  }

  return {
    attempted: false,
    interrupted: false,
    transport: "print",
    detail:
      "Antigravity print mode has no cancel RPC; the job's process tree is terminated instead."
  };
}

function resolveSessionIndexPath(cwd) {
  const stateDir = resolveStateDir(cwd);
  fs.mkdirSync(stateDir, { recursive: true });
  return path.join(stateDir, TASK_SESSION_INDEX_FILE);
}

function readSessionIndex(cwd) {
  const file = resolveSessionIndexPath(cwd);
  if (!fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(parsed?.sessions) ? parsed.sessions : [];
  } catch {
    return [];
  }
}

function writeSessionIndex(cwd, sessions) {
  const file = resolveSessionIndexPath(cwd);
  try {
    fs.writeFileSync(file, `${JSON.stringify({ sessions }, null, 2)}\n`, "utf8");
  } catch {
    // Best-effort; session resume will fall back to "no prior thread".
  }
}

function recordPersistentSession(cwd, sessionId, name) {
  if (!sessionId) return;
  const sessions = readSessionIndex(cwd);
  const next = [
    { id: sessionId, name: name ?? null, updatedAt: new Date().toISOString() },
    ...sessions.filter((entry) => entry.id !== sessionId)
  ].slice(0, 20);
  writeSessionIndex(cwd, next);
}

export async function findLatestTaskSession(cwd) {
  const sessions = readSessionIndex(cwd);
  const latest = sessions.find((entry) => entry.id);
  return latest ? { id: latest.id, name: latest.name ?? null } : null;
}

export function buildPersistentTaskThreadName(prompt) {
  return buildTaskSessionName(prompt);
}

// -----------------------------------------------------------------------------
// Turn execution
// -----------------------------------------------------------------------------

export async function runAntigravityTurn(cwd, options = {}) {
  const availability = getAntigravityAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Antigravity CLI is not installed. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then rerun `/antigravity:setup`."
    );
  }

  const prompt = options.prompt?.trim() || options.defaultPrompt || "";
  if (!prompt) {
    throw new Error("A prompt is required for this Antigravity run.");
  }

  // The session key is a local correlation id, not agy's conversation id: agy
  // only reveals the real conversation_id in the `init` event, which arrives
  // after the turn has already started streaming.
  const sessionKey = options.resumeSessionId ?? `agy-${Date.now().toString(36)}`;
  const sessionOptions = resolveAgySessionOptions(cwd, { ...options, sessionKey });

  if (options.resumeSessionId) {
    emitProgress(
      options.onProgress,
      `Resuming Antigravity conversation ${options.resumeSessionId}.`,
      "starting"
    );
  } else {
    emitProgress(options.onProgress, "Starting Antigravity run.", "starting");
  }

  return withAgyClient(cwd, sessionOptions, async (client) => {
    /** @type {import("./agy-client.mjs").AgyTurnResult | null} */
    let turnResult = null;

    const turnState = await captureTurn(
      client,
      sessionKey,
      async () => {
        turnResult = await client.prompt(prompt);
        return turnResult;
      },
      { onProgress: options.onProgress }
    );

    // agy's conversation id is the durable handle for --conversation, and is
    // only known once `init` has been seen.
    const conversationId = client.conversationId ?? null;
    if (conversationId) {
      emitProgress(options.onProgress, `Conversation ${conversationId}.`, "starting", {
        sessionId: conversationId
      });
      if (options.persistThread) {
        recordPersistentSession(cwd, conversationId, options.threadName ?? null);
      }
    }

    // `result.response` is the authoritative final text; the accumulated deltas
    // are only a fallback for traces that stream without a final response.
    const finalMessage = turnResult?.response?.trim()
      ? turnResult.response
      : turnState.lastAgentMessage;

    if (finalMessage) {
      emitLogEvent(options.onProgress, {
        message: `Final output: ${shorten(finalMessage, 96)}`,
        phase: "finalizing",
        logTitle: "Assistant message",
        logBody: finalMessage
      });
    }

    const error = turnState.error ?? turnResult?.error ?? null;

    return {
      status: error ? 1 : buildResultStatus({ ...turnState, lastAgentMessage: finalMessage }),
      threadId: conversationId,
      sessionId: conversationId,
      turnId: turnState.turnId,
      finalMessage,
      reasoningSummary: turnState.thoughts,
      stopReason: turnResult?.stopReason ?? turnState.stopReason,
      agyStatus: turnResult?.status ?? null,
      structuredOutput: turnResult?.structuredOutput ?? null,
      notices: turnResult?.notices ?? [],
      toolErrors: turnResult?.toolErrors ?? [],
      usage: turnResult?.usage ?? null,
      error,
      stderr: cleanAntigravityStderr(client.stderr),
      fileChanges: [...turnState.toolCalls.values()],
      touchedFiles: collectTouchedFilePaths(turnState),
      commandExecutions: []
    };
  });
}

export async function runAntigravityReview(cwd, options = {}) {
  // Antigravity has no review RPC; reviews are prompt-based.
  //
  // Deliberately NOT `--mode plan`. Verified against agy 1.1.21: plan mode makes
  // the agent write an implementation-plan artifact and ask for approval instead
  // of answering, which is the wrong shape for a review.
  //
  // Read-only safety comes from withholding --dangerously-skip-permissions. In
  // headless mode that is a real hard gate -- agy auto-denies any tool needing
  // approval, including read_file -- so reviews depend on the user allowlisting
  // read permissions in ~/.gemini/antigravity-cli/settings.json. /antigravity:setup
  // reports what to add.
  return runAntigravityTurn(cwd, {
    ...options,
    sandbox: "read-only",
    approvalMode: null
  });
}

// -----------------------------------------------------------------------------
// Structured output helpers (review-output.schema.json)
// -----------------------------------------------------------------------------

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Antigravity did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  const candidate = extractJsonBlock(rawOutput);
  if (!candidate) {
    return {
      parsed: null,
      parseError: "Antigravity did not return a JSON block.",
      rawOutput,
      ...fallback
    };
  }

  try {
    return {
      parsed: JSON.parse(candidate),
      parseError: null,
      rawOutput,
      ...fallback
    };
  } catch (error) {
    return {
      parsed: null,
      parseError: error.message,
      rawOutput,
      ...fallback
    };
  }
}

function extractJsonBlock(text) {
  const trimmed = String(text).trim();
  if (!trimmed) return null;

  // Prefer ```json ... ``` fenced blocks if present.
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]+?)\s*```/i);
  if (fenced) return fenced[1].trim();

  // Fallback: take from the first '{' to the matching final '}'.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return trimmed.slice(start, end + 1);
}

export { TASK_SESSION_PREFIX };
