import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  CORE_EXPORT_LIMITS,
  CoreExportError,
  parseCoreSessionExport,
  prepareCoreSessionExport,
  type CoreSessionExportV1,
} from "../src/export/export-contract.js";

function validDocument(): CoreSessionExportV1 {
  return {
    schemaVersion: 1,
    kind: "session_summary",
    createdAt: "2026-07-31T10:00:00.000Z",
    references: {
      project: "project-opaque",
      session: "session-opaque",
      run: "run-opaque",
    },
    status: "completed",
    title: "Local export",
    summary:
      "Bearer abcdefghijklmnop /Users/alice/private src/private.ts ~/.ssh/id_rsa https://example.test //cdn.example.test/a a@example.test",
    messages: [
      {
        kind: "request",
        content:
          "api_key=super-secret-value\u202e ![remote](https://bad.test/x) javascript:alert(1)",
      },
      {
        kind: "response",
        content: "Finished <script>alert(1)</script>.",
      },
    ],
  };
}

describe("Core-owned secure export contract", () => {
  it("produces deterministic canonical JSON with fixed sanitization", () => {
    const first = prepareCoreSessionExport(validDocument(), "json");
    const second = prepareCoreSessionExport(
      structuredClone(validDocument()),
      "json",
    );

    expect(second).toEqual(first);
    expect(first.content.endsWith("\n")).toBe(true);
    expect(first.exportDigest).toBe(
      createHash("sha256")
        .update("studyai-core-export-v1\0json\0", "utf8")
        .update(first.content, "utf8")
        .digest("hex"),
    );
    expect(first.mediaType).toBe("application/json");
    expect(first.fileExtension).toBe(".json");
    expect(first.messageCount).toBe(2);
    expect(first.totalRedactions).toBeGreaterThanOrEqual(6);
    expect(first.redactionCounts).toMatchObject({
      secret: 2,
      path: 3,
      url: 4,
      email: 1,
      control: 0,
    });

    const decoded = JSON.parse(first.content) as Record<string, unknown>;
    expect(Object.keys(decoded)).toEqual([
      "schemaVersion",
      "kind",
      "createdAt",
      "references",
      "status",
      "title",
      "summary",
      "messages",
      "sanitization",
    ]);
    expect(first.content).not.toContain("super-secret-value");
    expect(first.content).not.toContain("/Users/alice");
    expect(first.content).not.toContain("src/private.ts");
    expect(first.content).not.toContain("~/.ssh");
    expect(first.content).not.toContain("example.test");
    expect(first.content).not.toContain("a@example.test");
    expect(first.content).not.toContain("\u202e");
  });

  it("renders fixed Markdown with inert free-form text and no live URL", () => {
    const prepared = prepareCoreSessionExport(validDocument(), "markdown");

    expect(prepared.content).toContain("# studyAI Session Export");
    expect(prepared.content).toContain("\\!\\[remote\\]");
    expect(prepared.content).toContain("&lt;script&gt;");
    expect(prepared.content).not.toContain("https://");
    expect(prepared.content).not.toContain("javascript:");
    expect(prepared.content).not.toContain("//cdn.");
    expect(prepared.content).not.toContain("<script>");
    expect(prepared.content).not.toContain("](");
    expect(prepared.suggestedFileName).toBe("studyai-session-export.md");
  });

  it("fails closed on unknown fields, accessors, sparse arrays, and versions", () => {
    expect(() =>
      parseCoreSessionExport({
        ...validDocument(),
        arbitraryTemplate: "{{raw}}",
      }),
    ).toThrowError(expectExportCode("EXPORT_INVALID_REQUEST"));

    expect(() =>
      parseCoreSessionExport({
        ...validDocument(),
        schemaVersion: 2,
        path: "/tmp/output.json",
      }),
    ).toThrowError(expectExportCode("EXPORT_UNSUPPORTED_VERSION"));

    const accessor = validDocument() as CoreSessionExportV1 & {
      providerState?: unknown;
    };
    Object.defineProperty(accessor, "providerState", {
      enumerable: true,
      get: () => "private",
    });
    expect(() => parseCoreSessionExport(accessor)).toThrowError(
      expectExportCode("EXPORT_INVALID_REQUEST"),
    );

    const sparse = validDocument();
    sparse.messages = new Array(1);
    expect(() => parseCoreSessionExport(sparse)).toThrowError(
      expectExportCode("EXPORT_INVALID_REQUEST"),
    );
  });

  it("enforces per-field, aggregate, count, and output format limits", () => {
    expect(() =>
      parseCoreSessionExport({
        ...validDocument(),
        title: "x".repeat(CORE_EXPORT_LIMITS.maxTitleBytes + 1),
      }),
    ).toThrowError(expectExportCode("EXPORT_CONTENT_LIMIT_EXCEEDED"));

    const hugeDenseMessages = Array(100_000).fill({
      kind: "request",
      content: "",
    });
    expect(() =>
      parseCoreSessionExport({
        ...validDocument(),
        messages: hugeDenseMessages,
      }),
    ).toThrowError(expectExportCode("EXPORT_CONTENT_LIMIT_EXCEEDED"));

    expect(() =>
      parseCoreSessionExport({
        ...validDocument(),
        messages: Array.from(
          { length: CORE_EXPORT_LIMITS.maxMessages + 1 },
          () => ({ kind: "request", content: "" }),
        ),
      }),
    ).toThrowError(expectExportCode("EXPORT_CONTENT_LIMIT_EXCEEDED"));

    expect(() =>
      prepareCoreSessionExport(validDocument(), "html" as never),
    ).toThrowError(expectExportCode("EXPORT_INVALID_REQUEST"));
  });
});

function expectExportCode(code: CoreExportError["code"]): {
  asymmetricMatch(error: unknown): boolean;
} {
  return {
    asymmetricMatch(error: unknown): boolean {
      return error instanceof CoreExportError && error.code === code;
    },
  };
}
