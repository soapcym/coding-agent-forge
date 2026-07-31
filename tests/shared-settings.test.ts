import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  FileSharedSettingsStore,
  SHARED_SETTINGS_SCHEMA_VERSION,
  SharedSettingsStoreError,
  decodeSharedAgentSettings,
} from "../src/context-resume/shared-settings.js";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, { recursive: true, force: true }),
    ),
  );
});

describe("FileSharedSettingsStore", () => {
  it("uses revision compare-and-swap for deterministic concurrent-window writes", async () => {
    const { store } = await openStore();
    const initial = store.read();
    const outcomes = await Promise.allSettled([
      store.update(initial.settings.revision, {
        contextMaxMessages: 64,
      }),
      store.update(initial.settings.revision, {
        checkpointOnTerminal: false,
      }),
    ]);

    expect(outcomes.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find(
      (item): item is PromiseRejectedResult =>
        item.status === "rejected",
    );
    expect(rejected?.reason).toMatchObject({
      code: "SETTINGS_CONFLICT",
      committed: false,
    });
    expect(store.read().settings.revision).toBe(1);
    await store.close();
  });

  it("migrates the bounded v0 shape before serving v1", async () => {
    const root = await newRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(
      join(root, "shared-settings-v1.json"),
      JSON.stringify({
        schemaVersion: 0,
        revision: 4,
        updatedAt: "2026-07-31T03:00:00.000Z",
        contextMaxMessages: 64,
        contextMaxBytes: 131072,
        checkpointOnTerminal: false,
      }),
      { mode: 0o600 },
    );
    await chmod(join(root, "shared-settings-v1.json"), 0o600);

    const store = await FileSharedSettingsStore.open(root);
    expect(store.read()).toEqual({
      settings: {
        schemaVersion: SHARED_SETTINGS_SCHEMA_VERSION,
        revision: 5,
        updatedAt: "2026-07-31T03:00:00.000Z",
        values: {
          contextMaxMessages: 64,
          contextMaxBytes: 131072,
          checkpointOnTerminal: false,
        },
      },
      issue: "migrated_v0",
      writable: true,
    });
    expect(
      JSON.parse(
        await readFile(
          join(root, "shared-settings-v1.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({
      schemaVersion: SHARED_SETTINGS_SCHEMA_VERSION,
      revision: 5,
    });
    await store.close();
  });

  it("falls back safely and blocks writes for an unknown future version", async () => {
    const root = await newRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(
      join(root, "shared-settings-v1.json"),
      JSON.stringify({
        schemaVersion: 2,
        revision: 99,
        values: { toolPolicy: "allow_everything" },
      }),
      { mode: 0o600 },
    );
    const store = await FileSharedSettingsStore.open(root, {
      nowFactory: () => new Date("2026-07-31T04:00:00.000Z"),
    });

    expect(store.read()).toMatchObject({
      issue: "migration_required",
      writable: false,
      settings: {
        revision: 0,
        values: {
          contextMaxMessages: 128,
          contextMaxBytes: 262144,
          checkpointOnTerminal: true,
        },
      },
    });
    await expect(
      store.update(0, { checkpointOnTerminal: false }),
    ).rejects.toMatchObject({ code: "MIGRATION_REQUIRED" });
    await store.close();
  });

  it("defaults corrupt current data without enabling any authority field", async () => {
    const root = await newRoot();
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(
      join(root, "shared-settings-v1.json"),
      "{not-json",
      { mode: 0o600 },
    );
    const store = await FileSharedSettingsStore.open(root, {
      nowFactory: () => new Date("2026-07-31T05:00:00.000Z"),
    });

    expect(store.read()).toMatchObject({
      issue: "corrupt_defaulted",
      writable: true,
    });
    await store.update(0, { contextMaxMessages: 32 });
    const persisted = JSON.parse(
      await readFile(join(root, "shared-settings-v1.json"), "utf8"),
    );
    expect(Object.keys(persisted.values).sort()).toEqual([
      "checkpointOnTerminal",
      "contextMaxBytes",
      "contextMaxMessages",
    ]);
    await store.close();
  });

  it("reports a post-commit fault without rolling back the committed revision", async () => {
    const root = await newRoot();
    let injected = false;
    const store = await FileSharedSettingsStore.open(root, {
      nowFactory: () => new Date("2026-07-31T06:00:00.000Z"),
      faultInjector: {
        inject(point) {
          if (point === "after_commit" && !injected) {
            injected = true;
            throw new Error("deterministic post-commit fault");
          }
        },
      },
    });

    await expect(
      store.update(0, { contextMaxBytes: 131072 }),
    ).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: true,
    });
    expect(store.read().settings).toMatchObject({
      revision: 1,
      values: { contextMaxBytes: 131072 },
    });
    await store.close();
  });

  it("rejects a lexical root symlink without chmodding its target", async () => {
    const parent = await newRoot();
    const target = join(parent, "target");
    const link = join(parent, "settings-link");
    await mkdir(target, { mode: 0o755 });
    await chmod(target, 0o755);
    await symlink(target, link);

    await expect(FileSharedSettingsStore.open(link)).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: false,
    });
    expect((await lstat(target)).mode & 0o7777).toBe(0o755);
  });

  it("recovers only bounded safe abandoned settings temp files", async () => {
    const root = await newRoot();
    await chmod(root, 0o700);
    const temp = join(
      root,
      ".settings-00000000-0000-4000-8000-000000000000.tmp",
    );
    await writeFile(temp, '{"partial":true}', { mode: 0o600 });
    await chmod(temp, 0o600);

    const store = await FileSharedSettingsStore.open(root);
    await expect(lstat(temp)).rejects.toMatchObject({ code: "ENOENT" });
    await store.close();
  });

  it("fails closed on an unsafe abandoned settings temp symlink", async () => {
    const root = await newRoot();
    await chmod(root, 0o700);
    const target = join(root, "target.json");
    const temp = join(
      root,
      ".settings-00000000-0000-4000-8000-000000000001.tmp",
    );
    await writeFile(target, "do-not-touch", { mode: 0o600 });
    await symlink(target, temp);

    await expect(FileSharedSettingsStore.open(root)).rejects.toMatchObject({
      code: "IO_FAILURE",
      committed: false,
    });
    expect(await readFile(target, "utf8")).toBe("do-not-touch");
  });
});

describe("shared settings schema", () => {
  it("rejects unknown fields and permission-like configuration", () => {
    expect(() =>
      decodeSharedAgentSettings({
        schemaVersion: SHARED_SETTINGS_SCHEMA_VERSION,
        revision: 0,
        updatedAt: "2026-07-31T00:00:00.000Z",
        values: {
          contextMaxMessages: 128,
          contextMaxBytes: 262144,
          checkpointOnTerminal: true,
          approvalMode: "always_allow",
        },
      }),
    ).toThrow(SharedSettingsStoreError);
  });
});

async function openStore(): Promise<{
  root: string;
  store: FileSharedSettingsStore;
}> {
  const root = await newRoot();
  return {
    root,
    store: await FileSharedSettingsStore.open(root, {
      nowFactory: () => new Date("2026-07-31T00:00:00.000Z"),
    }),
  };
}

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shared-settings-"));
  roots.push(root);
  return root;
}
