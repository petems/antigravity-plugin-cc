/**
 * Gemini model-specific ACP adapter. Mirrors the codex.mjs contract so
 * gemini-companion.mjs can call runAcpTurn / runAcpReview without caring
 * about model details.
 *
 * @typedef {((update: string | { message: string, phase?: string | null, sessionId?: string | null, turnId?: string | null, stderrMessage?: string | null, logTitle?: string | null, logBody?: string | null }) => void)} ProgressReporter
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";
import {
  ACP_METHODS,
  BROKER_BUSY_RPC_CODE,
  BROKER_ENDPOINT_ENV,
  GeminiAcpClient
} from "./acp-client.mjs";
import { loadBrokerSession } from "./broker-lifecycle.mjs";
import { binaryAvailable } from "./process.mjs";
import { resolveStateDir } from "./state.mjs";
import { resolveWorkspaceRoot } from "./workspace.mjs";

const TASK_SESSION_PREFIX = "Gemini Companion Task";
export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current session state. Pick the next highest-value step and follow through until the task is resolved.";

const DEFAULT_TASK_TIMEOUT_MS = 30 * 60 * 1000;

function resolveTaskTimeoutMs() {
  const raw = process.env.GEMINI_TASK_TIMEOUT_MS;
  if (!raw) return DEFAULT_TASK_TIMEOUT_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TASK_TIMEOUT_MS;
  return parsed;
}

const TASK_SESSION_INDEX_FILE = ".gemini-task-sessions.json";

// Effort → Gemini thinking controls. Gemini 3 uses thinkingLevel (low|medium|high);
// Gemini 2.5 used thinkingBudget (int). We expose --effort low|medium|high and let
// Gemini pick the right knob based on the current model.
const EFFORT_TO_THINKING_LEVEL = new Map([
  ["low", "low"],
  ["medium", "medium"],
  ["high", "high"]
]);

export function cleanGeminiStderr(stderr) {
  return String(stderr ?? "")
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => {
      if (!line) {
        return false;
      }
      // Drop known Gemini CLI startup warnings that leak to stderr but do not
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
  // Heuristic: when Gemini reports a tool_call or tool_call_update with a
  // file-writing kind, try to pull a path out of rawInput/rawOutput.
  const rawInput = toolCall?.rawInput;
  if (rawInput && typeof rawInput === "object") {
    for (const key of ["absolute_path", "path", "file_path", "filepath"]) {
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
    if (message.method === ACP_METHODS.prompt || message.method === "session/update") {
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
          `Gemini turn exceeded ${timeoutMs}ms timeout. Override with GEMINI_TASK_TIMEOUT_MS.`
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

async function withAcpClient(cwd, fn) {
  let client = null;
  try {
    client = await GeminiAcpClient.connect(cwd);
    const result = await fn(client);
    await client.close();
    return result;
  } catch (error) {
    const brokerRequested =
      client?.transport === "broker" || Boolean(process.env[BROKER_ENDPOINT_ENV]);
    const shouldRetryDirect =
      (client?.transport === "broker" && error?.rpcCode === BROKER_BUSY_RPC_CODE) ||
      (brokerRequested && (error?.code === "ENOENT" || error?.code === "ECONNREFUSED"));

    if (client) {
      await client.close().catch(() => {});
      client = null;
    }

    if (!shouldRetryDirect) throw error;

    const directClient = await GeminiAcpClient.connect(cwd, { disableBroker: true });
    try {
      return await fn(directClient);
    } finally {
      await directClient.close();
    }
  }
}

async function startSession(client, cwd, options = {}) {
  const params = {
    cwd,
    mcpServers: options.mcpServers ?? []
  };
  if (options.model) {
    params.modelId = options.model;
  }
  const response = await client.request(ACP_METHODS.newSession, params);
  await applySessionControls(client, response.sessionId, options);
  return response;
}

async function loadSession(client, sessionId, cwd, options = {}) {
  const params = {
    sessionId,
    cwd,
    mcpServers: options.mcpServers ?? []
  };
  if (options.model) {
    params.modelId = options.model;
  }
  const response = await client.request(ACP_METHODS.loadSession, params);
  await applySessionControls(client, sessionId, options);
  return response ?? { sessionId };
}

async function applySessionControls(client, sessionId, options = {}) {
  if (options.sandbox === "read-only" || options.approvalMode === "plan") {
    try {
      await client.request(ACP_METHODS.setSessionMode, { sessionId, modeId: "plan" });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Cannot enforce read-only/plan mode for session ${sessionId}: ${detail}. ` +
        `Aborting to prevent unintended writes.`
      );
    }
  } else if (options.approvalMode === "yolo" || options.sandbox === "workspace-write") {
    await client
      .request(ACP_METHODS.setSessionMode, { sessionId, modeId: "yolo" })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        process.stderr.write(
          `[gemini] setSessionMode(yolo) failed for session ${sessionId}: ${detail}\n`
        );
      });
  }
  if (options.effort && EFFORT_TO_THINKING_LEVEL.has(options.effort)) {
    // Pending upstream ACP support — thinkingLevel control is not yet exposed.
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

export function getGeminiAvailability(cwd) {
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

export async function getGeminiAuthStatus(cwd, options = {}) {
  const availability = getGeminiAvailability(cwd);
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

const WRITE_CAPABLE_PERMISSION = /^\s*(write_file|replace|edit_file|create_file|run_terminal|command)\s*\(/i;

export function getAgyPermissionRisk(options = {}) {
  const settingsFile = options.settingsFile ?? AGY_SETTINGS_FILE;

  if (!fs.existsSync(settingsFile)) {
    return { settingsFile, exists: false, allowed: [], writeCapable: [] };
  }

  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(settingsFile, "utf8"));
  } catch {
    return { settingsFile, exists: true, unreadable: true, allowed: [], writeCapable: [] };
  }

  const allowRaw = settings?.permissions?.allow;
  const allowed = Array.isArray(allowRaw) ? allowRaw.filter((entry) => typeof entry === "string") : [];

  return {
    settingsFile,
    exists: true,
    allowed,
    writeCapable: allowed.filter((entry) => WRITE_CAPABLE_PERMISSION.test(entry))
  };
}

export async function verifyGeminiConnectivity(cwd, options = {}) {
  const availability = getGeminiAvailability(cwd);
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

export function getSessionRuntimeStatus(env = process.env, cwd = process.cwd()) {
  const endpoint = env?.[BROKER_ENDPOINT_ENV] ?? loadBrokerSession(cwd)?.endpoint ?? null;
  if (endpoint) {
    return {
      mode: "shared",
      label: "shared session",
      detail: "This Claude session is configured to reuse one shared Gemini ACP runtime.",
      endpoint
    };
  }
  return {
    mode: "direct",
    label: "direct startup",
    detail:
      "No shared Gemini ACP runtime is active yet. The first review or task command will start one on demand.",
    endpoint: null
  };
}

// -----------------------------------------------------------------------------
// Interrupt + resume discovery
// -----------------------------------------------------------------------------

export async function interruptAcpTurn(cwd, { sessionId }) {
  if (!sessionId) {
    return { attempted: false, interrupted: false, transport: null, detail: "missing sessionId" };
  }
  const availability = getGeminiAvailability(cwd);
  if (!availability.available) {
    return { attempted: false, interrupted: false, transport: null, detail: availability.detail };
  }

  let client = null;
  try {
    client = await GeminiAcpClient.connect(cwd, { reuseExistingBroker: true });
    await client.request(ACP_METHODS.cancel, { sessionId });
    return {
      attempted: true,
      interrupted: true,
      transport: client.transport,
      detail: `Cancelled ${sessionId}.`
    };
  } catch (error) {
    return {
      attempted: true,
      interrupted: false,
      transport: client?.transport ?? null,
      detail: error instanceof Error ? error.message : String(error)
    };
  } finally {
    await client?.close().catch(() => {});
  }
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

export async function runAcpTurn(cwd, options = {}) {
  const availability = getGeminiAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Gemini CLI is not installed. Install it with `npm install -g @google/gemini-cli@0.38.2`, then rerun `/gemini:setup`."
    );
  }

  return withAcpClient(cwd, async (client) => {
    let sessionId;

    if (options.resumeSessionId) {
      emitProgress(options.onProgress, `Resuming Gemini session ${options.resumeSessionId}.`, "starting");
      const response = await loadSession(client, options.resumeSessionId, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        approvalMode: options.approvalMode,
        effort: options.effort
      });
      sessionId = response.sessionId ?? options.resumeSessionId;
    } else {
      emitProgress(options.onProgress, "Starting Gemini ACP session.", "starting");
      const response = await startSession(client, cwd, {
        model: options.model,
        sandbox: options.sandbox,
        approvalMode: options.approvalMode,
        effort: options.effort
      });
      sessionId = response.sessionId;
      if (options.persistThread) {
        recordPersistentSession(cwd, sessionId, options.threadName ?? null);
      }
    }

    emitProgress(options.onProgress, `Session ready (${sessionId}).`, "starting", { sessionId });

    const prompt = options.prompt?.trim() || options.defaultPrompt || "";
    if (!prompt) {
      throw new Error("A prompt is required for this Gemini run.");
    }

    const turnState = await captureTurn(
      client,
      sessionId,
      () =>
        client.request(ACP_METHODS.prompt, {
          sessionId,
          prompt: buildTurnInput(prompt)
        }),
      { onProgress: options.onProgress }
    );

    if (turnState.lastAgentMessage) {
      emitLogEvent(options.onProgress, {
        message: `Final output: ${shorten(turnState.lastAgentMessage, 96)}`,
        phase: "finalizing",
        logTitle: "Assistant message",
        logBody: turnState.lastAgentMessage
      });
    }

    return {
      status: buildResultStatus(turnState),
      threadId: sessionId,
      sessionId,
      turnId: turnState.turnId,
      finalMessage: turnState.lastAgentMessage,
      reasoningSummary: turnState.thoughts,
      stopReason: turnState.stopReason,
      error: turnState.error,
      stderr: cleanGeminiStderr(client.stderr),
      fileChanges: [...turnState.toolCalls.values()],
      touchedFiles: collectTouchedFilePaths(turnState),
      commandExecutions: []
    };
  });
}

export async function runAcpReview(cwd, options = {}) {
  // Gemini has no built-in review RPC; reviews are prompt-based. Run like a task
  // but in read-only mode so Gemini never edits during review.
  return runAcpTurn(cwd, {
    ...options,
    sandbox: "read-only",
    approvalMode: "plan"
  });
}

// -----------------------------------------------------------------------------
// Structured output helpers (review-output.schema.json)
// -----------------------------------------------------------------------------

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: fallback.failureMessage ?? "Gemini did not return a final structured message.",
      rawOutput: rawOutput ?? "",
      ...fallback
    };
  }

  const candidate = extractJsonBlock(rawOutput);
  if (!candidate) {
    return {
      parsed: null,
      parseError: "Gemini did not return a JSON block.",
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

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export { TASK_SESSION_PREFIX };
