import type {
  CrashRecoveryCandidate,
  SessionCheckpointContextBoundary,
  SessionCheckpointMessage,
  SessionCheckpointReplayIssueCode,
  SessionCheckpointReplayResult,
  SessionCheckpointRunReference,
  SessionCheckpointValidationIssue,
} from "../persistence/session-checkpoint.js";
import type { UiNode } from "../gui-prototype/view.js";

export const GUI_REPLAY_PRESENTATION_VERSION = 1 as const;

const replayIssueLabels: Record<
  SessionCheckpointReplayIssueCode,
  string
> = {
  history_truncated: "较早消息已截断",
  unclean_shutdown: "checkpoint 来自非正常关闭",
  tool_calls_omitted: "工具调用参数与结果未持久化",
  provider_state_omitted: "provider 状态未持久化",
  evidence_unavailable: "部分只读证据不可用",
};

const roleLabels: Record<SessionCheckpointMessage["role"], string> = {
  user: "You",
  assistant: "Assistant",
  tool: "Tool observation",
};

const stopReasonLabels: Record<
  SessionCheckpointRunReference["stopReason"],
  string
> = {
  completed: "completed",
  max_steps: "max steps",
  failed: "failed",
  cancelled: "cancelled",
};

/**
 * Render an already validated checkpoint replay result as inert presentation.
 *
 * This module does not load a checkpoint, resolve a trajectory, create a run,
 * answer an approval, or execute any model/tool/workspace operation.
 */
export function renderSessionCheckpointReplay(
  result: SessionCheckpointReplayResult,
): UiNode {
  if (!result.ok) {
    return renderInvalidReplay(result.issues);
  }

  const replay = result.replay;
  return node("section", {
    attrs: {
      class: `replay-panel replay-history-${replay.historyStatus}`,
      "data-replay-presentation-version": String(
        GUI_REPLAY_PRESENTATION_VERSION,
      ),
      "data-replay-mode": "read-only",
      "data-executes-model": "false",
      "data-executes-tools": "false",
      "data-mutates-workspace": "false",
      "aria-label": "Read-only recovered session evidence",
    },
    children: [
      node("header", {
        attrs: { class: "replay-header" },
        children: [
          node("div", {
            children: [
              node("p", {
                attrs: { class: "eyebrow" },
                text: "RECOVERED EVIDENCE",
              }),
              node("h2", { text: "只读 Session Replay" }),
              node("p", {
                attrs: { class: "event-meta" },
                text: `checkpoint ${replay.checkpointId} · ${replay.createdAt}`,
              }),
            ],
          }),
          node("span", {
            attrs: {
              class: `replay-state state-${replay.historyStatus}`,
              role: "status",
            },
            text:
              replay.historyStatus === "complete"
                ? "完整历史"
                : "部分历史",
          }),
        ],
      }),
      boundaryNotice(),
      renderReplayIssues(replay.issues),
      renderMessages(replay.messages),
      renderContextBoundaries(replay.contextBoundaries),
      renderRunReferences(replay.runReferences),
      renderRecoveryCandidates(replay.recoveryCandidates),
      node("section", {
        attrs: {
          class: "replay-diff-boundary",
          "aria-label": "Diff evidence boundary",
        },
        children: [
          node("h3", { text: "Diff evidence" }),
          node("p", {
            text: "checkpoint 不包含 workspace diff。当前 diff 只能由 Host 的只读 inspector 另行提供。",
          }),
        ],
      }),
    ],
  });
}

function renderInvalidReplay(
  issues: readonly SessionCheckpointValidationIssue[],
): UiNode {
  return node("section", {
    attrs: {
      class: "replay-panel replay-invalid",
      "data-replay-presentation-version": String(
        GUI_REPLAY_PRESENTATION_VERSION,
      ),
      "data-replay-mode": "unavailable",
      "data-executes-model": "false",
      "data-executes-tools": "false",
      "data-mutates-workspace": "false",
      role: "alert",
      "aria-label": "Checkpoint replay unavailable",
    },
    children: [
      node("h2", { text: "无法打开只读 Replay" }),
      node("p", {
        text: "checkpoint 损坏、超限或版本未知。内容不会进入 UI，也不会触发恢复或执行。",
      }),
      node("ul", {
        attrs: { class: "replay-validation-issues" },
        children: issues.map((issue) =>
          node("li", {
            text: `${issue.code} · ${issue.path} · ${issue.message}`,
          }),
        ),
      }),
    ],
  });
}

function boundaryNotice(): UiNode {
  return node("p", {
    attrs: {
      class: "boundary-notice replay-boundary",
      role: "note",
    },
    text: "只读证据可能包含敏感任务文本。此页面没有发送、审批、恢复、导出或执行控件。",
  });
}

function renderReplayIssues(
  issues: readonly SessionCheckpointReplayIssueCode[],
): UiNode {
  return node("section", {
    attrs: {
      class: "replay-issues",
      "aria-label": "Replay evidence issues",
    },
    children: [
      node("h3", { text: "Evidence issues" }),
      ...(issues.length === 0
        ? [
            node("p", {
              attrs: { class: "empty-state" },
              text: "没有记录到 replay issue。",
            }),
          ]
        : [
            node("ul", {
              children: issues.map((issue) =>
                node("li", {
                  attrs: { "data-replay-issue": issue },
                  text: replayIssueLabels[issue],
                }),
              ),
            }),
          ]),
    ],
  });
}

