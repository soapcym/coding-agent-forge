/**
 * G1A renderer-only fixture contract.
 *
 * This is deliberately not an Agent Core contract. It contains only bounded,
 * display-safe view data and must be adapted or replaced after Action 10
 * finalizes Session/Event and Action 12 finalizes ApprovalProvider.
 */
export const GUI_FIXTURE_CONTRACT_VERSION = 1 as const;

export type GuiRunState =
  | "idle"
  | "running"
  | "waiting-approval"
  | "completed"
  | "failed";

export interface GuiProjectView {
  id: string;
  displayName: string;
  authorizationLabel: "Fixture only";
}

interface GuiEventBase {
  schemaVersion: typeof GUI_FIXTURE_CONTRACT_VERSION;
  id: string;
  sequence: number;
}

export interface GuiUserEvent extends GuiEventBase {
  type: "user";
  text: string;
}

export interface GuiAssistantEvent extends GuiEventBase {
  type: "assistant";
  text: string;
}

export interface GuiToolEvent extends GuiEventBase {
  type: "tool";
  toolLabel: string;
  status: "started" | "completed" | "failed";
  summary: string;
}

export interface GuiStatusEvent extends GuiEventBase {
  type: "status";
  state: GuiRunState;
  label: string;
}

export interface GuiErrorEvent extends GuiEventBase {
  type: "error";
  title: string;
  message: string;
  evidenceLabel: string;
}

export interface GuiApprovalEvent extends GuiEventBase {
  type: "approval";
  title: string;
  summary: string;
  hostRequirement: "需要 Core host";
}

export type GuiFixtureEvent =
  | GuiUserEvent
  | GuiAssistantEvent
  | GuiToolEvent
  | GuiStatusEvent
  | GuiErrorEvent
  | GuiApprovalEvent;

export interface GuiProjectFixture {
  project: GuiProjectView;
  sessionLabel: string;
  runState: GuiRunState;
  events: readonly unknown[];
}

export interface GuiFixtureSnapshot {
  contractVersion: typeof GUI_FIXTURE_CONTRACT_VERSION;
  projects: readonly GuiProjectFixture[];
  selectedProjectId: string;
}

/**
 * The only transport available in G1A. It returns local fixtures and exposes
 * no mutation, path, model, filesystem, approval, or cancellation operation.
 */
export interface FixtureGuiTransport {
  load(): Promise<unknown>;
}
