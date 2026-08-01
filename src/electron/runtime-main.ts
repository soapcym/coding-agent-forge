import { join } from "node:path";

import {
  ELECTRON_REPOSITORY_ROOT,
  launchStudyAiElectronRuntime,
} from "./runtime-bootstrap.js";

// Production/dev Desktop defaults to DeepSeek Responses. Configuration is read only by
// the trusted Host from the project-local file and never crosses IPC.
launchStudyAiElectronRuntime({
  mode: "deepseek_live",
  envFilePath: join(ELECTRON_REPOSITORY_ROOT, ".env"),
});
