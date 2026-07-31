import { launchStudyAiElectronRuntime } from "./runtime-bootstrap.js";

// Deliberately separate non-release entry used by local disposable debug
// packages and automated smoke. It never reads MiniMax configuration.
launchStudyAiElectronRuntime({ mode: "offline_fake" });
