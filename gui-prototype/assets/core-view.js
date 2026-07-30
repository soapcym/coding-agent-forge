import { selectedCoreProject } from "./core-state.js";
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
export function buildCoreGuiView(state) {
    const selected = selectedCoreProject(state);
    return node("div", {
        attrs: { class: "app-shell" },
        children: [
            projectsPanel(state),
            selected ? chatPanel(selected, state) : emptyChat(state),
            inspectorPanel(selected),
        ],
    });
}
function inspectorPanel(project) {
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
function projectsPanel(state) {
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
                                    text: "已授权目录",
                                }),
                            ],
                        }),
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
            node("p", {
                attrs: { class: "host-boundary" },
                text: state.connection === "connected"
                    ? "FakeModel 本地 Core Host · live provider 已关闭"
                    : "Core Host 连接异常，未调用模型或工具。",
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
function chatPanel(project, state) {
    const active = project.session?.status === "running" ||
        project.session?.taskState === "waiting_approval" ||
        project.session?.taskState === "cancelling";
    const timeline = project.events.length === 0
        ? [
            node("div", {
                attrs: { class: "empty-state" },
                children: [
                    node("h3", { text: "还没有 Core event" }),
                    node("p", {
                        text: project.session
                            ? "输入任务以运行离线 FakeModel。"
                            : "先创建当前项目的 session。",
                    }),
                ],
            }),
        ]
        : project.events.map(eventCard);
    return node("main", {
        attrs: { class: "chat-panel" },
        children: [
            node("header", {
                attrs: { class: "chat-header" },
                children: [
                    node("div", {
                        children: [
                            node("p", { attrs: { class: "eyebrow" }, text: "CHAT" }),
                            node("h2", { text: project.displayName }),
                            node("p", {
                                attrs: { class: "session-label" },
                                text: project.session
                                    ? "Core session 已建立"
                                    : "尚未创建 session",
                            }),
                        ],
                    }),
                    node("div", {
                        attrs: { class: "header-actions" },
                        children: [
                            node("span", {
                                attrs: {
                                    class: `run-state state-${project.session?.taskState ?? "idle"}`,
                                    role: "status",
                                },
                                text: project.session?.taskState
                                    ? taskLabels[project.session.taskState]
                                    : "空闲",
                            }),
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: "secondary-button",
                                    "data-action": "request-new-session",
                                    "data-focus-key": "new-session",
                                    ...(active ? { disabled: "" } : {}),
                                },
                                text: "新建会话",
                            }),
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: "secondary-button",
                                    "data-action": "request-reset-session",
                                    "data-focus-key": "reset-session",
                                    ...(!project.session || active ? { disabled: "" } : {}),
                                },
                                text: "重置",
                            }),
                        ],
                    }),
                ],
            }),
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
            node("section", {
                attrs: {
                    class: "timeline",
                    "aria-label": "Core event timeline",
                    role: "log",
                    "aria-live": "polite",
                },
                children: timeline,
            }),
            composer(project, active),
        ],
    });
}
function composer(project, active) {
    return node("footer", {
        attrs: { class: "composer-wrap" },
        children: [
            node("form", {
                attrs: { class: "composer", "data-role": "composer" },
                children: [
                    node("label", {
                        attrs: { for: "task-input" },
                        text: "任务输入",
                    }),
                    node("textarea", {
                        attrs: {
                            id: "task-input",
                            name: "task",
                            rows: "3",
                            maxlength: "16384",
                            placeholder: "输入离线 FakeModel 任务…",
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
                                text: "任务只提交给当前 grant 对应的 Core session。",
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
function eventCard(event) {
    const common = {
        class: `event-card event-${event.type}`,
        "data-event-type": event.type,
        "data-sequence": String(event.sequence),
    };
    switch (event.type) {
        case "user_message":
            return node("article", {
                attrs: common,
                children: [node("h3", { text: "You" }), node("p", { text: event.text })],
            });
        case "assistant_text":
            return node("article", {
                attrs: common,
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
            });
        case "tool_requested":
        case "tool_result":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: "Tool" }),
                    node("p", {
                        text: event.type === "tool_requested"
                            ? `${event.toolName} 已请求`
                            : `${event.toolName} ${event.ok ? "完成" : "失败"}`,
                    }),
                ],
            });
        case "approval_requested":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: "审批请求" }),
                    node("p", { text: event.summary }),
                    node("p", {
                        attrs: { class: "event-meta" },
                        text: "G1B 默认拒绝，不提供允许按钮",
                    }),
                ],
            });
        case "run_completed":
        case "run_stopped":
        case "run_failed":
        case "run_cancelled":
            return node("article", {
                attrs: {
                    ...common,
                    ...(event.type === "run_failed" ? { role: "alert" } : {}),
                },
                children: [
                    node("h3", { text: "终态" }),
                    node("p", { text: terminalLabel(event) }),
                ],
            });
        default:
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: "Core event" }),
                    node("p", { text: eventLabel(event) }),
                ],
            });
    }
}
function terminalLabel(event) {
    switch (event.type) {
        case "run_completed":
            return "completed";
        case "run_stopped":
            return "max_steps";
        case "run_failed":
            return event.errorCode;
        case "run_cancelled":
            return "cancelled";
    }
}
function eventLabel(event) {
    switch (event.type) {
        case "run_started":
            return "run_started";
        case "task_state_changed":
            return taskLabels[event.state];
        case "model_requested":
            return `模型请求 · step ${event.step}`;
        case "model_responded":
            return `模型响应 · step ${event.step}`;
        case "approval_resolved":
            return `审批已${event.decision === "approved" ? "允许" : "拒绝"}`;
        case "context_boundary":
            return "上下文边界已调整";
        case "recovery_available":
            return "Core 提供了需确认的恢复候选";
        default:
            return event.type;
    }
}
