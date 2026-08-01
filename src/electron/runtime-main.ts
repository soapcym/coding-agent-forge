import { app } from "electron";
import { join } from "node:path";

import {
  launchStudyAiElectronRuntime,
} from "./runtime-bootstrap.js";

const applicationSupportDirectory = (app as {
  getPath(name: "appData"): string;
}).getPath("appData");

// Production Desktop defaults to DeepSeek Responses. Only trusted main/Host code
// receives this fixed external path; the bundle and project-root .env are never read.
launchStudyAiElectronRuntime({
  mode: "deepseek_live",
  envFilePath: join(applicationSupportDirectory, "studyAI", "live.env"),
});
