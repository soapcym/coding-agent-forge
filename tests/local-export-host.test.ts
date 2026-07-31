import {
  readFile,
  readdir,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import {
  CORE_EXPORT_SCHEMA_VERSION,
  type CoreSessionExportV1,
} from "../src/export/export-contract.js";
import {
  LocalSecureExportHost,
  type LocalExportAuditProjection,
  type LocalExportBinding,
} from "../src/gui-host/local-export.js";
import { FakeModel } from "../src/models/fake-model.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

const cleanupDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanupDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

const BINDING: LocalExportBinding = {
  projectId: "project-opaque",
  grantId: "grant-opaque",
  sessionId: "session-opaque",
  runId: "run-opaque",
};

describe("Host-owned secure local export", () => {
  it("requires a fresh exact confirmation before an atomic mode-0600 write", async () => {
    const directory = await temporaryDirectory();
    const outputPath = join(directory, "session.json");
    const document = await fakeModelDocument();
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: { pickExportFile: async () => outputPath },
      now: () => Date.parse("2026-07-31T10:00:00.000Z"),
      createIntentId: () => "export-intent-1",
      createTempToken: () => "a".repeat(32),
    });

    const projection = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document,
    });

    await expect(readFile(outputPath, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(projection).toMatchObject({
      intentId: "export-intent-1",
      projectId: BINDING.projectId,
      sessionId: BINDING.sessionId,
      runId: BINDING.runId,
      format: "json",
      destinationState: "new_file",
      overwriteRequired: false,
      status: "approval_required",
    });
    const projectedJson = JSON.stringify(projection);
    expect(projectedJson).not.toContain(outputPath);
    expect(projectedJson).not.toContain(BINDING.grantId);
    expect(projectedJson).not.toContain("offline-secret");
    expect(Object.keys(projection)).not.toContain("path");
    expect(Object.keys(projection)).not.toContain("content");

    const written = await host.confirm(
      confirmation(projection, BINDING, "approve", false),
    );

    expect(written.status).toBe("written");
    const file = await stat(outputPath);
    expect(file.mode & 0o7777).toBe(0o600);
    const content = await readFile(outputPath, "utf8");
    expect(content).toContain("Deterministic offline answer");
    expect(content).not.toContain("offline-secret");
    expect(content.endsWith("\n")).toBe(true);
    expect(host.listAudit()[0]?.status).toBe("written");
  });

  it("never overwrites without a separate explicit overwrite confirmation", async () => {
    const directory = await temporaryDirectory();
    const outputPath = join(directory, "session.md");
    await writeFile(outputPath, "original", { mode: 0o640 });
    let nextIntent = 1;
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: { pickExportFile: async () => outputPath },
      createIntentId: () => `export-intent-${nextIntent++}`,
      createTempToken: () => "b".repeat(32),
    });
    const document = await fakeModelDocument();
    const first = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "markdown",
      document,
    });

    expect(first.overwriteRequired).toBe(true);
    await expect(
      host.confirm(confirmation(first, BINDING, "approve", false)),
    ).rejects.toMatchObject({
      code: "EXPORT_OVERWRITE_APPROVAL_REQUIRED",
    });
    expect(await readFile(outputPath, "utf8")).toBe("original");

    const denied = await host.confirm(
      confirmation(first, BINDING, "deny", false),
    );
    expect(denied.status).toBe("denied");
    expect(await readFile(outputPath, "utf8")).toBe("original");

    const second = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "markdown",
      document,
    });
    await host.confirm(
      confirmation(second, BINDING, "approve", true),
    );
    expect(await readFile(outputPath, "utf8")).toContain(
      "# studyAI Session Export",
    );
    expect((await stat(outputPath)).mode & 0o7777).toBe(0o600);
  });

  it("consumes forged/stale confirmation bindings without writing", async () => {
    const directory = await temporaryDirectory();
    const outputPath = join(directory, "session.json");
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: { pickExportFile: async () => outputPath },
      createIntentId: () => "export-intent-stale",
      createTempToken: () => "c".repeat(32),
    });
    const projection = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document: await fakeModelDocument(),
    });

    await expect(
      host.confirm({
        ...confirmation(projection, BINDING, "approve", false),
        runId: "run-forged",
      }),
    ).rejects.toMatchObject({ code: "EXPORT_BINDING_STALE" });
    await expect(
      host.confirm(confirmation(projection, BINDING, "approve", false)),
    ).rejects.toMatchObject({ code: "EXPORT_APPROVAL_REQUIRED" });
    await expect(readFile(outputPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("fails closed when the selected destination or live authority changes", async () => {
    const directory = await temporaryDirectory();
    const changedPath = join(directory, "changed.json");
    const stalePath = join(directory, "stale.json");
    let pickerPath = changedPath;
    let current = true;
    let intent = 0;
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => current },
      filePicker: { pickExportFile: async () => pickerPath },
      createIntentId: () => `export-intent-${++intent}`,
      createTempToken: () => "d".repeat(32),
    });
    const document = await fakeModelDocument();
    const changed = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document,
    });
    await writeFile(changedPath, "new occupant");
    await expect(
      host.confirm(confirmation(changed, BINDING, "approve", false)),
    ).rejects.toMatchObject({
      code: "EXPORT_DESTINATION_CHANGED",
    });
    expect(await readFile(changedPath, "utf8")).toBe("new occupant");

    pickerPath = stalePath;
    const stale = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document,
    });
    current = false;
    await expect(
      host.confirm(confirmation(stale, BINDING, "approve", false)),
    ).rejects.toMatchObject({ code: "EXPORT_BINDING_STALE" });
    await expect(readFile(stalePath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("rejects path-like renderer fields, unsupported extensions, and symlinks", async () => {
    const directory = await temporaryDirectory();
    const target = join(directory, "target.json");
    const linkPath = join(directory, "link.json");
    await writeFile(target, "{}");
    await symlink(target, linkPath);
    let selected = join(directory, "output.html");
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: { pickExportFile: async () => selected },
    });
    const document = await fakeModelDocument();

    await expect(
      host.prepareIntent({
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        binding: BINDING,
        format: "json",
        document,
        path: join(directory, "forged.json"),
      }),
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_REQUEST" });

    await expect(
      host.prepareIntent({
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        binding: BINDING,
        format: "json",
        document,
      }),
    ).rejects.toMatchObject({
      code: "EXPORT_DESTINATION_UNAVAILABLE",
    });

    selected = linkPath;
    await expect(
      host.prepareIntent({
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        binding: BINDING,
        format: "json",
        document,
      }),
    ).rejects.toMatchObject({
      code: "EXPORT_DESTINATION_UNAVAILABLE",
    });

    const validPath = join(directory, "output.json");
    selected = validPath;
    const projection = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document,
    });
    await expect(
      host.confirm({
        ...confirmation(projection, BINDING, "approve", false),
        path: validPath,
      }),
    ).rejects.toMatchObject({ code: "EXPORT_INVALID_REQUEST" });
    await expect(readFile(validPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("expires approval state and clears all private state on close", async () => {
    const directory = await temporaryDirectory();
    const outputPath = join(directory, "session.json");
    let now = Date.parse("2026-07-31T10:00:00.000Z");
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: { pickExportFile: async () => outputPath },
      now: () => now,
      createIntentId: () => "export-intent-expiring",
    });
    const projection = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document: await fakeModelDocument(),
    });
    now += 5 * 60 * 1000;

    await expect(
      host.confirm(confirmation(projection, BINDING, "approve", false)),
    ).rejects.toMatchObject({ code: "EXPORT_APPROVAL_EXPIRED" });
    expect(host.listAudit()[0]).toMatchObject({
      status: "expired",
      errorCode: "EXPORT_APPROVAL_EXPIRED",
    });

    await host.close();
    expect(() => host.listAudit()).toThrowError(
      expect.objectContaining({ code: "EXPORT_CLOSED" }),
    );
    await expect(
      host.prepareIntent({
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        binding: BINDING,
        format: "json",
        document: await fakeModelDocument(),
      }),
    ).rejects.toMatchObject({ code: "EXPORT_CLOSED" });
  });

  it("serializes confirmation and prevents a close race from committing", async () => {
    const directory = await temporaryDirectory();
    const outputPath = join(directory, "session.json");
    let authorityCalls = 0;
    let releaseConfirmation: ((current: boolean) => void) | undefined;
    const confirmationGate = new Promise<boolean>((resolve) => {
      releaseConfirmation = resolve;
    });
    const host = new LocalSecureExportHost({
      authority: {
        isCurrent: () => {
          authorityCalls += 1;
          return authorityCalls === 3 ? confirmationGate : true;
        },
      },
      filePicker: { pickExportFile: async () => outputPath },
      createIntentId: () => "export-intent-close-race",
      createTempToken: () => "e".repeat(32),
    });
    const projection = await host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document: await fakeModelDocument(),
    });
    const command = confirmation(
      projection,
      BINDING,
      "approve",
      false,
    );
    const first = host.confirm(command);
    await Promise.resolve();
    await expect(host.confirm(command)).rejects.toMatchObject({
      code: "EXPORT_APPROVAL_REQUIRED",
    });

    const closing = host.close();
    releaseConfirmation?.(true);
    await expect(first).rejects.toMatchObject({ code: "EXPORT_CLOSED" });
    await closing;
    await expect(readFile(outputPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
    expect(await readdir(directory)).toEqual([]);
  });

  it("serializes native selections before they become pending intents", async () => {
    const directory = await temporaryDirectory();
    const pickerResolvers: Array<(path: string) => void> = [];
    let intent = 0;
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: {
        pickExportFile: () =>
          new Promise<string>((resolve) => {
            pickerResolvers.push(resolve);
          }),
      },
      createIntentId: () => `export-concurrent-${++intent}`,
    });
    const document = await fakeModelDocument();
    const first = host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document,
    });
    for (
      let attempt = 0;
      attempt < 20 && pickerResolvers.length < 1;
      attempt += 1
    ) {
      await Promise.resolve();
    }
    expect(pickerResolvers).toHaveLength(1);

    await expect(
      host.prepareIntent({
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        binding: BINDING,
        format: "json",
        document,
      }),
    ).rejects.toMatchObject({ code: "EXPORT_APPROVAL_REQUIRED" });

    pickerResolvers[0]?.(join(directory, "session-0.json"));
    await expect(first).resolves.toMatchObject({
      status: "approval_required",
    });
    expect(
      host
        .listAudit()
        .filter((entry) => entry.status === "approval_required"),
    ).toHaveLength(1);
    await host.close();
  });

  it("maps native picker failures to a fixed non-echoing error", async () => {
    const privatePath = "/Users/private/export.json";
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: {
        pickExportFile: async () => {
          throw new Error(`picker failed at ${privatePath}`);
        },
      },
    });

    let failure: unknown;
    try {
      await host.prepareIntent({
        schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
        binding: BINDING,
        format: "json",
        document: await fakeModelDocument(),
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      code: "EXPORT_DESTINATION_UNAVAILABLE",
    });
    expect(String(failure)).not.toContain(privatePath);
  });

  it("cannot retain a new private intent after close wins preparation", async () => {
    const directory = await temporaryDirectory();
    const outputPath = join(directory, "session.json");
    let authorityCalls = 0;
    let releasePostPicker: ((current: boolean) => void) | undefined;
    const postPickerGate = new Promise<boolean>((resolve) => {
      releasePostPicker = resolve;
    });
    const host = new LocalSecureExportHost({
      authority: {
        isCurrent: () => {
          authorityCalls += 1;
          return authorityCalls === 2 ? postPickerGate : true;
        },
      },
      filePicker: { pickExportFile: async () => outputPath },
      createIntentId: () => "export-prepare-close-race",
    });
    const preparing = host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document: await fakeModelDocument(),
    });
    for (
      let attempt = 0;
      attempt < 20 && authorityCalls < 2;
      attempt += 1
    ) {
      await Promise.resolve();
    }
    expect(authorityCalls).toBe(2);
    await host.close();
    releasePostPicker?.(true);

    await expect(preparing).rejects.toMatchObject({
      code: "EXPORT_CLOSED",
    });
    await expect(readFile(outputPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("does not launch a native picker after close wins authority validation", async () => {
    const directory = await temporaryDirectory();
    let releaseAuthority: ((current: boolean) => void) | undefined;
    const authorityGate = new Promise<boolean>((resolve) => {
      releaseAuthority = resolve;
    });
    let pickerCalls = 0;
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => authorityGate },
      filePicker: {
        pickExportFile: async () => {
          pickerCalls += 1;
          return join(directory, "session.json");
        },
      },
    });
    const preparing = host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document: await fakeModelDocument(),
    });
    await Promise.resolve();
    await host.close();
    releaseAuthority?.(true);

    await expect(preparing).rejects.toMatchObject({
      code: "EXPORT_CLOSED",
    });
    expect(pickerCalls).toBe(0);
  });

  it("aborts an already-open trusted picker when Host closes", async () => {
    let observedSignal: AbortSignal | undefined;
    let pickerStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      pickerStarted = resolve;
    });
    const host = new LocalSecureExportHost({
      authority: { isCurrent: () => true },
      filePicker: {
        pickExportFile: ({ signal }) => {
          observedSignal = signal;
          pickerStarted?.();
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => reject(new Error("picker aborted")),
              { once: true },
            );
          });
        },
      },
    });
    const preparing = host.prepareIntent({
      schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
      binding: BINDING,
      format: "json",
      document: await fakeModelDocument(),
    });
    await started;
    await host.close();

    expect(observedSignal?.aborted).toBe(true);
    await expect(preparing).rejects.toMatchObject({
      code: "EXPORT_CLOSED",
    });
  });
});