function renderMessages(
  messages: readonly SessionCheckpointMessage[],
): UiNode {
  return node("section", {
    attrs: {
      class: "replay-timeline",
      role: "log",
      "aria-label": "Recovered message timeline",
    },
    children: [
      node("h3", { text: "Recovered timeline" }),
      ...(messages.length === 0
        ? [
            node("p", {
              attrs: { class: "empty-state" },
              text: "checkpoint 没有可显示的消息。",
            }),
          ]
        : messages.map((message) => renderMessage(message))),
    ],
  });
}

function renderMessage(message: SessionCheckpointMessage): UiNode {
  return node("article", {
    attrs: {
      class: `event-card replay-message replay-role-${message.role}`,
      "data-replay-entry": "message",
    },
    children: [
      node("h3", { text: roleLabels[message.role] }),
      node("pre", {
        attrs: {
          class: "replay-message-content",
          dir: "auto",
        },
        text: message.content,
      }),
      node("p", {
        attrs: { class: "event-meta" },
        text:
          message.runId === undefined
            ? "未关联 run · sensitive possible"
            : `run ${message.runId} · sensitive possible`,
      }),
    ],
  });
}

function renderContextBoundaries(
  boundaries: readonly SessionCheckpointContextBoundary[],
): UiNode {
  return node("section", {
    attrs: {
      class: "replay-context-boundaries",
      "aria-label": "Recovered context boundaries",
    },
    children: [
      node("h3", { text: "Context boundaries" }),
      ...(boundaries.length === 0
        ? [
            node("p", {
              attrs: { class: "empty-state" },
              text: "没有 context 截断边界。",
            }),
          ]
        : [
            node("ul", {
              children: boundaries.map((boundary) =>
                node("li", {
                  children: [
                    node("p", {
                      text: `${boundary.timestamp} · ${contextReasonLabel(boundary.reason)}`,
                    }),
                    node("p", {
                      attrs: { class: "event-meta" },
                      text: `dropped ${boundary.droppedMessages} messages / ${boundary.droppedTurns} turns · retained ${boundary.retainedMessages} · estimated ${boundary.estimatedBytes} bytes`,
                    }),
                  ],
                }),
              ),
            }),
          ]),
    ],
  });
}

function renderRunReferences(
  references: readonly SessionCheckpointRunReference[],
): UiNode {
  return node("section", {
    attrs: {
      class: "replay-run-references",
      "aria-label": "Recovered run references",
    },
    children: [
      node("h3", { text: "Run evidence" }),
      ...(references.length === 0
        ? [
            node("p", {
              attrs: { class: "empty-state" },
              text: "没有可用 run reference。",
            }),
          ]
        : [
            node("ul", {
              children: references.map((reference) =>
                node("li", {
                  children: [
                    node("p", {
                      text: `run ${reference.runId} · ${stopReasonLabels[reference.stopReason]} · ${reference.terminalAt}`,
                    }),
                    node("p", {
                      attrs: { class: "event-meta" },
                      text:
                        reference.evidence === "trajectory_reference"
                          ? "只读 trajectory reference 可用；此视图不会解析或执行它。"
                          : "trajectory evidence 未暴露。",
                    }),
                  ],
                }),
              ),
            }),
          ]),
    ],
  });
}

function renderRecoveryCandidates(
  candidates: readonly CrashRecoveryCandidate[],
): UiNode {
  return node("section", {
    attrs: {
      class: "replay-recovery-boundary",
      "aria-label": "Recovery authority boundary",
    },
    children: [
      node("h3", { text: "Recovery boundary" }),
      ...(candidates.length === 0
        ? [
            node("p", {
              text: "没有 crash recovery candidate；replay 仍保持只读。",
            }),
          ]
        : candidates.map(() =>
            node("article", {
              attrs: {
                class: "event-card recovery-candidate-blocked",
                "data-recovery-state": "blocked",
              },
              children: [
                node("h3", { text: "Blocked crash-recovery candidate" }),
                node("p", {
                  text: "此记录不是可执行授权。未来恢复必须明确确认、提供新指令、创建新 run，并重新校验 workspace、grant 与 approval。",
                }),
                node("p", {
                  attrs: { class: "event-meta" },
                  text: "不会恢复 provider state、approval、workspace grant，也不会重放旧 tool call。",
                }),
              ],
            }),
          )),
    ],
  });
}

function contextReasonLabel(
  reason: SessionCheckpointContextBoundary["reason"],
): string {
  switch (reason) {
    case "max_messages":
      return "message limit";
    case "max_bytes":
      return "byte limit";
    case "max_messages_and_bytes":
      return "message and byte limits";
  }
}

function node(
  tag: UiNode["tag"],
  options: Omit<UiNode, "tag"> = {},
): UiNode {
  return { tag, ...options };
}
