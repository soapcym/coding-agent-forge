import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { MacOsDirectoryPicker } from "./directory-picker.js";
import { startLocalGuiHttpServer } from "./http-server.js";
import { LocalGuiCoreHost } from "./local-core-host.js";
import { ProjectGrantStore } from "./project-grants.js";
import { LocalWorkspaceInspector } from "./workspace-inspector.js";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");
const storageDirectory = join(homedir(), ".studyai", "gui-host");
const grantStore = await ProjectGrantStore.create(storageDirectory);
const host = new LocalGuiCoreHost({
  grantStore,
  directoryPicker: new MacOsDirectoryPicker(),
});
const server = await startLocalGuiHttpServer({
  host,
  inspector: new LocalWorkspaceInspector(grantStore),
  staticDirectory: join(repositoryRoot, "gui-prototype"),
});

process.stdout.write(
  `Local FakeModel GUI Host listening on ${server.origin}\n`,
);
process.stdout.write(
  "Live providers are disabled. Open the URL locally and press Ctrl+C to stop.\n",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void (async () => {
      await server.close();
      await grantStore.close();
    })().finally(() => {
      process.exitCode = 0;
    });
  });
}
