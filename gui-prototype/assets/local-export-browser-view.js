import { isGuiLocalExportBusy, } from "./local-export-browser-state.js";
export function renderGuiLocalExportPanel(state) {
    const busy = isGuiLocalExportBusy(state);
    const projection = state.projection;
    return node("section", {
        attrs: {
            class: "local-export-panel",
            "aria-labelledby": "local-export-heading",
            "data-path-visible": "false",
            "data-content-visible": "false",
            "data-export-authority": "host",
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
                                text: "LOCAL ONLY",
                            }),
                            node("h2", {
                                attrs: { id: "local-export-heading" },
                                text: "Secure Session Export",
                            }),
                        ],
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "replay-browser-boundary", role: "note" },
                text: "Core 仅导出当前终态 run 的 request/response，并先做敏感信息清理。原生选择器路径、正文和 grant 不会进入 renderer；写入前必须再次确认。",
            }),
            ...(state.error
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-error", role: "alert" },
                        text: state.error,
                    }),
                ]
                : []),
            ...(state.notice
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status", role: "status" },
                        text: state.notice,
                    }),
                ]
                : []),
            ...(!projection
                ? [
                    node("div", {
                        attrs: { class: "display-preference-group" },
                        children: [
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: state.format === "markdown"
                                        ? "display-choice is-current"
                                        : "display-choice",
                                    "data-action": "local-export-format",
                                    "data-export-format": "markdown",
                                    "aria-pressed": state.format === "markdown" ? "true" : "false",
                                    ...(busy ? { disabled: "" } : {}),
                                },
                                text: "Markdown",
                            }),
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: state.format === "json"
                                        ? "display-choice is-current"
                                        : "display-choice",
                                    "data-action": "local-export-format",
                                    "data-export-format": "json",
                                    "aria-pressed": state.format === "json" ? "true" : "false",
                                    ...(busy ? { disabled: "" } : {}),
                                },
                                text: "JSON",
                            }),
                        ],
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "local-export-prepare",
                            "data-focus-key": "local-export-prepare",
                            ...(busy ? { disabled: "" } : {}),
                        },
                        text: busy ? "正在打开原生选择器…" : "选择本地文件",
                    }),
                ]
                : [
                    node("p", {
                        attrs: { class: "replay-catalog-meta" },
                        text: `${projection.format} · ${projection.byteLength} B · ${projection.messageCount} messages · ${projection.totalRedactions} redactions · ${projection.destinationState}`,
                    }),
                    ...(state.status === "awaiting_confirmation"
                        ? [
                            node("label", {
                                attrs: { class: "local-export-confirmation" },
                                children: [
                                    node("input", {
                                        attrs: {
                                            type: "checkbox",
                                            "data-role": "local-export-sensitive-confirmation",
                                            ...(state.sensitiveContentConfirmed
                                                ? { checked: "" }
                                                : {}),
                                        },
                                    }),
                                    node("span", {
                                        text: "我确认已了解：规则化清理不能证明移除了所有自然语言敏感信息。",
                                    }),
                                ],
                            }),
                            node("div", {
                                attrs: { class: "display-preference-group" },
                                children: [
                                    node("button", {
                                        attrs: {
                                            type: "button",
                                            class: "primary-button",
                                            "data-action": "local-export-confirm",
                                            ...(state.sensitiveContentConfirmed
                                                ? {}
                                                : { disabled: "" }),
                                        },
                                        text: projection.overwriteRequired
                                            ? "确认覆盖并写入"
                                            : "确认写入",
                                    }),
                                    node("button", {
                                        attrs: {
                                            type: "button",
                                            class: "secondary-button",
                                            "data-action": "local-export-deny",
                                        },
                                        text: "取消导出",
                                    }),
                                ],
                            }),
                        ]
                        : [
                            node("button", {
                                attrs: {
                                    type: "button",
                                    class: "secondary-button",
                                    "data-action": "local-export-reset",
                                },
                                text: "准备另一次导出",
                            }),
                        ]),
                ]),
        ],
    });
}
function node(tag, options = {}) {
    return { tag, ...options };
}
