import { renderApprovalCard, renderApprovalGrant, } from "./approval-card.js";
import { renderGuiCheckpointReplayBrowserPanel } from "./replay-browser-view.js";
import { renderGuiContextResumePanel } from "./context-resume-browser-view.js";
import { renderGuiLocalExportPanel } from "./local-export-browser-view.js";
import { defaultGuiDisplayPreferences, projectGuiDisplayPreferences, } from "./renderer-display-preferences.js";
import { selectedCoreProject, selectedCoreSession, } from "./core-state.js";
function node(tag, options = {}) {
    return { tag, ...options };
}
const taskLabels = {
    running: "运行中",
    waiting_approval: "等待审批",
    cancelling: "正在停止",
    completed: "已完成",
    failed: "失败",
    cancelled: "已取消",
    interrupted: "已中断",
};
const streamLabels = {
    live: "事件已同步",
    reconnecting: "正在重连",
    gap: "事件缺口",
    partial: "部分历史",
    disconnected: "Core 已断开",
};
function isLiveProviderMode(mode) {
    return mode === "deepseek_live" || mode === "minimax_live";
}
function providerModeLabel(mode) {
    if (mode === "deepseek_live")
        return "DeepSeek V4 Flash live";
    if (mode === "minimax_live")
        return "MiniMax live";
    return "Offline FakeModel";
}
function providerServiceLabel(mode) {
    return mode === "deepseek_live" ? "DeepSeek" : "MiniMax";
}
export function buildCoreGuiView(state, approvals, replay, displayPreferences, contextResume, localExport) {
    const selected = selectedCoreProject(state);
    const preferences = displayPreferences ?? defaultGuiDisplayPreferences();
    return node("div", {
        attrs: {
            class: "app-shell",
            ...projectGuiDisplayPreferences(preferences),
        },
        children: [
            projectsPanel(state, preferences),
            selected
                ? chatPanel(selected, state, approvals)
                : emptyChat(state),
            inspectorPanel(selected, replay, contextResume, localExport),
        ],
    });
}
function inspectorPanel(project, replay, contextResume, localExport) {
    if (!project) {
        return node("aside", {
            attrs: { class: "inspector-panel", "aria-label": "Workspace Inspector" },
            children: [
                node("div", {
                    attrs: { class: "inspector-empty" },
                    children: [
                        node("p", { attrs: { class: "eyebrow" }, text: "INSPECTOR" }),
                        node("p", { text: "选择已授权项目后可打开只读检查器。" }),
                    ],
                }),
            ],
        });
    }
    const inspector = project.inspector;
    return node("aside", {
        attrs: {
            class: "inspector-panel",
            "aria-labelledby": "inspector-heading",
            ...(inspector?.busy ? { "aria-busy": "true" } : {}),
        },
        children: [
            ...(localExport
                ? [renderGuiLocalExportPanel(localExport)]
                : []),
            ...(contextResume
                ? [
                    renderGuiContextResumePanel(contextResume, replay?.catalog?.sessions),
                ]
                : []),
            ...(replay
                ? [renderGuiCheckpointReplayBrowserPanel(replay)]
                : []),
            node("header", {
                attrs: { class: "inspector-header" },
                children: [
                    node("div", {
                        children: [
                            node("p", { attrs: { class: "eyebrow" }, text: "READ ONLY" }),
                            node("h2", { attrs: { id: "inspector-heading" }, text: "Workspace Inspector" }),
                        ],
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "open-inspector",
                            ...(inspector?.busy ? { disabled: "" } : {}),
                        },
                        text: inspector ? "刷新授权快照" : "打开检查器",
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "inspector-boundary" },
                text: "路径解析、读取与 diff 均在 Host；renderer 只回传 opaque ID。",
            }),
            ...(project.inspectorError ?? inspector?.error
                ? [node("p", { attrs: { class: "inspector-error", role: "alert" }, text: project.inspectorError ?? inspector?.error })]
                : []),
            ...(inspector
                ? [
                    node("section", {
                        attrs: { class: "inspector-section", "aria-label": "文件树" },
                        children: [
                            node("div", {
                                attrs: { class: "inspector-section-heading" },
                                children: [
                                    node("h3", { text: "Files" }),
                                    node("span", { text: inspector.directory.displayPath }),
                                ],
                            }),
                            node("ul", {
                                attrs: { class: "inspector-tree" },
                                children: inspector.directory.entries.map((entry) => node("li", {
                                    children: [
                                        node("button", {
                                            attrs: {
                                                type: "button",
                                                class: `inspector-entry access-${entry.access}`,
                                                "data-action": "inspect-entry",
                                                "data-entry-id": entry.entryId,
                                                ...(entry.access !== "readable" ||
                                                    !["file", "directory"].includes(entry.kind) ||
                                                    inspector.busy
                                                    ? { disabled: "" }
                                                    : {}),
                                            },
                                            children: [
                                                node("span", { text: entry.kind === "directory" ? "▸" : "·" }),
                                                node("span", { text: entry.name }),
                                                node("span", {
                                                    attrs: { class: "entry-access" },
                                                    text: entry.access === "readable" ? entry.kind : entry.access,
                                                }),
                                            ],
                                        }),
                                    ],
                                })),
                            }),
                            ...(inspector.directory.truncated
                                ? [
                                    node("p", {
                                        attrs: { class: "inspector-meta" },
                                        text: `列表已截断，至少省略 ${inspector.directory.omittedEntriesLowerBound} 项。`,
                                    }),
                                ]
                                : []),
                        ],
                    }),
                ]
                : [
                    node("div", {
                        attrs: { class: "inspector-empty" },
                        children: [
                            node("p", { text: "默认不读取工作区。点击后由 Host 创建一次性检查授权。" }),
                            node("p", { text: "无编辑、审批、Shell、Git 或 live 模型入口。" }),
                        ],
                    }),
                ]),
            ...(inspector?.preview?.availability === "available"
                ? [
                    node("section", {
                        attrs: { class: "inspector-section", "aria-label": "文件预览" },
                        children: [
                            node("div", {
                                attrs: { class: "inspector-section-heading" },
                                children: [
                                    node("h3", { text: "Preview" }),
                                    node("span", { text: `${inspector.preview.byteSize} B · UTF-8` }),
                                ],
                            }),
                            node("p", { attrs: { class: "inspector-path" }, text: inspector.preview.displayPath }),
                            ...(inspector.diff?.stalePreview
                                ? [node("p", { attrs: { class: "stale-badge" }, text: "预览已失效：文件在基线后发生变化" })]
                                : []),
                            node("pre", { attrs: { class: "file-preview", tabindex: "0" }, text: inspector.preview.content }),
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: "secondary-button",
                                    "data-action": "inspect-diff",
                                    ...(inspector.busy ? { disabled: "" } : {}),
                                },
                                text: "检查与预览基线的差异",
                            }),
                        ],
                    }),
                ]
                : []),
            ...(inspector?.preview?.availability === "unavailable"
                ? [
                    node("section", {
                        attrs: { class: "inspector-section", "aria-label": "不可用文件预览" },
                        children: [
                            node("div", {
                                attrs: { class: "inspector-section-heading" },
                                children: [
                                    node("h3", { text: "Preview unavailable" }),
                                    node("span", { text: `${inspector.preview.byteSize} B` }),
                                ],
                            }),
                            node("p", { attrs: { class: "inspector-path" }, text: inspector.preview.displayPath }),
                            node("p", {
                                attrs: { class: "inspector-meta" },
                                text: `Host 未返回内容：${inspector.preview.reason}。`,
                            }),
                        ],
                    }),
                ]
                : []),
            ...(inspector?.diff
                ? [
                    node("section", {
                        attrs: { class: "inspector-section", "aria-label": "Diff 证据" },
                        children: [
                            node("div", {
                                attrs: { class: "inspector-section-heading" },
                                children: [
                                    node("h3", { text: "Diff evidence" }),
                                    node("span", {
                                        text: inspector.diff.evidence.level === "unified_text"
                                            ? "unified text"
                                            : "content-free",
                                    }),
                                ],
                            }),
                            ...(inspector.diff.evidence.level === "unified_text"
                                ? [
                                    node("pre", {
                                        attrs: { class: "diff-preview", tabindex: "0" },
                                        text: inspector.diff.evidence.unifiedDiff,
                                    }),
                                    ...(inspector.diff.evidence.truncated
                                        ? [node("p", { attrs: { class: "inspector-meta" }, text: "Diff 已按 Host 字节上限截断。" })]
                                        : []),
                                ]
                                : [
                                    node("p", {
                                        attrs: { class: "inspector-meta" },
                                        text: inspector.diff.changed
                                            ? `仅元数据证据：${inspector.diff.evidence.reason}。`
                                            : "文件与预览基线一致；这不是正确性证明。",
                                    }),
                                ]),
                        ],
                    }),
                ]
                : []),
        ],
    });
}
function projectsPanel(state, displayPreferences) {
    return node("aside", {
        attrs: {
            class: "projects-panel",
            "aria-labelledby": "projects-heading",
        },
        children: [
            node("header", {
                children: [
                    node("p", { attrs: { class: "eyebrow" }, text: "LOCAL HOST" }),
                    node("h1", { attrs: { id: "projects-heading" }, text: "Projects" }),
                    node("p", {
                        attrs: { class: "panel-note" },
                        text: "仅显示项目名与授权状态，真实路径由 Host 保管。",
                    }),
                ],
            }),
            node("ul", {
                attrs: { class: "project-list" },
                children: state.projects.map((project) => node("li", {
                    attrs: {
                        class: project.selected
                            ? "project-item is-current"
                            : "project-item",
                    },
                    children: [
                        node("button", {
                            attrs: {
                                type: "button",
                                class: project.selected
                                    ? "project-button is-current"
                                    : "project-button",
                                "data-action": "select-project",
                                "data-project-id": project.projectId,
                                "data-focus-key": `project-${project.projectId}`,
                                "aria-pressed": project.selected ? "true" : "false",
                            },
                            children: [
                                node("span", {
                                    attrs: { class: "project-name" },
                                    text: project.displayName,
                                }),
                                node("span", {
                                    attrs: { class: "project-status" },
                                    text: `${project.sessionStates.length} 个本地 session · 已授权`,
                                }),
                            ],
                        }),
                        ...(project.selected
                            ? [projectSessions(project)]
                            : []),
                    ],
                })),
            }),
            node("button", {
                attrs: {
                    type: "button",
                    class: "secondary-button add-project",
                    "data-action": "request-add-directory",
                    "data-focus-key": "add-directory",
                },
                text: "+ 添加目录",
            }),
            displayPreferencesPanel(displayPreferences),
            providerStatusPanel(state),
            node("p", {
                attrs: { class: "host-boundary" },
                text: state.connection === "connected"
                    ? isLiveProviderMode(state.provider?.mode)
                        ? state.provider?.configuration === "ready"
                            ? `${providerModeLabel(state.provider?.mode)} 为新会话默认模型；凭据仅在 Host 内存中。`
                            : `${providerModeLabel(state.provider?.mode)} 配置不可用；新会话将被安全阻止，不会回退到 FakeModel。`
                        : "Offline FakeModel Host · 不读取 live provider 凭据或发起模型网络请求。"
                    : "Core Host 连接异常；未自动批准、重试或恢复。",
            }),
        ],
    });
}
function projectSessions(project) {
    const session = selectedCoreSession(project);
    const active = session?.status === "running" ||
        session?.taskState === "waiting_approval" ||
        session?.taskState === "cancelling";
    return node("section", {
        attrs: {
            class: "project-sessions",
            "aria-label": `${project.displayName} 会话`,
        },
        children: [
            node("div", {
                attrs: { class: "project-sessions-heading" },
                children: [
                    node("h2", { text: "Sessions" }),
                    node("span", {
                        text: `${project.sessionStates.length}/20`,
                    }),
                ],
            }),
            node("ul", {
                attrs: { class: "session-list" },
                children: project.sessionStates.length > 0
                    ? project.sessionStates.map((candidate, index) => node("li", {
                        children: [
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: candidate.sessionId ===
                                        project.selectedSessionId
                                        ? "session-button is-current"
                                        : "session-button",
                                    "data-action": "select-session",
                                    "data-session-id": candidate.sessionId,
                                    "data-focus-key": `session-${candidate.sessionId}`,
                                    "aria-pressed": candidate.sessionId ===
                                        project.selectedSessionId
                                        ? "true"
                                        : "false",
                                },
                                children: [
                                    node("span", { text: `会话 ${index + 1}` }),
                                    node("span", {
                                        attrs: { class: "session-button-meta" },
                                        text: `${isLiveProviderMode(candidate.providerMode) ? "live" : "offline"} · ${candidate.status === "running"
                                            ? candidate.taskState ?? "running"
                                            : candidate.lastRun?.stopReason ?? "empty"} · ${candidate.lastActivityAt?.slice(11, 19) ??
                                            "no activity"}`,
                                    }),
                                ],
                            }),
                        ],
                    }))
                    : [
                        node("li", {
                            attrs: { class: "session-list-empty" },
                            text: "还没有会话",
                        }),
                    ],
            }),
            node("div", {
                attrs: { class: "session-management-actions" },
                children: [
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "request-new-session",
                            "data-focus-key": "new-session",
                            ...(active ? { disabled: "" } : {}),
                        },
                        text: "+ 新建会话",
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "request-reset-session",
                            "data-focus-key": "reset-session",
                            ...(!session || active ? { disabled: "" } : {}),
                        },
                        text: "重置",
                    }),
                ],
            }),
        ],
    });
}
function providerStatusPanel(state) {
    const provider = state.provider;
    const live = isLiveProviderMode(provider?.mode);
    const ready = provider?.configuration === "ready";
    return node("section", {
        attrs: {
            class: `provider-status ${live ? "is-live" : "is-offline"} ${ready ? "is-ready" : "is-unavailable"}`,
            "aria-label": "模型模式",
        },
        children: [
            node("p", { attrs: { class: "eyebrow" }, text: "MODEL MODE" }),
            node("p", {
                attrs: { class: "provider-name" },
                text: provider?.displayName ?? "Provider status unavailable",
            }),
            node("p", {
                text: live
                    ? ready
                        ? `真实请求可能产生费用；任务、上下文、工具定义与结果会发送到 ${providerServiceLabel(provider?.mode)}。新建 session 后生效。`
                        : "Host 未能安全加载项目本地配置。请修复 .env 后重启桌面应用。"
                    : "确定性离线路径，仅用于测试、评估与本地 debug 冒烟。",
            }),
            node("p", {
                attrs: { class: "provider-boundary" },
                text: live
                    ? "API key、请求头、thinking 与 provider state 不进入 renderer；live session 不写 checkpoint。"
                    : "无真实 provider 调用。",
            }),
        ],
    });
}
export function displayPreferencesPanel(preferences) {
    return node("section", {
        attrs: {
            class: "display-preferences",
            "aria-labelledby": "display-preferences-heading",
        },
        children: [
            node("div", {
                attrs: { class: "display-preferences-heading" },
                children: [
                    node("h2", {
                        attrs: { id: "display-preferences-heading" },
                        text: "Display",
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "display-reset-button",
                            "data-action": "reset-display-preferences",
                            "data-focus-key": "display-reset",
                        },
                        text: "重置显示",
                    }),
                ],
            }),
            preferenceGroup("主题", "theme", preferences.theme, [
                ["system", "跟随系统"],
                ["light", "浅色"],
                ["dark", "深色"],
            ]),
            preferenceGroup("字号", "fontScale", preferences.fontScale, [
                ["small", "小"],
                ["default", "标准"],
                ["large", "大"],
            ]),
            preferenceGroup("布局", "panelLayout", preferences.panelLayout, [
                ["balanced", "均衡"],
                ["focus_chat", "聊天优先"],
                ["focus_inspector", "检查器优先"],
            ]),
            node("p", {
                attrs: { class: "display-preferences-boundary" },
                text: "仅影响当前 renderer 内存显示；不保存、不修改 Core session、checkpoint 或权限。",
            }),
        ],
    });
}
function preferenceGroup(label, key, current, choices) {
    return node("section", {
        attrs: {
            class: "display-preference-group",
            "aria-label": label,
        },
        children: [
            node("h3", { text: label }),
            node("div", {
                attrs: { class: "display-preference-choices" },
                children: choices.map(([value, choiceLabel]) => node("button", {
                    attrs: {
                        type: "button",
                        class: value === current
                            ? "display-choice is-current"
                            : "display-choice",
                        "data-action": "set-display-preference",
                        "data-preference-key": key,
                        "data-preference-value": value,
                        "data-focus-key": `display-${key}-${value}`,
                        "aria-pressed": value === current ? "true" : "false",
                    },
                    text: choiceLabel,
                })),
            }),
        ],
    });
}
function emptyChat(state) {
    return node("main", {
        attrs: { class: "chat-panel" },
        children: [
            node("section", {
                attrs: { class: "timeline", role: "status" },
                children: [
                    node("div", {
                        attrs: { class: "empty-state" },
                        children: [
                            node("h2", { text: "添加一个已授权项目" }),
                            node("p", {
                                text: state.hostError ??
                                    "目录由受信任 Host picker 选择，renderer 不接收路径。",
                            }),
                        ],
                    }),
                ],
            }),
        ],
    });
}
function chatPanel(project, state, approvals) {
    const session = selectedCoreSession(project);
    const active = session?.status === "running" ||
        session?.taskState === "waiting_approval" ||
        session?.taskState === "cancelling";
    return node("main", {
        attrs: { class: "chat-panel" },
        children: [
            chatHeader(project, session),
            ...(project.notice || state.hostError
                ? [
                    node("p", {
                        attrs: {
                            class: "boundary-notice",
                            role: "status",
                            "aria-live": "polite",
                        },
                        text: state.hostError ?? project.notice,
                    }),
                ]
                : []),
            session
                ? timelinePanel(session, approvals)
                : node("section", {
                    attrs: { class: "timeline" },
                    children: [
                        node("div", {
                            attrs: { class: "empty-state" },
                            children: [
                                node("h3", { text: "还没有 Core session" }),
                                node("p", {
                                    text: isLiveProviderMode(state.provider?.mode)
                                        ? state.provider?.configuration === "ready"
                                            ? `新建会话后将使用 ${providerModeLabel(state.provider?.mode)}；真实请求可能产生费用。`
                                            : `${providerServiceLabel(state.provider?.mode)} 配置不可用；Host 会阻止新会话且不会静默回退。`
                                        : "新建会话后可提交离线 FakeModel 任务。",
                                }),
                            ],
                        }),
                    ],
                }),
            composer(project, Boolean(active)),
        ],
    });
}
function chatHeader(project, session) {
    const sessionIndex = session
        ? project.sessionStates.findIndex((candidate) => candidate.sessionId === session.sessionId)
        : -1;
    return node("header", {
        attrs: { class: "chat-header" },
        children: [
            node("div", {
                children: [
                    node("p", {
                        attrs: { class: "eyebrow" },
                        text: project.displayName,
                    }),
                    node("h2", {
                        text: sessionIndex >= 0
                            ? `会话 ${sessionIndex + 1}`
                            : "准备新会话",
                    }),
                    node("p", {
                        attrs: { class: "session-label" },
                        text: session
                            ? `${shortId(session.sessionId)} · ${providerModeLabel(session.providerMode)} · ${streamLabels[session.streamState]}`
                            : "尚未创建 session",
                    }),
                ],
            }),
            node("div", {
                attrs: { class: "header-actions" },
                children: [
                    node("span", {
                        attrs: {
                            class: `run-state state-${session?.taskState ?? "idle"}`,
                            role: "status",
                        },
                        text: session?.taskState
                            ? taskLabels[session.taskState]
                            : "空闲",
                    }),
                ],
            }),
        ],
    });
}
function timelinePanel(session, approvals) {
    const visible = session.viewMode === "history"
        ? session.events.slice(0, session.renderLimit)
        : session.events.slice(-session.renderLimit);
    const chatCards = chatCardsFor(visible);
    const context = contextSummary(session.events);
    return node("div", {
        attrs: {
            class: "timeline-scroll",
            "data-render-key": `timeline-${session.sessionId}`,
        },
        children: [
            streamBanner(session),
            ...(approvals
                ? [approvalPanel(approvals)]
                : []),
            node("section", {
                attrs: {
                    class: "chat-feed",
                    "aria-label": "Chat and tool activity",
                    role: "log",
                    "aria-live": "polite",
                },
                children: chatCards.length > 0
                    ? chatCards
                    : [
                        node("div", {
                            attrs: { class: "empty-state" },
                            children: [
                                node("h3", { text: "还没有 Core event" }),
                                node("p", {
                                    text: isLiveProviderMode(session.providerMode)
                                        ? `输入任务以运行 ${providerModeLabel(session.providerMode)}；真实请求可能产生费用。`
                                        : "输入任务以运行离线 FakeModel。",
                                }),
                            ],
                        }),
                    ],
            }),
            context,
            node("section", {
                attrs: {
                    class: "event-timeline",
                    "aria-label": "Ordered Core event timeline",
                },
                children: [
                    node("h3", { text: "Event Timeline" }),
                    ...visible.map(timelineRow),
                ],
            }),
            timelineControls(session),
        ],
    });
}
export function approvalPanel(state) {
    const controlsUnavailable = state.busy || state.error !== undefined;
    const hasContent = state.cards.length > 0 ||
        state.grants.length > 0 ||
        state.error !== undefined;
    return node("section", {
        attrs: {
            class: "approval-center",
            "aria-label": "Core approval decisions and session grants",
            ...(state.busy ? { "aria-busy": "true" } : {}),
        },
        children: hasContent
            ? [
                node("div", {
                    attrs: { class: "approval-center-heading" },
                    children: [
                        node("h3", { text: "System approvals" }),
                        node("p", {
                            attrs: { class: "event-meta" },
                            text: "仅显示 Host/Core v2 安全投影；原始路径、参数与 tool output 不跨边界。",
                        }),
                    ],
                }),
                ...(state.error
                    ? [
                        node("p", {
                            attrs: {
                                class: "boundary-notice",
                                role: "alert",
                            },
                            text: state.error,
                        }),
                    ]
                    : []),
                ...state.cards.map((card) => renderApprovalCard(card, {
                    interactive: !controlsUnavailable,
                    busy: controlsUnavailable,
                })),
                ...state.grants.map((grant) => renderApprovalGrant(grant, controlsUnavailable)),
            ]
            : [
                node("p", {
                    attrs: { class: "event-meta" },
                    text: "当前没有待处理审批或 session grant。",
                }),
            ],
    });
}
function streamBanner(session) {
    return node("section", {
        attrs: {
            class: `stream-banner stream-${session.streamState}`,
            role: "status",
        },
        children: [
            node("p", {
                text: `${streamLabels[session.streamState]} · cursor ${session.firstSequence}…${session.lastSequence}`,
            }),
            ...session.streamNotices.slice(-2).map((notice) => node("p", { attrs: { class: "event-meta" }, text: notice })),
            ...(session.streamState === "gap" ||
                session.streamState === "disconnected" ||
                session.viewMode === "history"
                ? [
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "resync-events",
                        },
                        text: session.viewMode === "history"
                            ? "返回最新 Core 事件"
                            : "从 Core 重新同步",
                    }),
                ]
                : []),
        ],
    });
}
function timelineControls(session) {
    const hasHiddenInMemory = session.events.length > session.renderLimit;
    return node("div", {
        attrs: { class: "timeline-controls" },
        children: [
            ...(session.hasOlder
                ? [
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "load-older-events",
                        },
                        text: "按需加载更早事件",
                    }),
                ]
                : []),
            ...(hasHiddenInMemory
                ? [
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "show-more-events",
                        },
                        text: "显示更多已加载事件",
                    }),
                ]
                : []),
            node("p", {
                attrs: { class: "event-meta" },
                text: `renderer 内存 ${session.events.length}/500；当前 DOM 窗口 ${Math.min(session.events.length, session.renderLimit)} · ${session.viewMode === "history" ? "历史浏览（增量 poll 已暂停）" : "实时窗口"}。`,
            }),
        ],
    });
}
function chatCardsFor(events) {
    const toolActivities = buildToolActivities(events);
    const cards = [];
    for (const event of events) {
        switch (event.type) {
            case "user_message":
                cards.push(node("article", {
                    attrs: cardAttrs(event, "user"),
                    children: [
                        node("h3", {
                            text: event.retryOfRunId ? "You · retry" : "You",
                        }),
                        node("p", { text: event.text }),
                        ...(event.retryOfRunId
                            ? [
                                node("p", {
                                    attrs: { class: "event-meta" },
                                    text: `新 run；来源 ${shortId(event.retryOfRunId)}。旧 tool call 未重放。`,
                                }),
                            ]
                            : []),
                    ],
                }));
                break;
            case "assistant_text":
                cards.push(node("article", {
                    attrs: cardAttrs(event, "assistant"),
                    children: [
                        node("h3", { text: "Agent" }),
                        node("p", { text: event.text }),
                        ...(event.truncated || event.redacted
                            ? [
                                node("p", {
                                    attrs: { class: "event-meta" },
                                    text: "内容已由 Core 限界或脱敏",
                                }),
                            ]
                            : []),
                    ],
                }));
                break;
            case "tool_requested": {
                const activity = toolActivities.get(`${event.runId}:${event.toolCallId}`);
                if (activity) {
                    cards.push(toolCard(event, activity));
                }
                break;
            }
            case "approval_requested":
                cards.push(approvalCard(event));
                break;
            case "context_boundary":
                cards.push(systemCard(event, `Context 已裁剪：丢弃 ${event.droppedTurns} turns / ${event.droppedMessages} messages，保留 ${event.retainedMessages}。`));
                break;
            case "recovery_available":
                cards.push(recoveryCard(event));
                break;
            case "run_completed":
            case "run_stopped":
            case "run_failed":
            case "run_cancelled":
                cards.push(terminalCard(event));
                break;
            default:
                break;
        }
    }
    return cards;
}
function buildToolActivities(events) {
    const activities = new Map();
    for (const event of events) {
        if (event.type === "tool_requested") {
            activities.set(`${event.runId}:${event.toolCallId}`, {
                toolName: event.toolName,
                status: "running",
                summary: event.summary ?? "工具已请求。",
            });
        }
        else if (event.type === "approval_requested") {
            const key = `${event.runId}:${event.toolCallId}`;
            const current = activities.get(key);
            activities.set(key, {
                toolName: event.toolName,
                status: "pending",
                summary: event.summary,
                ...(current?.durationMs !== undefined
                    ? { durationMs: current.durationMs }
                    : {}),
            });
        }
        else if (event.type === "approval_resolved" &&
            event.decision === "denied") {
            const key = `${event.runId}:${event.toolCallId}`;
            const current = activities.get(key);
            activities.set(key, {
                toolName: event.toolName,
                status: "denied",
                summary: "Core 拒绝审批；工具未执行。",
                ...(current?.durationMs !== undefined
                    ? { durationMs: current.durationMs }
                    : {}),
            });
        }
        else if (event.type === "tool_result") {
            const denied = event.errorCode === "APPROVAL_DENIED" ||
                event.errorCode === "PERMISSION_DENIED";
            activities.set(`${event.runId}:${event.toolCallId}`, {
                toolName: event.toolName,
                status: event.ok
                    ? "completed"
                    : denied
                        ? "denied"
                        : "failed",
                summary: event.summary ??
                    (event.ok ? "工具已完成。" : event.errorCode ?? "TOOL_ERROR"),
                ...(event.durationMs !== undefined
                    ? { durationMs: event.durationMs }
                    : {}),
            });
        }
    }
    return activities;
}
function toolCard(event, activity) {
    return node("article", {
        attrs: cardAttrs(event, "tool"),
        children: [
            node("h3", { text: `Tool · ${activity.toolName}` }),
            node("p", {
                text: `${activity.status} · ${activity.summary}`,
            }),
            node("p", {
                attrs: { class: "event-meta" },
                text: activity.durationMs === undefined
                    ? "耗时等待 Core 终态"
                    : `耗时 ${activity.durationMs} ms · 完整 tool output 未跨 renderer 边界`,
            }),
        ],
    });
}
function approvalCard(event) {
    return node("article", {
        attrs: cardAttrs(event, "approval"),
        children: [
            node("h3", { text: "Approval · waiting" }),
            node("p", { text: event.summary }),
            node("p", {
                attrs: { class: "event-meta" },
                text: "G2 只展示等待卡片；真实 allow/deny 延后到 G4，当前 Host 默认拒绝。",
            }),
        ],
    });
}
function recoveryCard(event) {
    return node("article", {
        attrs: cardAttrs(event, "status"),
        children: [
            node("h3", { text: "Core recovery candidate" }),
            node("p", {
                text: "状态可能已变化；确认后只创建新 run，并重新校验工作区与权限。",
            }),
            node("button", {
                attrs: {
                    type: "button",
                    class: "secondary-button",
                    "data-action": "retry-run",
                    "data-source-run-id": event.sourceRunId,
                },
                text: "确认并创建新 run",
            }),
        ],
    });
}
function terminalCard(event) {
    const retryable = event.type !== "run_completed";
    const errorCode = event.type === "run_failed"
        ? event.errorCode
        : event.type === "run_stopped"
            ? "MAX_STEPS"
            : event.type === "run_cancelled"
                ? "RUN_CANCELLED"
                : undefined;
    const stopReason = event.type === "run_completed"
        ? "completed"
        : event.type === "run_stopped"
            ? "max_steps"
            : event.type === "run_failed"
                ? "failed"
                : "cancelled";
    const evidence = "evidence" in event ? event.evidence : undefined;
    return node("article", {
        attrs: {
            ...cardAttrs(event, errorCode ? "error" : "status"),
            ...(errorCode ? { role: "alert" } : {}),
        },
        children: [
            node("h3", { text: errorCode ? "Error + Evidence" : "Run finished" }),
            node("p", {
                text: errorCode
                    ? `${errorCode} · stop reason ${stopReason}`
                    : "completed · 终态不代表任务正确",
            }),
            node("p", {
                attrs: { class: "event-meta" },
                text: evidence
                    ? `run ref ${shortId(evidence.runRef)} · trajectory ${evidence.trajectoryStatus} · diff ${evidence.workspaceDiffStatus} · evidence ${evidence.evidenceIncomplete ? "incomplete" : "complete"}`
                    : `run ref ${shortId(event.runId)} · evidence incomplete`,
            }),
            ...(retryable
                ? [
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "retry-run",
                            "data-source-run-id": event.runId,
                        },
                        text: "安全重试为新 run",
                    }),
                ]
                : []),
        ],
    });
}
function contextSummary(events) {
    const latestModel = [...events]
        .reverse()
        .find((event) => event.type === "model_responded");
    const latestBoundary = [...events]
        .reverse()
        .find((event) => event.type === "context_boundary");
    return node("section", {
        attrs: { class: "context-summary" },
        children: [
            node("h3", { text: "Context + Evidence boundary" }),
            node("p", {
                text: latestModel
                    ? `最近 step tokens：input ${latestModel.inputTokens ?? "unknown"} / output ${latestModel.outputTokens ?? "unknown"}`
                    : "尚无 token usage。",
            }),
            node("p", {
                attrs: { class: "event-meta" },
                text: latestBoundary
                    ? `Core context boundary：${latestBoundary.reason}；已裁剪 ${latestBoundary.droppedMessages} messages。`
                    : "未观察到 Core context 压缩/截断事件。",
            }),
        ],
    });
}
function timelineRow(event) {
    return node("article", {
        attrs: {
            class: "timeline-row",
            "data-event-type": event.type,
            "data-sequence": String(event.sequence),
        },
        children: [
            node("span", {
                attrs: { class: "timeline-sequence" },
                text: `#${event.sequence}`,
            }),
            node("span", { text: timelineLabel(event) }),
            node("span", {
                attrs: { class: "event-meta" },
                text: shortId(event.runId),
            }),
        ],
    });
}
function timelineLabel(event) {
    switch (event.type) {
        case "user_message":
            return event.retryOfRunId ? "user_message · retry" : "user_message";
        case "run_started":
            return event.retryFromRunId ? "run_started · new retry run" : "run_started";
        case "task_state_changed":
            return `task_state · ${event.state}`;
        case "model_requested":
            return `model_requested · step ${event.step}`;
        case "model_responded":
            return `model_responded · step ${event.step}`;
        case "assistant_text":
            return "assistant_text";
        case "tool_requested":
            return `tool_requested · ${event.toolName}`;
        case "tool_result":
            return `tool_result · ${event.ok ? "completed" : "failed"}`;
        case "approval_requested":
            return "approval_requested";
        case "approval_resolved":
            return `approval_resolved · ${event.decision}`;
        case "context_boundary":
            return `context_boundary · ${event.reason}`;
        case "recovery_available":
            return "recovery_available · confirmation required";
        case "run_completed":
            return "run_finished · completed";
        case "run_stopped":
            return "run_finished · max_steps";
        case "run_failed":
            return `run_finished · failed · ${event.errorCode}`;
        case "run_cancelled":
            return "run_finished · cancelled";
    }
}
function systemCard(event, text) {
    return node("article", {
        attrs: cardAttrs(event, "status"),
        children: [
            node("h3", { text: "System notice" }),
            node("p", { text }),
        ],
    });
}
function cardAttrs(event, kind) {
    return {
        class: `event-card event-${kind}`,
        "data-event-type": event.type,
        "data-sequence": String(event.sequence),
    };
}
function composer(project, active) {
    return node("footer", {
        attrs: {
            class: "composer-wrap",
            "data-render-key": `composer-${project.projectId}`,
        },
        children: [
            node("form", {
                attrs: { class: "composer", "data-role": "composer" },
                children: [
                    node("label", {
                        attrs: { for: "task-input" },
                        text: "当前 UI 草稿",
                    }),
                    node("textarea", {
                        attrs: {
                            id: "task-input",
                            name: "task",
                            rows: "3",
                            maxlength: "16384",
                            placeholder: isLiveProviderMode(project.session?.providerMode)
                                ? `输入 ${providerModeLabel(project.session?.providerMode)} 任务（可能产生费用）…`
                                : "输入离线 FakeModel 任务…",
                            "data-role": "task-input",
                            "data-focus-key": "task-input",
                            value: project.draft,
                            ...(!project.session || active ? { disabled: "" } : {}),
                        },
                    }),
                    node("div", {
                        attrs: { class: "composer-actions" },
                        children: [
                            node("p", {
                                text: project.draft.length > 0
                                    ? "未提交草稿；只有收到 Core user_message event 后才进入聊天事实。"
                                    : "草稿为空；历史消息只来自 Core event。",
                            }),
                            node("div", {
                                attrs: { class: "button-row" },
                                children: [
                                    node("button", {
                                        attrs: {
                                            type: "button",
                                            class: "danger-button",
                                            "data-action": "request-stop",
                                            "data-focus-key": "stop",
                                            ...(!active ||
                                                !project.session?.currentRunId
                                                ? { disabled: "" }
                                                : {}),
                                        },
                                        text: "停止",
                                    }),
                                    node("button", {
                                        attrs: {
                                            type: "submit",
                                            class: "primary-button",
                                            "data-focus-key": "send",
                                            ...(!project.session ||
                                                active ||
                                                project.draft.trim().length === 0
                                                ? { disabled: "" }
                                                : {}),
                                        },
                                        text: "发送",
                                    }),
                                ],
                            }),
                        ],
                    }),
                ],
            }),
        ],
    });
}
function shortId(value) {
    return value.length <= 18
        ? value
        : `${value.slice(0, 8)}…${value.slice(-6)}`;
}
