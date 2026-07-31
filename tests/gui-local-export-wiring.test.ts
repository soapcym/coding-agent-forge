import { describe, expect, it, vi } from "vitest";

import {
  applyGuiLocalExportProjection,
  beginGuiLocalExportOperation,
  bindGuiLocalExportBrowserState,
  setGuiLocalExportSensitiveConfirmation,
} from "../src/gui-export/local-export-browser-state.js";
import { renderGuiLocalExportPanel } from "../src/gui-export/local-export-browser-view.js";
import {
  decodeGuiLocalExportCommand,
  decodeGuiLocalExportResponseJson,
  type GuiLocalExportProjection,
} from "../src/gui-export/local-export-contract.js";
import {
  HttpGuiLocalExportTransport,
} from "../src/gui-export/local-export-transport.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

const binding = {
  projectId: "project-opaque",
  grantId: "grant-opaque",
  sessionId: "session-opaque",
  runId: "run-opaque",
};

describe("GUI secure local export wiring", () => {
  it("strictly decodes only format/binding and explicit sensitive confirmation", () => {
    expect(
      decodeGuiLocalExportCommand({
        schemaVersion: 1,
        requestId: "prepare",
        command: "prepare_session_export",
        ...binding,
        format: "markdown",
      }),
    ).toMatchObject({
      command: "prepare_session_export",
      format: "markdown",
    });
    expect(() =>
      decodeGuiLocalExportCommand({
        schemaVersion: 1,
        requestId: "forged",
        command: "prepare_session_export",
        ...binding,
        format: "markdown",
        path: "/renderer/forged.md",
      }),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(() =>
      decodeGuiLocalExportCommand({
        schemaVersion: 1,
        requestId: "unconfirmed",
        command: "confirm_session_export",
        ...binding,
        intentId: "intent-1",
        exportDigest: "a".repeat(64),
        decision: "approve",
        overwrite: false,
        sensitiveContentConfirmed: false,
      }),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("uses a fixed command transport and rejects response binding substitution", async () => {
    const calls: unknown[] = [];
    const executor = vi.fn(async (raw: unknown) => {
      calls.push(raw);
      const command = raw as {
        requestId: string;
        command: string;
      };
      return {
        schemaVersion: 1,
        requestId: command.requestId,
        ok: true,
        data: {
          kind: "local_export",
          projection: {
            ...projection(),
            status:
              command.command === "prepare_session_export"
                ? "approval_required"
                : "written",
          },
        },
      };
    });
    const transport = new HttpGuiLocalExportTransport(executor);
    const prepared = await transport.prepare(binding, "json");
    const written = await transport.confirm(
      binding,
      prepared,
      "approve",
      {
        overwrite: false,
        sensitiveContentConfirmed: true,
      },
    );
    expect(written.status).toBe("written");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(
      expect.objectContaining({
        command: "prepare_session_export",
        ...binding,
        format: "json",
      }),
    );
    expect(JSON.stringify(calls)).not.toContain("path");
    expect(JSON.stringify(calls)).not.toContain("content");
    expect(JSON.stringify(calls)).not.toContain("document");

    const hostile = new HttpGuiLocalExportTransport(
      async (raw: unknown) => {
        const command = raw as { requestId: string };
        return {
          schemaVersion: 1,
          requestId: command.requestId,
          ok: true,
          data: {
            kind: "local_export",
            projection: {
              ...projection(),
              runId: "run-substituted",
            },
          },
        };
      },
    );
    await expect(
      hostile.prepare(binding, "markdown"),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("keeps stale async results out and renders no path, content, or grant", () => {
    const initial = bindGuiLocalExportBrowserState(undefined, binding);
    if (!initial) throw new Error("Expected bound export state.");
    const first = beginGuiLocalExportOperation(
      initial,
      "preparing",
    );
    const rebound = bindGuiLocalExportBrowserState(first.state, {
      ...binding,
      runId: "run-new",
    });
    if (!rebound) throw new Error("Expected rebound export state.");
    expect(
      applyGuiLocalExportProjection(
        rebound,
        first.token,
        projection(),
      ),
    ).toEqual(rebound);

    const active = applyGuiLocalExportProjection(
      first.state,
      first.token,
      projection(),
    );
    expect(active.status).toBe("awaiting_confirmation");
    const confirmed = setGuiLocalExportSensitiveConfirmation(
      active,
      true,
    );
    const html = serializeGuiViewForTest(
      renderGuiLocalExportPanel(confirmed),
    );
    expect(html).toContain("Secure Session Export");
    expect(html).toContain("自然语言敏感信息");
    expect(html).toContain("data-path-visible=\"false\"");
    expect(html).toContain("data-content-visible=\"false\"");
    expect(html).not.toContain(binding.grantId);
    expect(html).not.toContain("/Users/");
    expect(html).not.toContain("raw export body");
  });

  it("rejects extra response authority such as a destination path", () => {
    const response = {
      schemaVersion: 1,
      requestId: "response",
      ok: true,
      data: {
        kind: "local_export",
        projection: {
          ...projection(),
          path: "/private/export.json",
        },
      },
    };
    expect(() =>
      decodeGuiLocalExportResponseJson(
        JSON.stringify(response),
        "response",
      ),
    ).toThrowError(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });
});

function projection(): GuiLocalExportProjection {
  return {
    schemaVersion: 1,
    intentId: "intent-1",
    projectId: binding.projectId,
    sessionId: binding.sessionId,
    runId: binding.runId,
    exportDigest: "a".repeat(64),
    format: "json",
    byteLength: 512,
    messageCount: 2,
    redactionCounts: {
      secret: 1,
      path: 0,
      url: 0,
      email: 0,
      control: 0,
    },
    totalRedactions: 1,
    destinationState: "new_file",
    overwriteRequired: false,
    expiresAt: "2026-07-31T12:00:00.000Z",
    status: "approval_required",
  };
}
