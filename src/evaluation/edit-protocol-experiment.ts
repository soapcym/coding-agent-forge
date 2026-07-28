import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";

import { aggregateEditProtocolRuns, renderEditProtocolAggregateMarkdown } from "./edit-protocol-aggregate.js";
import {
  buildDeterministicResponses,
  createOfflineEditProtocolAgent,
} from "./offline-edit-protocol-agent.js";
import { createEditProtocolManifest } from "./edit-protocol-matrix.js";
import type {
  EditProtocolAggregateReport,
  EditProtocolExperimentManifest,
  EditProtocolRunMetrics,
  EditProtocolRunReport,
} from "./edit-protocol-types.js";
import { EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION } from "./edit-protocol-types.js";
import { EvaluationRunner, type EvaluationRunnerOptions } from "./runner.js";
import { EVALUATION_TASKS } from "./tasks.js";
import type { EvaluationReport, EvaluationTask } from "./types.js";
import { snapshotWorkspace } from "./workspace.js";
import { applyPatchTool } from "../tools/apply-patch-tool.js";
import {
  searchReplaceTool,
  writeFileTool,
} from "../tools/controlled-edit-tools.js";
import { readOnlyFilesystemTools } from "../tools/filesystem-tools.js";

const MAX_RAW_REPORT_BYTES = 2 * 1024 * 1024;
const MAX_AGGREGATE_REPORT_BYTES = 4 * 1024 * 1024;

export interface RunEditProtocolExperimentOptions {
  experimentId: string;
  repetitions?: number;
  seed?: string;
  sourceRevision?: string;
  sourceState?: "clean" | "dirty" | "unavailable";
  workspaceRoot?: string;
  runnerOptionsFactory?: (
    runId: string,
    taskId: string,
  ) => Omit<EvaluationRunnerOptions, "workspaceRoot" | "evaluationIdFactory">;
}

export interface EditProtocolExperimentResult {
  manifest: EditProtocolExperimentManifest;
  runs: EditProtocolRunReport[];
  aggregate: EditProtocolAggregateReport;
}

export async function runEditProtocolExperiment(
  options: RunEditProtocolExperimentOptions,
): Promise<EditProtocolExperimentResult> {
  const manifest = createEditProtocolManifest(options);
  await populateProvenance(manifest);
  const tasks = new Map(EVALUATION_TASKS.map((task) => [task.id, task]));
  const profiles = new Map(
    manifest.profiles.map((profile) => [profile.id, profile]),
  );
  const runs: EditProtocolRunReport[] = [];

  for (const cell of manifest.cells) {
    const profile = profiles.get(cell.profile);
    const task = tasks.get(cell.taskId);
    if (!profile || !task) {
      throw new Error(`Invalid matrix cell ${cell.taskId}/${cell.profile}.`);
    }
    const runId = [
      manifest.experimentId,
      cell.profile,
      cell.taskId,
      `r${cell.repetition}`,
    ].join("--");
    if (!cell.applicability.applicable) {
      runs.push({
        schemaVersion: EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION,
        experimentId: manifest.experimentId,
        runId,
        mode: "offline_fake_model",
        seed: manifest.seed,
        taskId: cell.taskId,
        profile: cell.profile,
        editTool: profile.editTool,
        repetition: cell.repetition,
        applicability: { ...cell.applicability },
      });
      continue;
    }

    const agent = createOfflineEditProtocolAgent({
      profile,
      taskId: task.id,
      repetition: cell.repetition,
      runId,
      seed: manifest.seed,
    });
    const runnerOptions =
      options.runnerOptionsFactory?.(runId, task.id) ?? {};
    const runner = new EvaluationRunner(agent, {
      ...runnerOptions,
      ...(options.workspaceRoot === undefined
        ? {}
        : { workspaceRoot: options.workspaceRoot }),
      evaluationIdFactory: () => runId,
    });
    const evaluation = await runner.run(taskForProfile(task, profile.editTool));
    runs.push({
      schemaVersion: EDIT_PROTOCOL_EXPERIMENT_SCHEMA_VERSION,
      experimentId: manifest.experimentId,
      runId,
      mode: "offline_fake_model",
      seed: manifest.seed,
      taskId: cell.taskId,
      profile: cell.profile,
      editTool: profile.editTool,
      repetition: cell.repetition,
      applicability: { ...cell.applicability },
      evaluation,
      metrics: deriveEditProtocolRunMetrics(evaluation, profile.editTool),
    });
  }

  return {
    manifest,
    runs,
    aggregate: aggregateEditProtocolRuns(manifest, runs),
  };
}

