import { describe, expect, it } from "vitest";

import { AgentLoop } from "../src/agent/agent-loop.js";
import { ExtensionRegistry } from "../src/extensions/registry.js";
import { FakeModel } from "../src/models/fake-model.js";
import { formatAgentEvent } from "../src/cli/event-renderer.js";
import { decodeGuiEvent } from "../src/gui-prototype/core-contract.js";
import { aggregateObservationMetrics } from "../src/observability/metrics.js";
import type { ObservationEvent } from "../src/observability/contracts.js";
import {
  decodeSkillDocument,
  SkillManifestDecodeError,
} from "../src/skills/contracts.js";
import { SkillObservationAdapter } from "../src/skills/observability.js";
import {
  formatTuiSkillProjection,
  projectGuiSkillProjection,
  SkillCatalog,
  SkillRuntime,
} from "../src/skills/runtime.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../src/trajectory/trajectory.js";

describe("Action 27 Skill Runtime", () => {
  it("decodes the closed SKILL.md subset with bounded declarative resources", () => {
    const decoded = decodeSkillDocument(skillDocument());
    expect(decoded).toMatchObject({
      id: "typescript.review",
      version: "1.0.0",
      source: "builtin",
      trust: "builtin",
      triggers: ["review typescript"],
      references: ["references/checklist.md"],
      templates: ["templates/report.md"],
      scripts: ["scripts/check.sh"],
      contextBudgetBytes: 2048,
    });
    expect(decoded.hash).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("fails closed on unknown fields, path escape, malformed arrays, source/trust mismatch, and secret-like instructions", () => {
    const attacks = [
      skillDocument({ extra: "dynamicImport: module.js" }),
      skillDocument({ references: '["references/../secret"]' }),
      skillDocument({ triggers: "review typescript" }),
      skillDocument({ source: "user_approved", trust: "builtin", sourceRef: "host-ref" }),
      skillDocument({}, "API_KEY=do-not-load"),
    ];
    for (const attack of attacks) {
      expect(() => decodeSkillDocument(attack)).toThrow(SkillManifestDecodeError);
    }
  });

  it("uses only explicit source batches and applies project > user > builtin precedence for compatible versions", async () => {
    const registry = createRegistry();
    const catalog = new SkillCatalog(registry);
    const selected = await catalog.discover({
      builtin: [skillDocument()],
      userApproved: [skillDocument({ version: "1.1.0", source: "user_approved", trust: "explicit_user", sourceRef: "approved-ref" })],
      projectScoped: [skillDocument({ version: "1.2.0", source: "project_scoped", trust: "project", sourceRef: "project-ref" })],
    });
    expect(selected).toHaveLength(1);
    expect(selected[0]).toMatchObject({ version: "1.2.0", source: "project_scoped" });
    expect(registry.list()).toHaveLength(3);
    expect(registry.list().every((entry) => entry.manifest.kind === "skill" && entry.manifest.capabilityRequests.length === 0)).toBe(true);
  });

  it("rejects duplicate declarations and cross-source major-version conflicts before registration", async () => {
    await expect(new SkillCatalog(createRegistry()).discover({
      builtin: [skillDocument(), skillDocument()], userApproved: [], projectScoped: [],
    })).rejects.toThrow("Duplicate Skill declaration");
    await expect(new SkillCatalog(createRegistry()).discover({
      builtin: [skillDocument()],
      userApproved: [skillDocument({ version: "2.0.0", source: "user_approved", trust: "explicit_user", sourceRef: "approved-ref" })],
      projectScoped: [],
    })).rejects.toThrow("major-version conflict");
  });

  it("routes explainably from goal/project context and does not load irrelevant skills", async () => {
    const catalog = new SkillCatalog(createRegistry());
    await catalog.discover({
      builtin: [
        skillDocument(),
        skillDocument({ id: "python.review", triggers: '["review python"]', projectKinds: '["python"]', references: "[]", templates: "[]", scripts: "[]" }, "Review Python only."),
      ],
      userApproved: [], projectScoped: [],
    });
    const prepared = new SkillRuntime(catalog).prepare({
      task: "Please review TypeScript safety",
      runRef: "run-1",
      recovery: false,
      projectContext: { projectKinds: ["typescript"] },
    });
    expect(prepared.selections).toHaveLength(1);
    expect(prepared.projection.selections[0]).toMatchObject({ trigger: "goal_and_project" });
    expect(JSON.stringify(prepared.messages)).not.toContain("Review Python only");
  });

  it("trims whole instructions at hard budgets instead of partially loading them", async () => {
    const catalog = new SkillCatalog(createRegistry());
    await catalog.discover({ builtin: [skillDocument()], userApproved: [], projectScoped: [] });
    const prepared = new SkillRuntime(catalog, { maxContextBytes: 8 }).prepare({
      task: "review typescript",
      runRef: "run-budget",
      recovery: false,
    });
    expect(prepared.selections).toEqual([]);
    expect(prepared.projection).toMatchObject({ selectedCount: 0, trimmedCount: 1, instructionBytes: 0 });
  });

  it("injects only fresh short instructions into AgentLoop and reroutes on recovery", async () => {
    const catalog = new SkillCatalog(createRegistry());
    await catalog.discover({ builtin: [skillDocument()], userApproved: [], projectScoped: [] });
    const runtime = new SkillRuntime(catalog);
    const model = new FakeModel([{ content: "done", toolCalls: [] }], { repeatLastResponse: true });
    const agent = new AgentLoop(model, new ToolRegistry(), new InMemoryTrajectorySink(), {
      skillRuntime: runtime,
      skillProjectContext: { projectKinds: ["typescript"] },
    });
    const observations: Array<{ type: string; skills?: unknown }> = [];
    await agent.run("review typescript", {
      runId: "normal-run",
      observer: { observe: (observation) => observations.push(observation) },
    });
    await agent.run("review typescript again", { runId: "recovery-run", verificationMode: "fresh_only_recovery" });
    const first = JSON.parse(model.requests[0]!.messages[1]!.content);
    const second = JSON.parse(model.requests[1]!.messages[1]!.content);
    expect(first).toMatchObject({ kind: "selected_skills", freshOnly: false, authority: "instructions_only_no_tool_or_script_grant" });
    expect(second).toMatchObject({ kind: "selected_skills", freshOnly: true });
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(observations).toContainEqual({
      type: "skill_context_ready",
      skills: expect.objectContaining({ selectedCount: 1, freshness: "fresh" }),
    });
  });

  it("keeps script references declarative and cannot widen ToolRegistry or A26 capabilities", async () => {
    const tools = new ToolRegistry();
    const registry = createRegistry();
    const catalog = new SkillCatalog(registry);
    await catalog.discover({ builtin: [skillDocument()], userApproved: [], projectScoped: [] });
    const prepared = new SkillRuntime(catalog).prepare({ task: "review typescript", runRef: "run-safe", recovery: false });
    expect(prepared.selections[0]?.scriptDeclarations).toEqual(["scripts/check.sh"]);
    expect(tools.definitions()).toEqual([]);
    expect(registry.list()[0]?.manifest).toMatchObject({ capabilityRequests: [], configSchema: { kind: "none" } });
  });

  it("projects the same path/content-free summary to TUI and GUI", async () => {
    const catalog = new SkillCatalog(createRegistry());
    await catalog.discover({ builtin: [skillDocument()], userApproved: [], projectScoped: [] });
    const prepared = new SkillRuntime(catalog).prepare({ task: "review typescript", runRef: "run-ui", recovery: false });
    const gui = projectGuiSkillProjection(prepared.projection);
    expect(JSON.parse(formatTuiSkillProjection(prepared.projection))).toEqual(gui);
    const serialized = JSON.stringify(gui);
    expect(serialized).not.toMatch(/checklist\.md|report\.md|check\.sh|Follow the bounded|instructions|path|content|grant|secret/iu);
    const event = decodeGuiEvent({
      schemaVersion: 1, type: "skill_context_ready", sessionId: "session",
      runId: "run-ui", sequence: 1, timestamp: "2026-08-03T00:00:00.000Z", skills: gui,
    });
    expect(event.type).toBe("skill_context_ready");
    expect(() => decodeGuiEvent({ ...event, skills: { ...gui, path: "/private" } })).toThrow();
    expect(formatAgentEvent({
      type: "skill_context_ready", sessionId: "session", runId: "run-ui",
      sequence: 1, timestamp: "2026-08-03T00:00:00.000Z", skills: gui,
    })).toContain("skill context routed; selected=1");
  });

  it("emits de-identified declaration/routing/trim/rejection/invalidation metrics", async () => {
    const events: ObservationEvent[] = [];
    const adapter = new SkillObservationAdapter({
      sessionId: "private-session", runId: "private-run",
      listener: (event) => events.push(event),
      now: () => new Date("2026-08-03T00:00:00.000Z"),
    });
    const catalog = new SkillCatalog(createRegistry(), adapter.listener());
    await catalog.discover({ builtin: [skillDocument()], userApproved: [], projectScoped: [] });
    const runtime = new SkillRuntime(catalog, { audit: adapter.listener() });
    runtime.prepare({ task: "unrelated goal", runRef: "run-observe-1", recovery: false });
    runtime.prepare({ task: "review typescript", runRef: "run-observe-2", recovery: false });
    runtime.prepare({ task: "review typescript", runRef: "run-observe-3", recovery: true });
    expect(aggregateObservationMetrics(events)).toMatchObject({
      skillsDeclared: 1, skillsDiscovered: 1, skillsRouted: 2,
      skillRejections: 1, skillInvalidations: 1,
    });
    expect(JSON.stringify(events)).not.toMatch(/typescript\.review|checklist|instructions|private-session|private-run|path|content|secret/iu);
  });
});

function createRegistry(): ExtensionRegistry {
  return new ExtensionRegistry({ coreApiVersion: "1.0.0", platform: "darwin", architecture: "arm64" });
}

function skillDocument(
  overrides: Record<string, string> = {},
  instructions = "Follow the bounded TypeScript review checklist.",
): string {
  const fields: Record<string, string> = {
    schemaVersion: "1",
    id: "typescript.review",
    version: "1.0.0",
    source: "builtin",
    trust: "builtin",
    triggers: '["review typescript"]',
    projectKinds: '["typescript"]',
    excludedTerms: '["do not review"]',
    references: '["references/checklist.md"]',
    templates: '["templates/report.md"]',
    scripts: '["scripts/check.sh"]',
    contextBudgetBytes: "2048",
    coreApiMin: "1.0.0",
    coreApiMax: "1.9.9",
    ...overrides,
  };
  return `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${value}`).join("\n")}\n---\n${instructions}\n`;
}
