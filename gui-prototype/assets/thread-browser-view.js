function node(tag, options = {}) {
    return { tag, ...options };
}
export function renderGuiThreadCatalog(state, managementDisabled = false) {
    const disabled = managementDisabled || Boolean(state?.busy);
    return node("section", {
        attrs: {
            class: "project-threads",
            "aria-label": "Persistent Threads",
        },
        children: [
            node("div", {
                attrs: { class: "project-threads-heading" },
                children: [
                    node("h2", { text: "Threads" }),
                    node("span", {
                        text: `${state?.catalog.length ?? 0}${state?.catalogTruncated ? "+" : ""}/100`,
                    }),
                ],
            }),
            node("button", {
                attrs: {
                    type: "button",
                    class: "secondary-button thread-create-button",
                    "data-action": "thread-create",
                    "data-focus-key": "thread-create",
                    ...(disabled ? { disabled: "" } : {}),
                },
                text: "+ 新建 Thread",
            }),
            ...(state?.error
                ? [node("p", { attrs: { class: "inline-error" }, text: state.error })]
                : []),
            node("ul", {
                attrs: { class: "thread-list" },
                children: state && state.catalog.length > 0
                    ? state.catalog.map((thread) => node("li", {
                        children: [
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: state.selected?.threadId === thread.threadId
                                        ? "thread-button is-current"
                                        : "thread-button",
                                    "data-action": "thread-open",
                                    "data-thread-id": thread.threadId,
                                    "aria-pressed": state.selected?.threadId === thread.threadId
                                        ? "true"
                                        : "false",
                                    ...(disabled ? { disabled: "" } : {}),
                                },
                                children: [
                                    node("span", { text: thread.title }),
                                    node("span", {
                                        attrs: { class: "thread-meta" },
                                        text: `${thread.messageCount} 条 · ${thread.runCount} run`,
                                    }),
                                ],
                            }),
                        ],
                    }))
                    : [
                        node("li", {
                            attrs: { class: "thread-list-empty" },
                            text: state?.busy
                                ? "正在加载 Thread…"
                                : "当前项目还没有 Thread。",
                        }),
                    ],
            }),
            ...(state?.catalogTruncated
                ? [node("p", { attrs: { class: "thread-meta" }, text: "目录已按安全上限截断。" })]
                : []),
        ],
    });
}
export function renderGuiThreadHistory(state) {
    const selected = state?.selected;
    return node("section", {
        attrs: {
            class: "thread-history-panel",
            "aria-label": "Selected Thread history",
        },
        children: selected
            ? [
                node("div", {
                    attrs: { class: "thread-history-heading" },
                    children: [
                        node("p", { attrs: { class: "eyebrow" }, text: "SAFE HISTORY" }),
                        node("p", {
                            attrs: { class: "thread-meta" },
                            text: `${selected.messageCount} 条消息 · ${selected.runCount} 次 run`,
                        }),
                    ],
                }),
                ...(selected.historyTruncated
                    ? [node("p", { text: "较早或过长历史已按 renderer 安全上限截断。" })]
                    : []),
                node("div", {
                    attrs: {
                        class: "thread-history",
                        "data-render-key": `thread-${selected.threadId}`,
                    },
                    children: selected.messages.length > 0
                        ? selected.messages.map((message) => node("article", {
                            attrs: { class: `chat-card ${message.role}` },
                            children: [
                                node("p", {
                                    attrs: { class: "chat-role" },
                                    text: message.role === "user" ? "You" : "Assistant",
                                }),
                                node("p", { text: message.content }),
                                node("p", {
                                    attrs: { class: "thread-meta" },
                                    text: `${message.createdAt}${message.redacted ? " · 已脱敏" : ""}${message.truncated ? " · 已截断" : ""}`,
                                }),
                            ],
                        }))
                        : [node("p", { attrs: { class: "thread-history-empty" }, text: "这个 Thread 还没有已完成的安全历史。" })],
                }),
                node("p", {
                    attrs: { class: "thread-history-boundary" },
                    text: "仅展示 Host 固定、限长、脱敏的 user/assistant 历史；继续输入会创建新的 AgentSession/Run，并重新校验 workspace、grant、权限和审批，不会恢复 provider state、旧工具调用或旧授权。",
                }),
            ]
            : [
                node("div", {
                    attrs: { class: "thread-history-empty" },
                    children: [
                        node("h3", { text: "从左侧选择 Thread" }),
                        node("p", { text: "历史内容只在中央显示；Thread 目录与新建入口保留在项目下。" }),
                    ],
                }),
            ],
    });
}
