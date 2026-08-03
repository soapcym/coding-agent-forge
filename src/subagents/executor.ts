import type {
  SubagentExecutionControl,
  SubagentExecutor,
} from "./orchestrator.js";
import type { SubagentDelegatedContextV1 } from "./context.js";
import type { SubagentTaskContractV1 } from "./contracts.js";
import { FakeModel } from "../models/fake-model.js";

export type FixtureSubagentHandler = (input: {
  contract: SubagentTaskContractV1;
  context: SubagentDelegatedContextV1;
}, control: SubagentExecutionControl) => unknown | Promise<unknown>;

/** Deterministic in-process test surface. It owns no model, ToolRegistry, process, or network capability. */
export class FixtureSubagentExecutor implements SubagentExecutor {
  readonly kind = "fixture" as const;
  constructor(private readonly handler: FixtureSubagentHandler) {}
  async execute(input: { contract: SubagentTaskContractV1; context: SubagentDelegatedContextV1 }, control: SubagentExecutionControl): Promise<unknown> {
    if (control.signal.aborted) throw new Error("SUBAGENT_CANCELLED");
    return this.handler(structuredClone(input), control);
  }
}

/** One deterministic no-tool FakeModel turn; JSON output is still decoded and adjudicated by Core. */
export class FakeModelSubagentExecutor implements SubagentExecutor {
  readonly kind = "fixture" as const;
  constructor(private readonly model: FakeModel) {}
  async execute(input: { contract: SubagentTaskContractV1; context: SubagentDelegatedContextV1 }, control: SubagentExecutionControl): Promise<unknown> {
    const response = await this.model.complete({
      messages: [
        { role: "system", content: "Return only the closed structured_summary_v1 JSON result. You have no tool, provider, child-spawn, main-workspace, merge, or authority capability." },
        { role: "user", content: JSON.stringify({ contract: input.contract, context: input.context }) },
      ],
      tools: [],
    }, { signal: control.signal });
    if (response.toolCalls.length !== 0) throw new Error("SUBAGENT_FAKE_MODEL_TOOL_DENIED");
    return JSON.parse(response.content) as unknown;
  }
}

/** Explicit fail-closed placeholder: provider, remote delegation, and background Agents are not implemented. */
export class DisabledProviderSubagentExecutor implements SubagentExecutor {
  readonly kind = "controlled_host" as const;
  async execute(): Promise<never> {
    throw new Error("SUBAGENT_PROVIDER_DISABLED");
  }
}
