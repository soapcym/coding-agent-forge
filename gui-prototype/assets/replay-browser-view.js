import { selectGuiCheckpointReplayCatalogSessions } from "./replay-browser-state.js";
const errorLabels = {
    HOST_UNAVAILABLE: "本地 checkpoint replay Host 不可用。",
    UNKNOWN_SCHEMA: "checkpoint replay 响应版本或内容无效。",
    INVALID_RESPONSE: "checkpoint replay 响应与当前选择不匹配。",
    INVALID_REQUEST: "当前 replay 选择无效，请刷新列表。",
    PROJECT_GRANT_REQUIRED: "当前项目授权已失效，请重新选择目录。",
    SESSION_NOT_FOUND: "所选 checkpoint 已不可用，请刷新列表。",
    REPLAY_BINDING_STALE: "所选 checkpoint 已变化，请刷新列表。",
    STORE_UNAVAILABLE: "本地 checkpoint store 暂不可用。",
    CATALOG_CLOSED: "本地 checkpoint catalog 已关闭。",
};
const issueLabels = {
    history_truncated: "较早消息已截断",
    unclean_shutdown: "checkpoint 来自非正常关闭",
    tool_calls_omitted: "工具调用参数与结果未持久化",
    provider_state_omitted: "provider 状态未持久化",
    evidence_unavailable: "部分只读证据不可用",
};
const roleLabels = {
    user: "You",
    assistant: "Assistant",
    tool: "Tool observation",
};
export function renderGuiCheckpointReplayBrowserPanel(state) {
    const busy = state.status === "listing" || state.status === "opening";
    return node("section", {
        attrs: {
            class: "replay-browser-panel",
            "aria-labelledby": "replay-browser-heading",
            "data-replay-mode": "read-only",
            "data-executes-model": "false",
            "data-executes-tools": "false",
            "data-mutates-workspace": "false",
            ...(busy ? { "aria-busy": "true" } : {}),
        },
        children: [
            node("header", {
                attrs: { class: "replay-browser-heading" },
                children: [
                    node("div", {
                        children: [
                            node("p", {
                                attrs: { class: "eyebrow" },
                                text: "SAVED EVIDENCE",
                            }),
                            node("h2", {
                                attrs: { id: "replay-browser-heading" },
                                text: "Read-only Replay",
                            }),
                        ],
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "replay-list",
                            "data-focus-key": "replay-list",
                            ...(busy ? { disabled: "" } : {}),
                        },
                        text: state.catalog === undefined
                            ? "加载记录"
                            : "刷新记录",
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "replay-browser-boundary", role: "note" },
                text: "仅列出 Host 管理的 opaque checkpoint。打开内容可能包含敏感任务文本；没有恢复、删除、导出或执行控件。",
            }),
            ...(state.errorCode
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-error", role: "alert" },
                        text: errorLabels[state.errorCode],
                    }),
                ]
                : []),
            ...(state.status === "listing"
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status", role: "status" },
                        text: "正在从 Host 加载只读 checkpoint 列表…",
                    }),
                ]
                : []),
            ...(state.catalog
                ? [
                    renderCatalog(selectGuiCheckpointReplayCatalogSessions(state), state.catalog.sessions.length, state.catalogFilter, busy),
                ]
                : state.status === "idle"
                    ? [
                        node("p", {
                            attrs: { class: "replay-browser-status" },
                            text: "默认不读取 checkpoint。点击后仅获取当前项目的有界 metadata。",
                        }),
                    ]
                    : []),
            ...(state.status === "opening"
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status", role: "status" },
                        text: "正在打开精确绑定的只读 checkpoint…",
                    }),
                ]
                : []),
            ...(state.replay ? [renderOpenedReplay(state.replay)] : []),
        ],
    });
}
function renderCatalog(sessions, totalSessions, filter, busy) {
    return node("section", {
        attrs: {
            class: "replay-catalog",
            "aria-label": "Saved checkpoint sessions",
        },
        children: [
            node("h3", { text: "Checkpoint sessions" }),
            renderCatalogFilters(filter, busy),
            node("p", {
                attrs: {
                    class: "replay-catalog-filter-status",
                    role: "status",
                },
                text: `显示 ${sessions.length} / ${totalSessions} 个 session`,
            }),
            ...(totalSessions === 0
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status" },
                        text: "当前项目没有可打开的 checkpoint。",
                    }),
                ]
                : sessions.length === 0
                    ? [
                        node("p", {
                            attrs: { class: "replay-browser-status" },
                            text: "当前筛选条件没有匹配的 checkpoint session。",
                        }),
                    ]
                    : [
                        node("ul", {
                            attrs: { class: "replay-catalog-list" },
                            children: sessions.map((session) => renderCatalogItem(session, busy)),
                        }),
                    ]),
        ],
    });
}
function renderCatalogFilters(current, busy) {
    const choices = [
        ["all", "全部"],
        ["complete", "完整"],
        ["partial", "部分"],
        ["interrupted", "中断"],
    ];
    return node("div", {
        attrs: {
            class: "replay-catalog-filters",
            role: "group",
            "aria-label": "筛选 checkpoint sessions",
        },
        children: choices.map(([value, label]) => node("button", {
            attrs: {
                type: "button",
                class: value === current
                    ? "replay-filter is-current"
                    : "replay-filter",
                "data-action": "replay-filter",
                "data-replay-filter-value": value,
                "data-focus-key": `replay-filter-${value}`,
                "aria-pressed": value === current ? "true" : "false",
                ...(busy ? { disabled: "" } : {}),
            },
            text: label,
        })),
    });
}
function renderCatalogItem(session, busy) {
    return node("li", {
        children: [
            node("button", {
                attrs: {
                    type: "button",
                    class: "replay-catalog-item",
                    "data-action": "replay-open",
                    "data-replay-checkpoint-id": session.binding.checkpointId,
                    "data-focus-key": `replay-${session.binding.checkpointId}`,
                    ...(busy ? { disabled: "" } : {}),
                },
                children: [
                    node("span", {
                        attrs: { class: "replay-catalog-title" },
                        text: `Session ${shortOpaqueId(session.binding.sessionId)}`,
                    }),
                    node("span", {
                        attrs: { class: "replay-catalog-meta" },
                        text: `${session.createdAt} · ${session.reason} · ${session.historyStatus}`,
                    }),
                    node("span", {
                        attrs: { class: "replay-catalog-meta" },
                        text: `${session.availableCheckpointCount} 个 checkpoint · 打开最新只读证据`,
                    }),
                ],
            }),
        ],
    });
}
function renderOpenedReplay(replay) {
    return node("section", {
        attrs: {
            class: `replay-opened replay-history-${replay.historyStatus}`,
            "aria-label": "Opened read-only checkpoint replay",
            "data-replay-content-sensitive": "true",
            "data-can-resume": "false",
            "data-can-delete": "false",
            "data-can-export": "false",
        },
        children: [
            node("header", {
                attrs: { class: "replay-opened-heading" },
                children: [
                    node("div", {
                        children: [
                            node("h3", {
                                text: `Opened ${shortOpaqueId(replay.binding.checkpointId)}`,
                            }),
                            node("p", {
                                attrs: { class: "replay-catalog-meta" },
                                text: `${replay.createdAt} · ${replay.historyStatus}`,
                            }),
                        ],
                    }),
                    node("span", {
                        attrs: {
                            class: `replay-state state-${replay.historyStatus}`,
                            role: "status",
                        },
                        text: replay.historyStatus === "complete"
                            ? "完整历史"
                            : "部分历史",
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "replay-sensitive-warning", role: "note" },
                text: "下方为可能敏感的本地任务证据。只读显示不会恢复 provider、approval、grant 或 tool call。",
            }),
            renderIssues(replay),
            renderMessages(replay.messages),
            renderContextBoundaries(replay.contextBoundaries),
            renderRunReferences(replay.runReferences),
            renderRecoveryBoundary(replay),
            node("section", {
                attrs: { class: "replay-evidence-section" },
                children: [
                    node("h3", { text: "Diff evidence" }),
                    node("p", {
                        text: "checkpoint 未包含 diff；此视图不会自行读取 workspace 或伪造差异。",
                    }),
                ],
            }),
        ],
    });
}
function renderIssues(replay) {
    return node("section", {
        attrs: { class: "replay-evidence-section" },
        children: [
            node("h3", { text: "Evidence issues" }),
            replay.issues.length === 0
                ? node("p", { text: "没有记录到 replay issue。" })
                : node("ul", {
                    children: replay.issues.map((issue) => node("li", {
                        attrs: { "data-replay-issue": issue },
                        text: issueLabels[issue],
                    })),
                }),
        ],
    });
}
function renderMessages(messages) {
    return node("section", {
        attrs: {
            class: "replay-evidence-section replay-message-list",
            role: "log",
            "aria-label": "Recovered checkpoint messages",
        },
        children: [
            node("h3", { text: "Recovered timeline" }),
            ...(messages.length === 0
                ? [node("p", { text: "checkpoint 没有可显示的消息。" })]
                : messages.map((message) => node("article", {
                    attrs: {
                        class: `replay-message replay-role-${message.role}`,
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
                            attrs: { class: "replay-catalog-meta" },
                            text: message.runId
                                ? `run ${shortOpaqueId(message.runId)} · sensitive possible`
                                : "未关联 run · sensitive possible",
                        }),
                    ],
                }))),
        ],
    });
}
function renderContextBoundaries(boundaries) {
    return node("section", {
        attrs: { class: "replay-evidence-section" },
        children: [
            node("h3", { text: "Context boundaries" }),
            boundaries.length === 0
                ? node("p", { text: "没有 context 截断边界。" })
                : node("ul", {
                    children: boundaries.map((boundary) => node("li", {
                        text: `${boundary.timestamp} · ${boundary.reason} · dropped ${boundary.droppedTurns} turns / ${boundary.droppedMessages} messages`,
                    })),
                }),
        ],
    });
}
function renderRunReferences(references) {
    return node("section", {
        attrs: { class: "replay-evidence-section" },
        children: [
            node("h3", { text: "Run evidence" }),
            references.length === 0
                ? node("p", { text: "没有可用 run evidence。" })
                : node("ul", {
                    children: references.map((reference) => node("li", {
                        text: `run ${shortOpaqueId(reference.runId)} · ${reference.stopReason} · ${reference.evidence} · ${reference.terminalAt}`,
                    })),
                }),
        ],
    });
}
function renderRecoveryBoundary(replay) {
    return node("section", {
        attrs: {
            class: "replay-evidence-section replay-recovery-boundary",
            "data-recovery-state": "blocked",
        },
        children: [
            node("h3", { text: "Recovery boundary" }),
            node("p", {
                text: replay.recovery.candidateCount === 0
                    ? "没有 crash recovery candidate；replay 仍保持只读。"
                    : `${replay.recovery.candidateCount} 个 candidate 已阻止执行。未来恢复必须新指令、新 run、明确确认，并重新校验 workspace、grant 与 approval。`,
            }),
            node("p", {
                attrs: { class: "replay-catalog-meta" },
                text: "不恢复 provider state、approval 或 workspace grant；不重放旧 tool call。",
            }),
        ],
    });
}
function shortOpaqueId(value) {
    return value.length <= 12
        ? value
        : `${value.slice(0, 6)}…${value.slice(-4)}`;
}
function node(tag, options = {}) {
    return { tag, ...options };
}
