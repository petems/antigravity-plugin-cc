#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import {
  buildPersistentTaskThreadName,
  DEFAULT_CONTINUE_PROMPT,
  findLatestTaskSession,
  getAgyPermissionRisk,
  getAntigravityAuthStatus,
  getAntigravityAvailability,
  getSessionRuntimeStatus,
  interruptAntigravityTurn,
  parseStructuredOutput,
  runAntigravityReview,
  runAntigravityTurn,
  verifyAntigravityConnectivity
} from "./lib/antigravity.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  generateJobId,
  getConfig,
  listJobs,
  setConfig,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  readStoredJob,
  resolveCancelableJob,
  resolveResultJob,
  resolveWaitTargetJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  renderReviewResult,
  renderStoredJobResult,
  renderCancelReport,
  renderJobStatusReport,
  renderSetupReport,
  renderStatusReport,
  renderTaskResult
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["low", "medium", "high"]);

/**
 * Antigravity model slugs, confirmed against `agy models` on 1.1.17.
 *
 * Unlike Gemini CLI, agy bakes the reasoning tier into the slug itself
 * (gemini-3.7-flash-medium), and the catalogue is not Google-only. Because it is
 * undefined which wins when both a suffixed slug and `--effort` are supplied, we
 * resolve family + effort into a single slug and then do NOT pass `--effort`
 * separately. See resolveModelSelection.
 */
const EFFORT_SUFFIXED_FAMILIES = new Map([
  ["gemini-3.7-flash", ["low", "medium", "high"]],
  ["gemini-3.6-flash", ["low", "medium", "high"]],
  ["gemini-3.5-flash", ["low", "medium", "high"]],
  // Pro ships only two tiers; there is no gemini-3.1-pro-medium.
  ["gemini-3.1-pro", ["low", "high"]]
]);

const FIXED_SLUGS = new Set([
  "claude-sonnet-4-6",
  "claude-opus-4-6-thinking",
  "gpt-oss-120b-medium"
]);

const MODEL_ALIASES = new Map([
  ["flash", "gemini-3.7-flash"],
  ["flash-3.7", "gemini-3.7-flash"],
  ["flash-3.6", "gemini-3.6-flash"],
  ["flash-3.5", "gemini-3.5-flash"],
  ["pro", "gemini-3.1-pro"],
  ["sonnet", "claude-sonnet-4-6"],
  ["opus", "claude-opus-4-6-thinking"],
  ["gpt-oss", "gpt-oss-120b-medium"]
]);

const DEFAULT_EFFORT = "medium";

const STOP_REVIEW_TASK_MARKER = "Run a stop-gate review of the previous Claude turn.";

