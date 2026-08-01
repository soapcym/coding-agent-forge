import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";

import type { LocalGuiCoreHost } from "./local-core-host.js";
import type { LocalWorkspaceInspector } from "./workspace-inspector.js";

const MAX_REQUEST_BYTES = 64 * 1024;
const LOOPBACK_HOST = "127.0.0.1";

export interface LocalGuiHttpServer {
  origin: string;
  close(): Promise<void>;
}

export interface LocalGuiHttpServerOptions {
  host: LocalGuiCoreHost;
  inspector?: LocalWorkspaceInspector;
  staticDirectory: string;
  port?: number;
}

/**
 * Loopback-only HTTP transport. A random HttpOnly same-site capability cookie,
 * exact Origin/Host checks, JSON content type, and a hard body bound gate every
 * mutation request before it reaches the Core Host.
 */
export async function startLocalGuiHttpServer(
  options: LocalGuiHttpServerOptions,
): Promise<LocalGuiHttpServer> {
  const capability = randomBytes(32).toString("base64url");
  let expectedAuthority = "";
  const server = createServer((request, response) => {
    void handleRequest(
      request,
      response,
      options,
      capability,
      expectedAuthority,
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error("Local GUI Host did not bind a TCP port.");
  }
  expectedAuthority = `${LOOPBACK_HOST}:${address.port}`;
  const origin = `http://${expectedAuthority}`;
  let closePromise: Promise<void> | undefined;
  return {
    origin,
    close: () => {
      if (!closePromise) {
        const hostClosing = options.host.close();
        const serverClosing = new Promise<void>((resolve, reject) => {
          server.close((error) => {
            if (error) {
              reject(error);
            } else {
              resolve();
            }
          });
        });
        closePromise = Promise.all([
          hostClosing,
          serverClosing,
        ]).then(() => undefined);
      }
      return closePromise;
    },
  };
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  options: LocalGuiHttpServerOptions,
  capability: string,
  expectedAuthority: string,
): Promise<void> {
  applySecurityHeaders(response);
  if (
    expectedAuthority.length === 0 ||
    request.headers.host !== expectedAuthority
  ) {
    sendJson(response, 403, { error: "invalid_host" });
    return;
  }

  const url = new URL(request.url ?? "/", `http://${expectedAuthority}`);
  if (request.method === "GET") {
    await serveStatic(
      url.pathname,
      response,
      options.staticDirectory,
      capability,
    );
    return;
  }
  if (
    request.method !== "POST" ||
    (url.pathname !== "/api/core" &&
      url.pathname !== "/api/approval" &&
      url.pathname !== "/api/inspector" &&
      url.pathname !== "/api/checkpoint-replay" &&
      url.pathname !== "/api/context-resume" &&
      url.pathname !== "/api/local-export" &&
      url.pathname !== "/api/thread") ||
    (url.pathname === "/api/inspector" && options.inspector === undefined)
  ) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }
  if (
    request.headers.origin !== `http://${expectedAuthority}` ||
    request.headers["content-type"]?.split(";")[0]?.trim() !==
      "application/json" ||
    !hasCapabilityCookie(request.headers.cookie, capability)
  ) {
    sendJson(response, 403, { error: "unauthorized" });
    return;
  }

  let body: string;
  try {
    body = await readBoundedBody(request);
  } catch {
    sendJson(response, 413, { error: "request_too_large" });
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    sendJson(response, 400, { error: "invalid_json" });
    return;
  }
  sendJson(
    response,
    200,
    url.pathname === "/api/inspector"
      ? await options.inspector!.execute(parsed)
      : url.pathname === "/api/checkpoint-replay"
        ? await options.host.executeCheckpointReplay(parsed)
      : url.pathname === "/api/context-resume"
        ? await options.host.executeContextResume(parsed)
      : url.pathname === "/api/local-export"
        ? await options.host.executeLocalExport(parsed)
      : url.pathname === "/api/thread"
        ? await options.host.executeThread(parsed)
      : url.pathname === "/api/approval"
        ? await options.host.executeGuiApproval(parsed)
        : await options.host.execute(parsed),
  );
}

async function serveStatic(
  pathname: string,
  response: ServerResponse,
  staticDirectory: string,
  capability: string,
): Promise<void> {
  let relative: string;
  if (pathname === "/") {
    relative = "index.html";
    response.setHeader(
      "Set-Cookie",
      `studyai_gui=${capability}; HttpOnly; SameSite=Strict; Path=/`,
    );
  } else if (pathname === "/styles.css") {
    relative = "styles.css";
  } else {
    const match = /^\/assets\/([A-Za-z0-9._-]+)$/u.exec(pathname);
    if (!match || !match[1]) {
      sendJson(response, 404, { error: "not_found" });
      return;
    }
    relative = join("assets", match[1]);
  }
  const extension = extname(relative);
  const contentType =
    extension === ".html"
      ? "text/html; charset=utf-8"
      : extension === ".css"
        ? "text/css; charset=utf-8"
        : extension === ".js"
          ? "text/javascript; charset=utf-8"
          : extension === ".json"
            ? "application/json; charset=utf-8"
            : undefined;
  if (contentType === undefined) {
    sendJson(response, 404, { error: "not_found" });
    return;
  }
  try {
    const content = await readFile(join(staticDirectory, relative));
    response.statusCode = 200;
    response.setHeader("Content-Type", contentType);
    response.setHeader("Cache-Control", "no-store");
    response.end(content);
  } catch {
    sendJson(response, 404, { error: "not_found" });
  }
}

function readBoundedBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.byteLength;
      if (bytes > MAX_REQUEST_BYTES) {
        reject(new Error("Request body exceeds limit."));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (bytes <= MAX_REQUEST_BYTES) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    request.on("error", reject);
  });
}

function hasCapabilityCookie(
  cookieHeader: string | undefined,
  capability: string,
): boolean {
  return (
    cookieHeader
      ?.split(";")
      .map((part) => part.trim())
      .includes(`studyai_gui=${capability}`) === true
  );
}

function applySecurityHeaders(response: ServerResponse): void {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  response.setHeader("Content-Security-Policy", [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'none'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; "));
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: unknown,
): void {
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify(body));
}