export async function writeEditProtocolExperiment(
  result: EditProtocolExperimentResult,
  outputDirectory: string,
): Promise<void> {
  const target = resolve(outputDirectory);
  const parent = dirname(target);
  await mkdir(parent, { recursive: true });
  if (await pathExists(target)) {
    throw fileExistsError(target);
  }
  const staging = await mkdtemp(
    join(parent, `.${basename(target)}.staging-`),
  );
  try {
    const rawDirectory = join(staging, "raw");
    await mkdir(rawDirectory);
    await writeJsonExclusive(
      join(staging, "manifest.json"),
      result.manifest,
      MAX_AGGREGATE_REPORT_BYTES,
    );
    for (const run of result.runs) {
      const rawPath = resolve(rawDirectory, `${run.runId}.json`);
      if (!rawPath.startsWith(`${rawDirectory}${sep}`)) {
        throw new Error(`Raw report path escaped output directory: ${run.runId}`);
      }
      await writeJsonExclusive(rawPath, run, MAX_RAW_REPORT_BYTES);
    }
    await writeJsonExclusive(
      join(staging, "aggregate.json"),
      result.aggregate,
      MAX_AGGREGATE_REPORT_BYTES,
    );
    await writeTextExclusive(
      join(staging, "aggregate.md"),
      renderEditProtocolAggregateMarkdown(result.aggregate),
      MAX_AGGREGATE_REPORT_BYTES,
    );
    await rename(staging, target);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

function taskForProfile(
  task: EvaluationTask,
  editTool: string,
): EvaluationTask {
  return {
    ...task,
    allowedTools: [
      "list_files",
      "read_file",
      "search_code",
      editTool,
    ],
    budget: { ...task.budget },
    graderRules: structuredClone(task.graderRules),
  };
}

export function deriveEditProtocolRunMetrics(
  evaluation: EvaluationReport,
  editTool: string,
): EditProtocolRunMetrics {
  const editMetric =
    evaluation.agent.executionMetrics?.toolCalls.byTool.find(
      (metric) => metric.name === editTool,
    );
  const editFailures = editMetric?.failures ?? 0;
  const unexpectedDiff = evaluation.grader.checks.some(
    (check) =>
      !check.passed &&
      (check.kind === "allowed_changes" ||
        PRESERVATION_CHECK_IDS.has(check.id)),
  );
  return {
    taskSuccess: evaluation.passed,
    agentSteps: evaluation.budget.observed.steps,
    modelCalls: evaluation.agent.executionMetrics?.modelCalls ?? 0,
    editAttempts: editMetric?.attempts ?? 0,
    editFailures,
    recoveredAfterEditFailure: editFailures > 0 && evaluation.passed,
    durationMs: evaluation.budget.observed.durationMs,
    tokens: structuredClone(evaluation.budget.observed.tokens),
    unexpectedDiff,
    stopReason: evaluation.stopReason,
  };
}

const PRESERVATION_CHECK_IDS = new Set([
  "unchanged-port",
  "app-config-keys",
  "search-preserved",
  "feature-config-keys",
  "current-config-preserved",
  "queue-preserved",
  "worker-config-keys",
  "title-preserved",
  "original-description-preserved",
  "document-exact-result",
]);

async function populateProvenance(
  manifest: EditProtocolExperimentManifest,
): Promise<void> {
  const fixtureSha256ByTask: Record<string, string> = {};
  for (const task of EVALUATION_TASKS) {
    const snapshot = await snapshotWorkspace(task.fixturePath);
    fixtureSha256ByTask[task.id] = sha256(
      [...snapshot.entries()].map(([path, entry]) => ({
        path,
        sha256: entry.sha256,
        bytes: entry.bytes,
      })),
    );
  }
  const toolDefinitions = [
    ...readOnlyFilesystemTools,
    applyPatchTool,
    searchReplaceTool,
    writeFileTool,
  ].map((tool) => ({
    name: tool.definition.name,
    description: tool.definition.description,
    inputSchema: tool.definition.inputSchema,
    executionMode: tool.executionMode ?? "serial",
  }));
  const responseScripts = manifest.cells
    .filter((cell) => cell.applicability.applicable)
    .map((cell) => ({
      taskId: cell.taskId,
      profile: cell.profile,
      repetition: cell.repetition,
      responses: buildDeterministicResponses(
        cell.profile,
        cell.taskId,
        cell.repetition,
        manifest.seed,
      ),
    }));
  const fingerprints = {
    systemPromptSha256: sha256(manifest.systemPrompt),
    taskDefinitionsSha256: sha256({
      tasks: EVALUATION_TASKS.map((task) => ({
        id: task.id,
        instruction: task.instruction,
        budget: task.budget,
        graderRules: task.graderRules,
      })),
      cells: manifest.cells,
    }),
    toolDefinitionsSha256: sha256(toolDefinitions),
    responseScriptsSha256: sha256(responseScripts),
    fixtureSha256ByTask,
    protocolSha256: "",
  };
  fingerprints.protocolSha256 = sha256({
    implementationVersion: manifest.provenance.implementationVersion,
    seed: manifest.seed,
    repetitions: manifest.repetitions,
    fairness: manifest.fairness,
    fingerprints: {
      ...fingerprints,
      protocolSha256: undefined,
    },
  });
  manifest.provenance.fingerprints = fingerprints;
}

function sha256(value: unknown): string {
  return createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
}

async function writeJsonExclusive(
  path: string,
  value: unknown,
  maxBytes: number,
): Promise<void> {
  await writeTextExclusive(path, `${JSON.stringify(value, null, 2)}\n`, maxBytes);
}

async function writeTextExclusive(
  path: string,
  content: string,
  maxBytes: number,
): Promise<void> {
  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    throw new Error(`Refusing to write oversized experiment artifact: ${path}`);
  }
  await writeFile(path, content, { encoding: "utf8", flag: "wx" });
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return false;
    }
    throw error;
  }
}

function fileExistsError(path: string): NodeJS.ErrnoException {
  const error = new Error(
    `Experiment output already exists and will not be overwritten: ${path}`,
  ) as NodeJS.ErrnoException;
  error.code = "EEXIST";
  return error;
}