function printUsage() {
  console.log(
    [
      "Usage:",
      "  node scripts/antigravity-companion.mjs setup [--verify] [--enable-review-gate|--disable-review-gate] [--json]",
      "  node scripts/antigravity-companion.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [focus text]",
      "  node scripts/antigravity-companion.mjs adversarial-review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [focus text]",
      "  node scripts/antigravity-companion.mjs task [--background] [--write] [--plan] [--resume-last|--resume|--fresh] [--model <model|alias>] [--effort <low|medium|high>] [prompt]",
      "  node scripts/antigravity-companion.mjs status [job-id] [--all] [--json]",
      "  node scripts/antigravity-companion.mjs result [job-id] [--json]",
      "  node scripts/antigravity-companion.mjs cancel [job-id] [--json]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeRequestedModel(model) {
  if (model == null) return null;
  const normalized = String(model).trim();
  if (!normalized) return null;
  return MODEL_ALIASES.get(normalized.toLowerCase()) ?? normalized;
}

/**
 * Resolve a model name plus an effort into the pair of flags to pass to agy.
 *
 * @returns {{ model: string | null, effort: string | null }} When `model` is an
 *   effort-suffixed slug, `effort` is null so the two cannot disagree.
 */
export function resolveModelSelection(model, effort) {
  const requested = normalizeRequestedModel(model);

  if (!requested) {
    // No model asked for: let agy use its configured default and pass effort
    // through, since there is no slug to conflict with.
    return { model: null, effort: effort ?? null };
  }

  if (FIXED_SLUGS.has(requested)) {
    // These have no tier variants, so effort is meaningful as a separate flag.
    return { model: requested, effort: effort ?? null };
  }

  const tiers = EFFORT_SUFFIXED_FAMILIES.get(requested);
  if (tiers) {
    const wanted = effort ?? DEFAULT_EFFORT;
    // Fall back to the nearest available tier rather than emitting a slug that
    // does not exist (e.g. gemini-3.1-pro-medium).
    const chosen = tiers.includes(wanted)
      ? wanted
      : wanted === "medium"
        ? "high"
        : tiers[tiers.length - 1];
    return { model: `${requested}-${chosen}`, effort: null };
  }

  // Already a full slug, or something only agy knows about: pass it straight
  // through and let agy validate it.
  const isSuffixed = [...EFFORT_SUFFIXED_FAMILIES.keys()].some((family) =>
    requested.startsWith(`${family}-`)
  );
  return { model: requested, effort: isSuffixed ? null : (effort ?? null) };
}

function normalizeReasoningEffort(effort) {
  if (effort == null) return null;
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) return null;
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: low, medium, high.`
    );
  }
  return normalized;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) return [];
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  return parseArgs(normalizeArgv(argv), {
    ...config,
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (!normalized) return "";
  if (normalized.length <= limit) return normalized;
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildSetupReport(cwd, actionsTaken = []) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  // npm is npm.cmd on Windows, which spawnSync cannot launch without a shell.
  // node, git and agy are real executables and must not get one.
  const npmStatus = binaryAvailable("npm", ["--version"], { cwd, shell: true });
  const agyStatus = getAntigravityAvailability(cwd);
  const authStatus = await getAntigravityAuthStatus(cwd);
  const config = getConfig(workspaceRoot);
  const permissionRisk = getAgyPermissionRisk();

  const nextSteps = [];
  if (!agyStatus.available) {
    nextSteps.push(
      "Install Antigravity CLI with `curl -fsSL https://antigravity.google/cli/install.sh | bash` (installs `agy` to ~/.local/bin), then make sure that directory is on your PATH."
    );
  }
  if (agyStatus.available && !authStatus.loggedIn) {
    nextSteps.push(
      "Sign in to Antigravity: run `agy` in a terminal outside Claude Code and complete the Google sign-in. Credentials live in the OS keyring, so there is no settings file to edit."
    );
    nextSteps.push(
      "To use an API key instead, set `GEMINI_API_KEY` and set `modelProvider` to `gemini` in `~/.gemini/antigravity-cli/settings.json`."
    );
  }
  if (permissionRisk.blocksReads) {
    nextSteps.push(
      `Reviews will return nothing until Antigravity is allowed to read files. Headless mode cannot show an approval prompt, so it auto-denies any tool without a rule. Add to \`permissions.allow\` in ${permissionRisk.settingsFile}: ` +
        '`"read_file(.)"`, `"list_dir(.)"`, `"grep_search(.)"`, `"command(git)"`.'
    );
  }
  if (permissionRisk.execCapable.length > 0) {
    nextSteps.push(
      `Note: ${permissionRisk.settingsFile} allowlists shell access (${permissionRisk.execCapable.join(", ")}). Reviews need this to inspect a diff, but the same rule lets Antigravity run other commands, so scope it as narrowly as you can.`
    );
  }
  if (permissionRisk.writeCapable.length > 0) {
    nextSteps.push(
      `Warning: ${permissionRisk.settingsFile} allowlists write-capable tools (${permissionRisk.writeCapable.join(", ")}). ` +
        "Review commands run with `--mode plan`, but an allowlisted write bypasses the approval prompt, so reviews may edit files. " +
        "Narrow `permissions.allow` if you want reviews to be strictly read-only."
    );
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/antigravity:setup --enable-review-gate` to block stops until Antigravity reviews the work.");
  }

  return {
    ready: nodeStatus.available && agyStatus.available && authStatus.loggedIn,
    node: nodeStatus,
    npm: npmStatus,
    antigravity: agyStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(),
    permissionRisk,
    reviewGateEnabled: Boolean(config.stopReviewGate),
    actionsTaken,
    nextSteps
  };
}

async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json", "verify", "enable-review-gate", "disable-review-gate"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["enable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  const finalReport = await buildSetupReport(cwd, actionsTaken);

  if (options.verify && finalReport.antigravity.available) {
    const connectivity = await verifyAntigravityConnectivity(cwd);
    finalReport.auth.verified = connectivity.verified;
    finalReport.auth.verifyDetail = connectivity.detail;
    if (!connectivity.verified) {
      finalReport.ready = false;
      finalReport.nextSteps = finalReport.nextSteps ?? [];
      finalReport.nextSteps.push(`Verification failed: ${connectivity.detail}`);
    }
  }

  if (!options.verify && finalReport.auth.loggedIn && finalReport.auth.verified === null) {
    finalReport.nextSteps = finalReport.nextSteps ?? [];
    finalReport.nextSteps.push("Run with --verify to confirm credentials work end-to-end.");
  }

  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

/**
 * Turn an agy failure into something the user can act on.
 *
 * In headless mode agy auto-denies any tool that would need an approval prompt --
 * including read_file -- and still reports status SUCCESS with an empty response.
 * Without this, a review blocked purely by permissions looks like the model
 * simply returned nothing.
 */
function describeRunFailure(result) {
  const denied = (result.toolErrors ?? []).filter((e) => /permission/i.test(e.message));
  if (denied.length > 0) {
    // Quote agy's own message: it names the exact permission and command, which
    // is what the user needs in order to write an allow-rule.
    const detail = denied.map((e) => `${e.tool}: ${e.message.replace(/\s+/g, " ").trim()}`).join(" | ");
    return (
      `Antigravity could not run -- a tool was auto-denied because headless mode cannot show an ` +
      `approval prompt. ${detail}. Add a matching rule under \`permissions.allow\` in ` +
      "~/.gemini/antigravity-cli/settings.json and re-run. See `/antigravity:setup` for details."
    );
  }
  if (result.error) return String(result.error?.message ?? result.error);
  if ((result.notices ?? []).length > 0) return result.notices.join(" ");
  // cleanAntigravityStderr returns "" for a clean run, and "" is not nullish, so
  // returning it would leave parseStructuredOutput's default unused and render
  // an empty "Parse error:" line that hides the real cause.
  if (result.stderr?.trim()) return result.stderr.trim();
  return (
    "Antigravity returned no parseable output and no error detail. " +
    "Re-run with --json to inspect the raw response."
  );
}

