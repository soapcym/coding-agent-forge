import { resolve } from "node:path";

import { AgentLoop } from "./agent/agent-loop.js";
import { loadLiveModelConfig } from "./config/live-model-config.js";
import { AnthropicCompatibleModel } from "./models/anthropic-compatible-model.js";
import { echoTool } from "./tools/echo-tool.js";
import { ToolRegistry } from "./tools/tool-registry.js";
import { JsonlTrajectorySink } from "./trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "./trajectory/workspace-diff.js";

const config = loadLiveModelConfig();
const model = new AnthropicCompatibleModel(config);
const trajectoryPath = resolve("trajectories/live-minimax.jsonl");
const trajectory = new JsonlTrajectorySink(trajectoryPath);
await trajectory.reset();

const agent = new AgentLoop(
  model,
  new ToolRegistry([echoTool]),
  trajectory,
  {
    maxSteps: 4,
    workspaceDiffTracker: new DeclaredReadOnlyWorkspaceDiffTracker(),
  },
);

const task =
  process.env.LIVE_PROMPT ??
  'Call the echo tool exactly once with {"text":"MiniMax tool loop is reachable"}, read its result, then give a one-sentence final answer.';

const result = await agent.run(task);

console.log(
  JSON.stringify(
    {
      runId: result.runId,
      provider: model.name,
      baseUrl: config.baseUrl,
      modelId: config.modelId,
      status: result.status,
      finalAnswer: result.finalAnswer,
      steps: result.steps,
      error: result.error,
      trajectoryPath,
    },
    null,
    2,
  ),
);

if (result.status !== "completed") {
  process.exitCode = 1;
}
