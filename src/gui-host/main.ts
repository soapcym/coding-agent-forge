import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { MacOsDirectoryPicker } from "./directory-picker.js";
import {
  startLocalGuiHttpServer,
  type LocalGuiHttpServer,
} from "./http-server.js";
import { createLocalGuiHostResources } from "./runtime-resources.js";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");
const storageDirectory = join(homedir(), ".studyai", "gui-host");
const resources = await createLocalGuiHostResources({
  storageDirectory,
  directoryPicker: new MacOsDirectoryPicker(),
  provider: {
    mode: "deepseek_live",
    envFilePath: join(repositoryRoot, ".env"),
  },
});
let server: LocalGuiHttpServer;
try {
  server = await startLocalGuiHttpServer({
    host: resources.host,
    inspector: resources.inspector,
    staticDirectory: join(repositoryRoot, "gui-prototype"),
  });
} catch (error) {
  try {
    await resources.close();
  } catch (closeError) {
    throw new AggregateError(
      [error, closeError],
      "Local GUI Host startup and cleanup failed.",
    );
  }
  throw error;
}

process.stdout.write(
  `Local DeepSeek V4 Flash GUI Host listening on ${server.origin}\n`,
);
process.stdout.write(
  "Provider requests begin only after a task is submitted. Open the URL locally and press Ctrl+C to stop.\n",
);

let shutdownPromise: Promise<void> | undefined;
function shutdown(): Promise<void> {
  shutdownPromise ??= (async () => {
    try {
      await server.close();
    } finally {
      await resources.close();
    }
  })();
  return shutdownPromise;
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void shutdown().then(
      () => {
        process.exitCode = 0;
      },
      () => {
        process.stderr.write(
          "Local GUI Host shutdown did not complete cleanly.\n",
        );
        process.exitCode = 1;
      },
    );
  });
}
