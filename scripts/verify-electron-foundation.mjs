import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const root = process.cwd();
const requiredFiles = [
  "dist-electron/electron/runtime-main.js",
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
const forbidden = [
  /sourceMappingURL=/u,
  /\bhttps?:\/\//u,
  /@anthropic-ai/u,
  /\bMiniMax\b/u,
  /process\.env/u,
  /\bchild_process\b/u,
  /\bfetch\s*\(/u,
  /\bWebSocket\b/u,
  /node:(?:http|https|net|tls|dgram)\b/u,
];
for (const path of files) {
  const content = readFileSync(path, "utf8");
  for (const pattern of forbidden) {
    if (pattern.test(content)) {
      throw new Error(
        `Forbidden Electron foundation content in ${relative(root, path)}: ${pattern}`,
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
  `Electron foundation verified: ${files.length} local-only files scanned.\n`,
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
