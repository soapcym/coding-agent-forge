import { getSelectedProject, } from "./state.js";
function node(tag, options = {}) {
    return { tag, ...options };
}
const stateLabels = {
    idle: "空闲",
    running: "运行中（fixture）",
    "waiting-approval": "等待 Core host",
    completed: "已完成（fixture）",
    failed: "失败（fixture）",
};
function eventCard(event) {
    const common = {
        class: `event-card event-${event.type}`,
        "data-event-type": event.type,
        "data-sequence": String(event.sequence),
    };
    switch (event.type) {
        case "user":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: "You" }),
                    node("p", { text: event.text }),
                ],
            });
        case "assistant":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: "Assistant" }),
                    node("p", { text: event.text }),
                ],
            });
        case "tool":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: `工具活动 · ${event.toolLabel}` }),
                    node("p", { text: `${event.status} · ${event.summary}` }),
                ],
            });
        case "status":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: "状态" }),
                    node("p", { text: event.label }),
                ],
            });
        case "error":
            return node("article", {
                attrs: { ...common, role: "alert" },
                children: [
                    node("h3", { text: event.title }),
                    node("p", { text: event.message }),
                    node("p", {
                        attrs: { class: "event-meta" },
                        text: event.evidenceLabel,
                    }),
                ],
            });
        case "approval":
            return node("article", {
                attrs: common,
                children: [
                    node("h3", { text: event.title }),
                    node("p", { text: event.summary }),
                    node("button", {
                        attrs: {
                            type: "button",
                            disabled: "",
                            "aria-label": "审批不可用，需要 Core host",
                        },
                        text: event.hostRequirement,
                    }),
                ],
            });
    }
}
function projectsPanel(state, selected) {
    return node("aside", {
        attrs: {
            class: "projects-panel",
            "aria-labelledby": "projects-heading",
        },
        children: [
            node("header", {
                children: [
                    node("p", { attrs: { class: "eyebrow" }, text: "LOCAL FIXTURE" }),
                    node("h1", { attrs: { id: "projects-heading" }, text: "Projects" }),
                    node("p", {
                        attrs: { class: "panel-note" },
                        text: "仅显示名称，不包含真实路径。",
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
                                class: project.id === selected.id
                                    ? "project-button is-current"
                                    : "project-button",
                                "data-action": "select-project",
                                "data-project-id": project.id,
                                "data-focus-key": `project-${project.id}`,
                                "aria-pressed": project.id === selected.id ? "true" : "false",
                            },
                            children: [
                                node("span", {
                                    attrs: { class: "project-name" },
                                    text: project.displayName,
                                }),
                                node("span", {
                                    attrs: { class: "project-status" },
                                    text: project.authorizationLabel,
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
                    "aria-label": "添加目录，需要 Core host",
                },
                text: "+ 添加目录",
            }),
            node("p", {
                attrs: { class: "host-boundary" },
                text: "目录授权与持久化等待 Action 10/12 的受信任 Core host。",
            }),
        ],
    });
}
function chatHeader(selected) {
    return node("header", {
        attrs: { class: "chat-header" },
        children: [
            node("div", {
                children: [
                    node("p", { attrs: { class: "eyebrow" }, text: "CHAT" }),
                    node("h2", { text: selected.displayName }),
                    node("p", {
                        attrs: { class: "session-label" },
                        text: selected.sessionLabel,
                    }),
                ],
            }),
            node("div", {
                attrs: { class: "header-actions" },
                children: [
                    node("span", {
                        attrs: {
                            class: `run-state state-${selected.runState}`,
                            role: "status",
                            "aria-label": `当前状态：${stateLabels[selected.runState]}`,
                        },
                        text: stateLabels[selected.runState],
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "request-new-session",
                            "data-focus-key": "new-session",
                            "aria-label": "新建会话，需要 Core host",
                        },
                        text: "新建会话",
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "request-reset-session",
                            "data-focus-key": "reset-session",
                            "aria-label": "重置会话，需要 Core host",
                        },
                        text: "重置",
                    }),
                ],
            }),
        ],
    });
}
function composer(selected) {
    const isActive = selected.runState === "running" ||
        selected.runState === "waiting-approval";
    const sendDisabled = isActive || selected.draft.trim().length === 0;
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
                            maxlength: "2000",
                            placeholder: "输入仅用于 fixture 视觉状态，不会成为路径或命令…",
                            "data-role": "task-input",
                            "data-focus-key": "task-input",
                            value: selected.draft,
                        },
                    }),
                    node("div", {
                        attrs: { class: "composer-actions" },
                        children: [
                            node("p", {
                                text: "不会执行模型、文件系统、cwd、命令或审批。",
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
                                            ...(isActive ? {} : { disabled: "" }),
                                            "aria-label": "停止当前任务，需要 Core host",
                                        },
                                        text: "停止",
                                    }),
                                    node("button", {
                                        attrs: {
                                            type: "submit",
                                            class: "primary-button",
                                            "data-focus-key": "send",
                                            ...(sendDisabled ? { disabled: "" } : {}),
                                            "aria-label": "发送任务，需要 Core host",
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
export function buildGuiView(state) {
    const selected = getSelectedProject(state);
    const timeline = selected.events.length === 0
        ? [
            node("div", {
                attrs: { class: "empty-state" },
                children: [
                    node("h3", { text: "还没有 fixture event" }),
                    node("p", {
                        text: "真实 session 与事件订阅等待 Action 10。",
                    }),
                ],
            }),
        ]
        : selected.events.map(eventCard);
    return node("div", {
        attrs: { class: "app-shell" },
        children: [
            projectsPanel(state, selected),
            node("main", {
                attrs: { class: "chat-panel" },
                children: [
                    chatHeader(selected),
                    ...(selected.notice
                        ? [
                            node("p", {
                                attrs: {
                                    class: "boundary-notice",
                                    role: "status",
                                    "aria-live": "polite",
                                },
                                text: selected.notice,
                            }),
                        ]
                        : []),
                    node("section", {
                        attrs: {
                            class: "timeline",
                            "aria-label": "Fixture event timeline",
                            role: "log",
                            "aria-live": "polite",
                        },
                        children: timeline,
                    }),
                    composer(selected),
                ],
            }),
        ],
    });
}
function escapeHtml(value) {
    return value.replace(/[&<>"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
    })[character]);
}
/**
 * Deterministic test serializer. Runtime mounting uses textContent and never
 * parses this string or any fixture/user text as HTML.
 */
export function serializeGuiViewForTest(view) {
    const attributes = Object.entries(view.attrs ?? {})
        .map(([key, value]) => value === "" ? ` ${key}` : ` ${key}="${escapeHtml(value)}"`)
        .join("");
    const text = view.text === undefined ? "" : escapeHtml(view.text);
    const children = (view.children ?? [])
        .map(serializeGuiViewForTest)
        .join("");
    return `<${view.tag}${attributes}>${text}${children}</${view.tag}>`;
}
