import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const requiredFiles = [
  "dist-electron/electron/runtime-main.js",
  "dist-electron/electron/runtime-debug-main.js",
  "dist-electron/electron/desktop-main.js",
  "dist-electron/electron/ipc-router.js",
  "electron/preload.cjs",
  "electron/renderer.html",
  "gui-prototype/assets/app.js",
];
for (const path of requiredFiles) {
  if (!statSync(join(root, path)).isFile()) {
    throw new Error(`Missing Electron foundation artifact: ${path}`);
  }
}

const files = [
  ...walk(join(root, "dist-electron")),
  ...walk(join(root, "electron")),
];
const universallyForbidden = [
  /sourceMappingURL=/u,
  /\bchild_process\b/u,
  /\bWebSocket\b/u,
  /node:(?:http|https|net|tls|dgram)\b/u,
];
for (const path of files) {
  const content = readFileSync(path, "utf8");
  for (const pattern of universallyForbidden) {
    if (pattern.test(content)) {
      throw new Error(
        `Forbidden Electron foundation content in ${relative(root, path)}: ${pattern}`,
      );
    }
  }
}

// Provider/network authority is allowed only in trusted compiled Host/main
// modules. The preload, renderer document, and browser assets remain unable to
// read environment/configuration or initiate provider traffic.
const rendererBoundaryFiles = [
  ...walk(join(root, "gui-prototype", "assets")),
  ...walk(join(root, "electron")),
];
const rendererForbidden = [
  /api\.minimax(?:i\.com|\.io)/u,
  /@anthropic-ai/u,
  /process\.env/u,
  /\bWebSocket\b/u,
  /ANTHROPIC_API_KEY/u,
];
for (const path of rendererBoundaryFiles) {
  const content = readFileSync(path, "utf8");
  for (const pattern of rendererForbidden) {
    if (pattern.test(content)) {
      throw new Error(
        `Forbidden renderer-boundary content in ${relative(root, path)}: ${pattern}`,
      );
    }
  }
}

const preload = readFileSync(
  join(root, "electron", "preload.cjs"),
  "utf8",
);
for (const forbiddenApi of [
  "ipcRenderer.send",
  "ipcRenderer.on",
  "ipcRenderer.once",
  "webFrame",
  "shell",
]) {
  if (preload.includes(forbiddenApi)) {
    throw new Error(
      `Electron preload exposes forbidden API: ${forbiddenApi}`,
    );
  }
}

process.stdout.write(
  `Electron foundation verified: ${files.length} trusted files and ${rendererBoundaryFiles.length} renderer-boundary files scanned.\n`,
);

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...walk(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}
