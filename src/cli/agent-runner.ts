import { AgentLoop } from "../agent/agent-loop.js";
import { FakeModel } from "../models/fake-model.js";
import { AgentSession } from "../session/agent-session.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import { DeclaredReadOnlyWorkspaceDiffTracker } from "../trajectory/workspace-diff.js";
import type { CliAgentRunner } from "./types.js";

type RunnableAgent = Pick<AgentLoop, "run">;
type RunnableSession = Pick<
  AgentSession,
  "run" | "reset" | "newSession" | "subscribe"
>;

export function createAgentLoopRunner(agent: RunnableAgent): CliAgentRunner {
  return {
    run(task, options) {
      return agent.run(task, {
        signal: options.signal,
        stopOnAbort: true,
        approvalCallback: options.approvalCallback,
      });
    },
  };
}

export function createAgentSessionRunner(
  session: RunnableSession,
): CliAgentRunner {
  return {
    run(task, options) {
      return session.run(task, {
        signal: options.signal,
        approvalCallback: options.approvalCallback,
      });
    },
    reset() {
      session.reset();
    },
    newSession() {
      session.newSession();
    },
    subscribe(listener) {
      return session.subscribe(listener);
    },
  };
}

/**
 * Safe default for the standalone Action 10 entrypoint.
 *
 * This factory does not inspect process.env, load .env, import live provider
 * configuration, or make network calls. A live host must replace this runner
 * explicitly in a future integration.
 */
export function createOfflineAgentRunner(): CliAgentRunner {
  const model = new FakeModel(
    [
      {
        content:
          "Offline runner completed. Inject an explicitly configured runner to enable live model access.",
        toolCalls: [],
      },
    ],
    { repeatLastResponse: true },
  );
  const agent = new AgentLoop(
    model,
    new ToolRegistry(),
    new InMemoryTrajectorySink(),
    {
      workspaceDiffTracker: new DeclaredReadOnlyWorkspaceDiffTracker(),
    },
  );
  return createAgentSessionRunner(new AgentSession(agent));
}