function buildReviewPrompt(context, focusText, reviewName) {
  const templateName =
    reviewName === "Adversarial Review" ? "adversarial-review" : "review";
  const template = loadPromptTemplate(ROOT_DIR, templateName);
  return interpolateTemplate(template, {
    REVIEW_KIND: reviewName,
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureAntigravityAvailable(cwd) {
  const availability = getAntigravityAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Antigravity CLI is not installed. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then rerun `/antigravity:setup`."
    );
  }
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  const sessionId = getCurrentClaudeSessionId();
  if (!sessionId) return jobs;
  return jobs.filter((job) => job.sessionId === sessionId);
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        !job.stopGate &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskSession(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter(
    (job) => job.id !== options.excludeJobId
  );
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find(
    (job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running")
  );
  if (activeTask) {
    throw new Error(
      `Task ${activeTask.id} is still running. Use /antigravity:status before continuing it.`
    );
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) return { id: trackedTask.threadId };

  if (sessionId && !options.explicit) return null;

  return findLatestTaskSession(workspaceRoot);
}

async function executeReviewRun(request) {
  ensureAntigravityAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";

  const context = collectReviewContext(request.cwd, target);
  const prompt = buildReviewPrompt(context, focusText, reviewName);
  const result = await runAntigravityReview(context.repoRoot, {
    prompt,
    model: request.model,
    // agy enforces the shape natively. With stream-json this applies to the
    // final `result` event, which is exactly what the parser reads.
    jsonSchema: REVIEW_SCHEMA,
    onProgress: request.onProgress
  });
  // Prefer agy's own --json-schema output: it is already validated and parsed, so
  // there is nothing to scrape out of the prose. Fall back to the text parser
  // only for runs that produced no structured payload.
  const parsed = result.structuredOutput
    ? { parsed: result.structuredOutput, rawOutput: result.finalMessage, parseError: null }
    : parseStructuredOutput(result.finalMessage, {
        status: result.status,
        failureMessage: describeRunFailure(result)
      });
  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    context: {
      repoRoot: context.repoRoot,
      branch: context.branch,
      summary: context.summary
    },
    antigravity: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage,
      reasoning: result.reasoningSummary,
      // Kept in the payload because a permission denial is otherwise invisible:
      // agy reports SUCCESS and explains itself only in a plain-text notice.
      notices: result.notices ?? [],
      toolErrors: result.toolErrors ?? []
    },
    result: parsed.parsed,
    rawOutput: parsed.rawOutput,
    parseError: parsed.parseError,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered: renderReviewResult(parsed, {
      reviewLabel: reviewName,
      targetLabel: context.target.label,
      reasoningSummary: result.reasoningSummary
    }),
    summary:
      parsed.parsed?.summary ??
      parsed.parseError ??
      firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
    jobTitle: `Antigravity ${reviewName}`,
    jobClass: "review",
    targetLabel: context.target.label
  };
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureAntigravityAvailable(request.cwd);

  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: request.resumeLast
  });

  let resumeSessionId = null;
  if (request.resumeLast) {
    const latest = await resolveLatestTrackedTaskSession(workspaceRoot, {
      excludeJobId: request.jobId,
      explicit: true
    });
    if (!latest) {
      throw new Error("No previous Antigravity task session was found for this repository.");
    }
    resumeSessionId = latest.id;
  }

  if (!request.prompt && !resumeSessionId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }

  const approvalMode = request.plan ? "plan" : request.write ? "yolo" : null;
  const sandbox = request.plan ? "read-only" : request.write ? "workspace-write" : "read-only";

  const isStopGate = taskMetadata.stopGate;
  const result = await runAntigravityTurn(workspaceRoot, {
    resumeSessionId,
    prompt: request.prompt,
    defaultPrompt: resumeSessionId ? DEFAULT_CONTINUE_PROMPT : "",
    model: request.model,
    effort: request.effort,
    sandbox,
    approvalMode,
    onProgress: request.onProgress,
    persistThread: !isStopGate,
    threadName: resumeSessionId
      ? null
      : buildPersistentTaskThreadName(request.prompt || DEFAULT_CONTINUE_PROMPT)
  });

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.error?.message ?? result.stderr ?? "";
  const rendered = renderTaskResult(
    {
      rawOutput,
      failureMessage,
      reasoningSummary: result.reasoningSummary
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write: Boolean(request.write)
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    touchedFiles: result.touchedFiles,
    reasoningSummary: result.reasoningSummary
  };

  return {
    exitStatus: result.status,
    threadId: result.threadId,
    turnId: result.turnId,
    payload,
    rendered,
    summary: firstMeaningfulLine(
      rawOutput,
      firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)
    ),
    jobTitle: taskMetadata.title,
    jobClass: "task",
    stopGate: isStopGate,
    write: Boolean(request.write)
  };
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: `Antigravity ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  if (!resumeLast && String(prompt ?? "").includes(STOP_REVIEW_TASK_MARKER)) {
    return {
      title: "Antigravity Stop Gate Review",
      summary: "Stop-gate review of previous Claude turn",
      stopGate: true
    };
  }

  const title = resumeLast ? "Antigravity Resume" : "Antigravity Task";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Task";
  return {
    title,
    summary: shorten(prompt || fallbackSummary),
    stopGate: false
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /antigravity:status ${payload.jobId} for progress.\n`;
}