async function fakeModelDocument(): Promise<CoreSessionExportV1> {
  const model = new FakeModel([
    {
      content: "Deterministic offline answer token=offline-secret",
      toolCalls: [],
    },
  ]);
  const agent = new AgentLoop(
    model,
    new ToolRegistry(),
    new InMemoryTrajectorySink(),
    { runIdFactory: () => BINDING.runId },
  );
  const result = await agent.run("Export this local session.");
  return {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    kind: "session_summary",
    createdAt: "2026-07-31T10:00:00.000Z",
    references: {
      project: BINDING.projectId,
      session: BINDING.sessionId,
      run: result.runId,
    },
    status: "completed",
    title: "Offline FakeModel session",
    summary: result.finalAnswer ?? "",
    messages: [
      { kind: "request", content: "Export this local session." },
      { kind: "response", content: result.finalAnswer ?? "" },
    ],
  };
}

function confirmation(
  projection: LocalExportAuditProjection,
  binding: LocalExportBinding,
  decision: "approve" | "deny",
  overwrite: boolean,
): Record<string, unknown> {
  return {
    schemaVersion: CORE_EXPORT_SCHEMA_VERSION,
    intentId: projection.intentId,
    projectId: binding.projectId,
    grantId: binding.grantId,
    sessionId: binding.sessionId,
    runId: binding.runId,
    exportDigest: projection.exportDigest,
    decision,
    overwrite,
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "studyai-export-test-"));
  cleanupDirectories.push(directory);
  return directory;
}
