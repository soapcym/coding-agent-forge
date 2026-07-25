import { loadLiveModelConfig } from "./config/live-model-config.js";
import { probeMiniMax } from "./models/minimax-probe.js";

const config = loadLiveModelConfig();
const result = await probeMiniMax(config);

console.log(JSON.stringify(result, null, 2));

if (!result.modelAvailable) {
  console.error(
    `Configured model ${result.modelId} was not returned by the endpoint.`,
  );
  process.exitCode = 1;
}