function getJobKindLabel(kind, jobClass) {
  if (kind === "adversarial-review") return "adversarial-review";
  return jobClass === "review" ? "review" : "rescue";
}

function createCompanionJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false, stopGate = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: getJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write,
    stopGate
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createCompanionJob({
    prefix: "task",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    stopGate: taskMetadata.stopGate,
    write
  });
}

function buildTaskRequest({ cwd, model, effort, prompt, write, plan, resumeLast, jobId }) {
  return { cwd, model, effort, prompt, write, plan, resumeLast, jobId };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  let execution;
  try {
    execution = await runTrackedJob(job, () => runner(progress), { logFile });
  } catch (error) {
    const envelope = {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
      jobId: job?.id ?? null,
      stderr: error instanceof Error && error.stack ? error.stack : null
    };
    if (options.json) {
      outputResult(envelope, true);
    } else {
      outputResult(
        `Antigravity companion failed: ${envelope.message}\n\n${JSON.stringify(envelope, null, 2)}`,
        false
      );
    }
    process.exitCode = 1;
    return { exitStatus: 1, payload: envelope, rendered: envelope.message };
  }
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedTaskWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "antigravity-companion.mjs");
  const child = spawn(
    process.execPath,
    [scriptPath, "task-worker", "--cwd", cwd, "--job-id", jobId],
    {
      cwd,
      env: process.env,
      detached: true,
      stdio: "ignore",
      windowsHide: true
    }
  );
  child.unref();
  return child;
}

