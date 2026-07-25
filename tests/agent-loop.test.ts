import { describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { FakeModel } from "../src/models/fake-model.js";
import { echoTool } from "../src/tools/echo-tool.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("AgentLoop", () => {
  it("round-trips a tool observation before returning a final answer", async () => {
    const model = new FakeModel([
      {
        content: "Calling echo.",
        toolCalls: [
          {
            id: "call-1",
            name: "echo",
            input: { text: "observed" },
          },
        ],
      },
      {
        content: "Finished after reading the observation.",
        toolCalls: [],
      },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry([echoTool]),
      trajectory,
      { runIdFactory: () => "test-run" },
    );

    const result = await agent.run("Exercise the tool loop.");

    expect(result.status).toBe("completed");
    expect(result.finalAnswer).toBe("Finished after reading the observation.");
    expect(result.steps).toBe(2);
    expect(model.requests).toHaveLength(2);
    expect(model.requests[1]?.messages).toContainEqual({
      role: "tool",
      toolCallId: "call-1",
      content: "observed",
    });
    expect(trajectory.steps.map((step) => step.outcome)).toEqual([
      "continued",
      "completed",
    ]);
  });

  it("returns an unknown-tool error to the model as an observation", async () => {
    const model = new FakeModel([
      {
        content: "Trying an unavailable tool.",
        toolCalls: [
          {
            id: "missing-call",
            name: "missing_tool",
            input: {},
          },
        ],
      },
      {
        content: "Recovered from the tool error.",
        toolCalls: [],
      },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(model, new ToolRegistry(), trajectory, {
      runIdFactory: () => "unknown-tool-run",
    });

    const result = await agent.run("Exercise error feedback.");

    expect(result.status).toBe("completed");
    expect(model.requests[1]?.messages.at(-1)?.content).toBe(
      "ERROR: Unknown tool: missing_tool",
    );
    expect(trajectory.steps[0]?.observations[0]).toMatchObject({
      ok: false,
      toolName: "missing_tool",
    });
  });

  it("stops after the configured maximum number of model steps", async () => {
    const model = new FakeModel([
      {
        content: "I keep calling tools.",
        toolCalls: [
          {
            id: "call-1",
            name: "echo",
            input: { text: "still working" },
          },
        ],
      },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry([echoTool]),
      trajectory,
      {
        maxSteps: 1,
        runIdFactory: () => "max-step-run",
      },
    );

    const result = await agent.run("Do not loop forever.");

    expect(result.status).toBe("max_steps");
    expect(result.steps).toBe(1);
    expect(trajectory.steps[0]?.outcome).toBe("max_steps");
  });

  it("turns a model failure into a failed result and trace", async () => {
    const model = new FakeModel([
      {
        content: "First tool call.",
        toolCalls: [
          {
            id: "call-1",
            name: "echo",
            input: { text: "continue" },
          },
        ],
      },
    ]);
    const trajectory = new InMemoryTrajectorySink();
    const agent = new AgentLoop(
      model,
      new ToolRegistry([echoTool]),
      trajectory,
      {
        maxSteps: 2,
        runIdFactory: () => "model-failure-run",
      },
    );

    const result = await agent.run("Exhaust the scripted model.");

    expect(result.status).toBe("failed");
    expect(result.error).toContain("FakeModel exhausted");
    expect(trajectory.steps.at(-1)?.outcome).toBe("failed");
  });
});
