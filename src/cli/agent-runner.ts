import { AgentLoop } from "../agent/agent-loop.js";
import { FakeModel } from "../models/fake-model.js";
import { AgentSession } from "../session/agent-session.js";
import { createInteractiveCodingToolRegistry } from "../tools/coding-toolchain.js";
import { InMemoryTrajectorySink } from "../trajectory/trajectory.js";
import { VerificationCoordinator } from "../verification/coordinator.js";
import { ProjectContextManager } from "../context/project-context.js";
import type { CliAgentRunner } from "./types.js";
import { createPlanCoordinator } from "../planning/coordinator.js";

type RunnableAgent = Pick<AgentLoop, "run">;
type RunnableSession = Pick<
  AgentSession,
  | "run"
  | "resume"
  | "recoveryCandidate"
  | "reset"
  | "newSession"
  | "subscribe"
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
    recoveryCandidate() {
      return session.recoveryCandidate();
    },
    resume(task, options) {
      return session.resume(task, {
        signal: options.signal,
        approvalCallback: options.approvalCallback,
        sourceRunId: options.sourceRunId,
        confirmed: options.confirmed,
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
  const cwd = process.cwd();
  const projectContext = new ProjectContextManager({ cwd });
  const verificationCoordinator = new VerificationCoordinator({ cwd });
  const tools = createInteractiveCodingToolRegistry({
    verificationCoordinator,
    projectContext,
  });
  const planCoordinator = createPlanCoordinator(tools, verificationCoordinator);
  const agent = new AgentLoop(
    model,
    tools,
    new InMemoryTrajectorySink(),
    {
      cwd,
      verificationCoordinator,
      projectContext,
      planCoordinator,
    },
  );
  const runner = createAgentSessionRunner(new AgentSession(agent));
  return {
    ...runner,
    describeTools: () => tools.descriptions(),
  };
}
