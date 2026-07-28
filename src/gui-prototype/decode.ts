import {
  GUI_FIXTURE_CONTRACT_VERSION,
  type GuiFixtureEvent,
  type GuiFixtureSnapshot,
  type GuiRunState,
} from "./contract.js";

const runStates: readonly GuiRunState[] = [
  "idle",
  "running",
  "waiting-approval",
  "completed",
  "failed",
];

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(
  value: RecordValue,
  requiredKeys: readonly string[],
): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...requiredKeys].sort();
  return (
    actual.length === expected.length &&
    actual.every((key, index) => key === expected[index])
  );
}

function isString(value: unknown, maxLength = 2_000): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

function hasValidBase(value: RecordValue): boolean {
  return (
    value.schemaVersion === GUI_FIXTURE_CONTRACT_VERSION &&
    isString(value.id, 100) &&
    Number.isSafeInteger(value.sequence) &&
    (value.sequence as number) >= 0
  );
}

export type DecodedFixtureEvent =
  | { ok: true; event: GuiFixtureEvent }
  | { ok: false; reason: string };

/**
 * Strictly allowlists renderer fields. Extra keys fail closed so raw tool
 * arguments/output, paths, provider state, or secrets cannot accidentally
 * cross this prototype boundary.
 */
export function decodeFixtureEvent(raw: unknown): DecodedFixtureEvent {
  if (!isRecord(raw) || !hasValidBase(raw) || !isString(raw.type, 40)) {
    return { ok: false, reason: "事件格式无效或版本不受支持。" };
  }

  const base = ["schemaVersion", "id", "sequence", "type"];
  switch (raw.type) {
    case "user":
    case "assistant":
      if (
        hasExactKeys(raw, [...base, "text"]) &&
        isString(raw.text)
      ) {
        return { ok: true, event: raw as unknown as GuiFixtureEvent };
      }
      break;
    case "tool":
      if (
        hasExactKeys(raw, [...base, "toolLabel", "status", "summary"]) &&
        isString(raw.toolLabel, 80) &&
        (raw.status === "started" ||
          raw.status === "completed" ||
          raw.status === "failed") &&
        isString(raw.summary, 500)
      ) {
        return { ok: true, event: raw as unknown as GuiFixtureEvent };
      }
      break;
    case "status":
      if (
        hasExactKeys(raw, [...base, "state", "label"]) &&
        runStates.includes(raw.state as GuiRunState) &&
        isString(raw.label, 200)
      ) {
        return { ok: true, event: raw as unknown as GuiFixtureEvent };
      }
      break;
    case "error":
      if (
        hasExactKeys(raw, [...base, "title", "message", "evidenceLabel"]) &&
        isString(raw.title, 200) &&
        isString(raw.message, 1_000) &&
        isString(raw.evidenceLabel, 200)
      ) {
        return { ok: true, event: raw as unknown as GuiFixtureEvent };
      }
      break;
    case "approval":
      if (
        hasExactKeys(raw, [
          ...base,
          "title",
          "summary",
          "hostRequirement",
        ]) &&
        isString(raw.title, 200) &&
        isString(raw.summary, 500) &&
        raw.hostRequirement === "需要 Core host"
      ) {
        return { ok: true, event: raw as unknown as GuiFixtureEvent };
      }
      break;
    default:
      return { ok: false, reason: `未知事件类型：${raw.type}` };
  }

  return { ok: false, reason: "事件包含缺失、越界或未授权字段。" };
}

export function decodeFixtureSnapshot(raw: unknown): GuiFixtureSnapshot {
  if (
    !isRecord(raw) ||
    !hasExactKeys(raw, [
      "contractVersion",
      "projects",
      "selectedProjectId",
    ]) ||
    raw.contractVersion !== GUI_FIXTURE_CONTRACT_VERSION ||
    !Array.isArray(raw.projects) ||
    raw.projects.length === 0 ||
    raw.projects.length > 50 ||
    !isString(raw.selectedProjectId, 64)
  ) {
    throw new Error("Invalid GUI fixture snapshot.");
  }

  const ids = new Set<string>();
  for (const fixture of raw.projects) {
    if (
      !isRecord(fixture) ||
      !hasExactKeys(fixture, [
        "project",
        "sessionLabel",
        "runState",
        "events",
      ]) ||
      !isRecord(fixture.project) ||
      !hasExactKeys(fixture.project, [
        "id",
        "displayName",
        "authorizationLabel",
      ]) ||
      !isString(fixture.project.id, 64) ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(fixture.project.id) ||
      !isString(fixture.project.displayName, 100) ||
      fixture.project.displayName.length === 0 ||
      fixture.project.authorizationLabel !== "Fixture only" ||
      !isString(fixture.sessionLabel, 100) ||
      !runStates.includes(fixture.runState as GuiRunState) ||
      !Array.isArray(fixture.events) ||
      fixture.events.length > 500 ||
      ids.has(fixture.project.id)
    ) {
      throw new Error("Invalid GUI fixture project view.");
    }
    ids.add(fixture.project.id);
  }

  if (!ids.has(raw.selectedProjectId)) {
    throw new Error("Invalid selected GUI fixture project.");
  }

  return raw as unknown as GuiFixtureSnapshot;
}
