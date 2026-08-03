import { describe, expect, it, vi } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { FakeModel } from "../src/models/fake-model.js";
import { AgentSession } from "../src/session/agent-session.js";
import { echoTool } from "../src/tools/echo-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import { ObservationProjector } from "../src/observability/projection.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import { projectGuiObservationEvent } from "../src/observability/renderers.js";

describe("Action 25 ObservationEvent runtime", () => {
  it("projects correlated ordered metadata without free text or raw tool/provider data", async () => {
    const model = new FakeModel([
      {
        content: "Authorization: Bearer secret-value",
        toolCalls: [{
          id: "tool-call-private",
          name: "echo",
          input: { text: "private tool input" },
        }],
        providerState: { reasoning: "private provider state" },
      },
      { content: "done", toolCalls: [] },
    ]);
    const session = new AgentSession(
      new AgentLoop(
        model,
        new ToolRegistry([echoTool]),
        new InMemoryTrajectorySink(),
      ),
      {
        sessionIdFactory: () => "session-private-id",
        runIdFactory: () => "run-private-id",
        nowFactory: () => new Date("2026-08-03T00:00:00.000Z"),
      },
    );
    const observations: ObservationEvent[] = [];
    session.subscribeObservations((event) => observations.push(event));

    await session.run("private task text");

    expect(observations.map((event) => event.observationSequence)).toEqual(
      observations.map((_event, index) => index),
    );
    expect(new Set(observations.map((event) => event.runRef)).size).toBe(1);
    expect(observations.at(-1)).toMatchObject({
      kind: "task_terminal",
      outcome: "completed",
    });
    const serialized = JSON.stringify(observations);
    for (const forbidden of [
      "secret-value",
      "private tool input",
      "private provider state",
      "private task text",
      "session-private-id",
      "run-private-id",
      "tool-call-private",
      '"path"',
      '"content"',
      '"input"',
      '"output"',
      '"providerState"',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(projectGuiObservationEvent(observations[0]!)).toEqual(observations[0]);
  });

  it("keeps a throwing observability consumer non-authoritative", async () => {
    const session = new AgentSession(
      new AgentLoop(
        new FakeModel([{ content: "done", toolCalls: [] }]),
        new ToolRegistry(),
        new InMemoryTrajectorySink(),
      ),
    );
    session.subscribeObservations(() => { throw new Error("renderer failure"); });
    await expect(session.run("fixed")).resolves.toMatchObject({
      stopReason: "completed",
    });
  });

  it("accepts only the bounded Action 24 plan projection seam", () => {
    const projector = new ObservationProjector();
    const projected = projector.project({
      type: "plan_updated",
      sessionId: "session",
      runId: "run",
      sequence: 4,
      timestamp: "2026-08-03T00:00:00.000Z",
      plan: {
        status: "active",
        stepCount: 3,
        completedCount: 1,
        blockedCount: 0,
        staleCount: 1,
        budget: { exhausted: false },
      },
    });
    expect(projected).toEqual([
      expect.objectContaining({
        kind: "plan_updated",
        stepCount: 3,
        completedCount: 1,
        staleCount: 1,
      }),
    ]);
    expect(JSON.stringify(projected)).not.toMatch(/objective|evidence|path|instruction/u);
    expect(projector.project({
      type: "plan_updated",
      sessionId: "session",
      runId: "run",
      sequence: 5,
      timestamp: "2026-08-03T00:00:00.000Z",
      plan: {
        status: "active",
        stepCount: 1,
        completedCount: 2,
        blockedCount: 0,
        staleCount: 0,
        budget: { exhausted: false },
      },
    })).toEqual([]);
  });

  it("aggregates only bounded counts and duration/step buckets", () => {
    const projector = new ObservationProjector();
    const started = projector.project({
      type: "run_started",
      sessionId: "s",
      runId: "r",
      sequence: 0,
      timestamp: "2026-08-03T00:00:00.000Z",
      contextMessageCount: 0,
    });
    const terminal = projector.project({
      type: "run_completed",
      sessionId: "s",
      runId: "r",
      sequence: 1,
      timestamp: "2026-08-03T00:00:00.020Z",
      stopReason: "completed",
      steps: 1,
      usage: {},
    });
    expect(aggregateObservationMetrics([...started, ...terminal])).toMatchObject({
      runCount: 1,
      terminalCount: 1,
      completedCount: 1,
      stepBuckets: { one: 1 },
      durationBuckets: { under_100ms: 1 },
    });
  });
});
