import { join } from "node:path";

import {
  ELECTRON_REPOSITORY_ROOT,
  launchStudyAiElectronRuntime,
} from "./runtime-bootstrap.js";

// Production/dev Desktop defaults to MiniMax. Configuration is read only by
// the trusted Host from the project-local file and never crosses IPC.
launchStudyAiElectronRuntime({
  mode: "minimax_live",
  envFilePath: join(ELECTRON_REPOSITORY_ROOT, ".env"),
});
