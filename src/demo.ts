import { resolve } from "node:path";

import { AgentLoop } from "./agent/agent-loop.js";
import { FakeModel } from "./models/fake-model.js";
import { readOnlyFilesystemTools } from "./tools/filesystem-tools.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { JsonlTrajectorySink } from "./trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "./trajectory/workspace-diff.js";

const model = new FakeModel([
  {
    content: "I will search README.md through the read-only tool boundary.",
    toolCalls: [
      {
        id: "demo-call-1",
        name: "search_code",
        input: {
          path: "README.md",
          query: "task -> model -> tool call",
          maxResults: 3,
        },
      },
    ],
    usage: { inputTokens: 20, outputTokens: 12 },
  },
  {
    content:
      "Demo complete: the bounded search tool found the agent-loop description.",
    toolCalls: [],
    usage: { inputTokens: 32, outputTokens: 14 },
  },
]);

const registry = new ToolRegistry(readOnlyFilesystemTools);
const trajectoryPath = resolve("trajectories/demo.jsonl");
const trajectory = new JsonlTrajectorySink(trajectoryPath);
await trajectory.reset();

const agent = new AgentLoop(model, registry, trajectory, {
  runIdFactory: () => "demo-run",
  workspaceDiffTracker: new DeclaredReadOnlyWorkspaceDiffTracker(),
});

const result = await agent.run(
  "Use a read-only workspace tool to verify the documented agent loop.",
);

console.log(
  JSON.stringify(
    {
      ...result,
      messages: result.messages.map(({ role, content, toolCallId, toolCalls }) => ({
        role,
        content,
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
      })),
      trajectoryPath,
    },
    null,
    2,
  ),
);
