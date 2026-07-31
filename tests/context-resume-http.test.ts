import {
  mkdir,
  mkdtemp,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { startLocalGuiHttpServer } from "../src/gui-host/http-server.js";
import type { LocalGuiCoreHost } from "../src/gui-host/local-core-host.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("Context/Resume loopback HTTP projection", () => {
  it("uses the existing same-origin capability gate and one fixed endpoint", async () => {
    const root = await mkdtemp(join(tmpdir(), "context-http-"));
    roots.push(root);
    const assets = join(root, "assets");
    await mkdir(assets);
    await writeFile(join(root, "index.html"), "<!doctype html>");
    const executeContextResume = vi.fn(
      async (raw: unknown) => {
        const request = raw as { requestId: string };
        return {
          schemaVersion: 1,
          requestId: request.requestId,
          ok: true,
          data: {
            kind: "recovery_candidates",
            candidates: [],
          },
        };
      },
    );
    const close = vi.fn(async () => undefined);
    const host = {
      executeContextResume,
      close,
    } as unknown as LocalGuiCoreHost;
    const server = await startLocalGuiHttpServer({
      host,
      staticDirectory: root,
    });
    const bootstrap = await fetch(server.origin);
    const cookie = bootstrap.headers
      .get("set-cookie")
      ?.split(";")[0];
    expect(cookie).toMatch(/^studyai_gui=/u);

    const command = {
      schemaVersion: 1,
      requestId: "context-http-list",
      command: "list_recovery_candidates",
      projectId: "project-http",
      grantId: "grant-http",
    };
    const accepted = await fetch(
      `${server.origin}/api/context-resume`,
      {
        method: "POST",
        headers: {
          Origin: server.origin,
          "Content-Type": "application/json",
          Cookie: cookie!,
        },
        body: JSON.stringify(command),
      },
    );
    expect(accepted.status).toBe(200);
    await expect(accepted.json()).resolves.toMatchObject({
      requestId: command.requestId,
      ok: true,
      data: {
        kind: "recovery_candidates",
        candidates: [],
      },
    });
    expect(executeContextResume).toHaveBeenCalledWith(command);

    const rejected = await fetch(
      `${server.origin}/api/context-resume`,
      {
        method: "POST",
        headers: {
          Origin: "http://renderer.invalid",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(command),
      },
    );
    expect(rejected.status).toBe(403);
    expect(executeContextResume).toHaveBeenCalledOnce();
    await server.close();
    expect(close).toHaveBeenCalledOnce();
  });
});
