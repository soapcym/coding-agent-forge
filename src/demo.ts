import { resolve } from "node:path";

import { AgentLoop } from "./agent/agent-loop.js";
import { FakeModel } from "./models/fake-model.js";
import { echoTool } from "./tools/echo-tool.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { JsonlTrajectorySink } from "./trajectory/trajectory.js";

const model = new FakeModel([
  {
    content: "I will call the echo tool to verify the action loop.",
    toolCalls: [
      {
        id: "demo-call-1",
        name: "echo",
        input: { text: "Agent loop reached tool execution." },
      },
    ],
    usage: { inputTokens: 20, outputTokens: 12 },
  },
  {
    content:
      "Demo complete: model -> tool -> observation -> model -> final answer.",
    toolCalls: [],
    usage: { inputTokens: 32, outputTokens: 14 },
  },
]);

const registry = new ToolRegistry([echoTool]);
const trajectoryPath = resolve("trajectories/demo.jsonl");
const trajectory = new JsonlTrajectorySink(trajectoryPath);
await trajectory.reset();

const agent = new AgentLoop(model, registry, trajectory, {
  runIdFactory: () => "demo-run",
});

const result = await agent.run("Verify the minimum agent loop.");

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
