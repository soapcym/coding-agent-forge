function node(tag, options = {}) {
    return { tag, ...options };
}
export function renderGuiThreadPanel(state) {
    return node("section", {
        attrs: { class: "thread-panel", "aria-label": "Persistent Threads" },
        children: [
            node("div", {
                attrs: { class: "thread-panel-heading" },
                children: [
                    node("div", {
                        children: [
                            node("p", { attrs: { class: "eyebrow" }, text: "PERSISTENT THREADS" }),
                            node("h3", { text: "历史对话" }),
                        ],
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "thread-create",
                            "data-focus-key": "thread-create",
                            ...(state?.busy ? { disabled: "" } : {}),
                        },
                        text: "+ 新建 Thread",
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "panel-note" },
                text: "仅展示 Host 固定、限长、脱敏的 user/assistant 历史；路径、tool IO、checkpoint、trajectory、provider state 与授权不会进入 renderer。",
            }),
            ...(state?.error
                ? [node("p", { attrs: { class: "inline-error" }, text: state.error })]
                : []),
            node("div", {
                attrs: { class: "thread-list" },
                children: state && state.catalog.length > 0
                    ? state.catalog.map((thread) => node("button", {
                        attrs: {
                            type: "button",
                            class: state.selected?.threadId === thread.threadId
                                ? "thread-button is-current"
                                : "thread-button",
                            "data-action": "thread-open",
                            "data-thread-id": thread.threadId,
                            "aria-pressed": state.selected?.threadId === thread.threadId ? "true" : "false",
                            ...(state.busy ? { disabled: "" } : {}),
                        },
                        children: [
                            node("span", { text: thread.title }),
                            node("span", {
                                attrs: { class: "thread-meta" },
                                text: `${thread.messageCount} 条消息 · ${thread.runCount} 次 run · ${thread.updatedAt.slice(0, 19)}`,
                            }),
                        ],
                    }))
                    : [
                        node("p", {
                            attrs: { class: "empty-state" },
                            text: state?.busy ? "正在加载 Thread…" : "当前项目还没有持久 Thread。",
                        }),
                    ],
            }),
            ...(state?.catalogTruncated
                ? [node("p", { text: "Thread 列表已按安全上限截断。" })]
                : []),
            ...(state?.selected
                ? [
                    node("div", {
                        attrs: { class: "thread-history", "data-render-key": `thread-${state.selected.threadId}` },
                        children: [
                            node("h3", { text: state.selected.title }),
                            ...(state.selected.historyTruncated
                                ? [node("p", { text: "较早或过长历史已按 renderer 安全上限截断。" })]
                                : []),
                            ...state.selected.messages.map((message) => node("article", {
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
                            })),
                            node("p", {
                                attrs: { class: "host-boundary" },
                                text: "继续输入会创建新的 AgentSession 与 Run，并重新校验 workspace、grant、权限和审批；不会恢复 provider state、旧工具调用或旧授权。",
                            }),
                        ],
                    }),
                ]
                : []),
        ],
    });
}