function enqueueBackgroundTask(cwd, job, request) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const child = spawnDetachedTaskWorker(cwd, job.id);
  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: child.pid ?? null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  await runForegroundCommand(
    job,
    (progress) =>
      executeReviewRun({
        cwd,
        base: options.base,
        scope: options.scope,
        ...resolveModelSelection(options.model, normalizeReasoningEffort(options.effort)),
        focusText,
        reviewName: config.reviewName,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleReview(argv) {
  return handleReviewCommand(argv, { reviewName: "Review" });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file"],
    booleanOptions: [
      "json",
      "write",
      "plan",
      "resume-last",
      "resume",
      "fresh",
      "background"
    ],
    aliasMap: { m: "model" }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  // Resolve family + effort into a single slug so a suffixed model and a
  // separate --effort can never disagree.
  const { model, effort } = resolveModelSelection(
    options.model,
    normalizeReasoningEffort(options.effort)
  );
  const prompt = readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const plan = Boolean(options.plan);
  const write = plan ? false : options.write !== false;
  const taskMetadata = buildTaskRunMetadata({ prompt, resumeLast });

  if (options.background) {
    ensureAntigravityAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, write);
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      prompt,
      write,
      plan,
      resumeLast,
      jobId: job.id
    });
    const { payload } = enqueueBackgroundTask(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        plan,
        resumeLast,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for task-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = readStoredJob(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its task request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    { logFile: storedJob.logFile ?? null }
  );
  await runTrackedJob(
    { ...storedJob, workspaceRoot, logFile },
    () => executeTaskRun({ ...request, onProgress: progress }),
    { logFile }
  );
  // Detached worker has stdio:ignore, no open refs visible to us, but
  // a lingering `agy` child handle can keep the loop alive.
  // The job is fully persisted by this point; force-exit to release the pid.
  process.exit(0);
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    const { job } = resolveWaitTargetJob(cwd, { all: options.all });
    const snapshot = await waitForSingleJobSnapshot(cwd, job.id, {
      timeoutMs: options["timeout-ms"],
      pollIntervalMs: options["poll-interval-ms"]
    });
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = { job, storedJob };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable task found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable task found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? {};
  const sessionId = existing.threadId ?? job.threadId ?? null;

  const interrupt = await interruptAntigravityTurn(cwd, { sessionId });
  if (interrupt.attempted) {
    appendLogLine(
      job.logFile,
      interrupt.interrupted
        ? `Requested Antigravity session cancel for ${sessionId}.`
        : `Antigravity session cancel failed${interrupt.detail ? `: ${interrupt.detail}` : "."}`
    );
  }

  terminateProcessTree(job.pid ?? Number.NaN);
  appendLogLine(job.logFile, "Cancelled by user.");

  const completedAt = nowIso();
  const nextJob = {
    ...job,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    completedAt,
    errorMessage: "Cancelled by user."
  };

  writeJobFile(workspaceRoot, job.id, {
    ...existing,
    ...nextJob,
    cancelledAt: completedAt
  });
  upsertJob(workspaceRoot, {
    id: job.id,
    status: "cancelled",
    phase: "cancelled",
    pid: null,
    errorMessage: "Cancelled by user.",
    completedAt
  });

  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    turnInterruptAttempted: interrupt.attempted,
    turnInterrupted: interrupt.interrupted
  };

  outputCommandResult(payload, renderCancelReport(nextJob), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    printUsage();
    return;
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, { reviewName: "Adversarial Review" });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
