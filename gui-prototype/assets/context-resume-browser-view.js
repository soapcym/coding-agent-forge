import { isGuiContextResumeBusy, selectedGuiRecoveryCandidate, } from "./context-resume-browser-state.js";
export function renderGuiContextResumePanel(state, savedSessions = []) {
    const busy = isGuiContextResumeBusy(state);
    return node("section", {
        attrs: {
            class: "context-resume-panel",
            "aria-labelledby": "context-resume-heading",
            "data-context-authority": "core",
            "data-restores-provider-state": "false",
            "data-restores-approvals": "false",
            "data-replays-tool-calls": "false",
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
                                text: "CORE STATE",
                            }),
                            node("h2", {
                                attrs: { id: "context-resume-heading" },
                                text: "Context & Resume",
                            }),
                        ],
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "context-refresh",
                            "data-focus-key": "context-refresh",
                            ...(busy ? { disabled: "" } : {}),
                        },
                        text: state.settings ? "刷新状态" : "加载状态",
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "replay-browser-boundary", role: "note" },
                text: "设置与 checkpoint 由 Core 持有。恢复必须精确绑定、重新校验当前 grant、提供新指令并再次确认；始终创建新 run 和新审批。",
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
            ...(state.status === "loading"
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status", role: "status" },
                        text: "正在读取 Core 设置与恢复候选…",
                    }),
                ]
                : []),
            ...(state.settings
                ? [renderSettings(state.settings, busy)]
                : []),
            ...(state.settings
                ? [
                    renderCandidates(state, busy),
                    renderSavedSessionDeletion(savedSessions, busy),
                ]
                : state.status === "idle"
                    ? [
                        node("p", {
                            attrs: { class: "replay-browser-status" },
                            text: "默认不读取持久任务文本；候选列表仅包含 opaque binding 和安全要求。",
                        }),
                    ]
                    : []),
        ],
    });
}
function renderSavedSessionDeletion(sessions, busy) {
    return node("section", {
        attrs: {
            class: "context-candidates",
            "aria-label": "Core saved session deletion",
        },
        children: [
            node("h3", { text: "Saved session deletion" }),
            node("p", {
                attrs: { class: "replay-browser-boundary" },
                text: "删除是独立 Core mutation，需再次确认；不会清理 renderer 显示偏好。先加载上方 Read-only Replay 列表以取得可审查的 opaque session binding。",
            }),
            ...(sessions.length === 0
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status" },
                        text: "尚未加载可删除的 session metadata。",
                    }),
                ]
                : [
                    node("ul", {
                        attrs: { class: "replay-catalog-list" },
                        children: sessions.map((session) => node("li", {
                            attrs: { class: "replay-catalog-item" },
                            children: [
                                node("p", {
                                    attrs: { class: "replay-catalog-title" },
                                    text: `Session ${shortId(session.binding.sessionId)}`,
                                }),
                                node("p", {
                                    attrs: { class: "replay-catalog-meta" },
                                    text: `${session.createdAt} · ${session.historyStatus} · ${session.availableCheckpointCount} checkpoint`,
                                }),
                                node("button", {
                                    attrs: {
                                        type: "button",
                                        class: "secondary-button",
                                        "data-action": "context-delete-saved-session",
                                        "data-context-session-id": session.binding.sessionId,
                                        "data-focus-key": `context-delete-saved-${session.binding.sessionId}`,
                                        ...(busy ? { disabled: "" } : {}),
                                    },
                                    text: "删除保存的 session",
                                }),
                            ],
                        })),
                    }),
                ]),
        ],
    });
}
function renderSettings(snapshot, busy) {
    const values = snapshot.settings.values;
    const disabled = busy || !snapshot.writable;
    return node("section", {
        attrs: {
            class: "context-settings",
            "aria-label": "Core shared settings",
            "data-settings-revision": String(snapshot.settings.revision),
        },
        children: [
            node("h3", { text: "Shared Core settings" }),
            node("p", {
                attrs: { class: "replay-catalog-meta" },
                text: `revision ${snapshot.settings.revision} · ${snapshot.issue} · ${snapshot.writable ? "可写" : "只读"}`,
            }),
            settingChoices("Context messages", "contextMaxMessages", values.contextMaxMessages, [32, 64, 128], disabled, (value) => String(value)),
            settingChoices("Context bytes", "contextMaxBytes", values.contextMaxBytes, [64 * 1024, 128 * 1024, 256 * 1024], disabled, (value) => `${value / 1024} KiB`),
            node("div", {
                attrs: { class: "display-preference-group" },
                children: [
                    node("h3", { text: "Terminal checkpoint" }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: values.checkpointOnTerminal
                                ? "display-choice is-current"
                                : "display-choice",
                            "data-action": "context-toggle-terminal-checkpoint",
                            "data-context-setting-value": values.checkpointOnTerminal
                                ? "false"
                                : "true",
                            "data-focus-key": "context-terminal-checkpoint",
                            "aria-pressed": values.checkpointOnTerminal
                                ? "true"
                                : "false",
                            ...(disabled ? { disabled: "" } : {}),
                        },
                        text: values.checkpointOnTerminal
                            ? "终态自动保存：开"
                            : "终态自动保存：关",
                    }),
                ],
            }),
            node("p", {
                attrs: { class: "display-preferences-boundary" },
                text: "这些业务设置不能扩大工具、审批、protected path、provider 或 workspace 权限。",
            }),
        ],
    });
}
function settingChoices(label, key, current, values, disabled, format) {
    return node("section", {
        attrs: {
            class: "display-preference-group",
            "aria-label": label,
        },
        children: [
            node("h3", { text: `${label}: ${format(current)}` }),
            node("div", {
                attrs: { class: "display-preference-choices" },
                children: values.map((value) => node("button", {
                    attrs: {
                        type: "button",
                        class: value === current
                            ? "display-choice is-current"
                            : "display-choice",
                        "data-action": "context-update-setting",
                        "data-context-setting-key": key,
                        "data-context-setting-value": String(value),
                        "data-focus-key": `context-${key}-${value}`,
                        "aria-pressed": value === current ? "true" : "false",
                        ...(disabled || value === current
                            ? { disabled: "" }
                            : {}),
                    },
                    text: format(value),
                })),
            }),
        ],
    });
}
function renderCandidates(state, busy) {
    const selected = selectedGuiRecoveryCandidate(state);
    return node("section", {
        attrs: {
            class: "context-candidates",
            "aria-label": "Blocked recovery candidates",
        },
        children: [
            node("h3", { text: "Recovery candidates" }),
            ...(state.candidates.length === 0
                ? [
                    node("p", {
                        attrs: { class: "replay-browser-status" },
                        text: "当前项目没有可确认的 crash recovery candidate。",
                    }),
                ]
                : [
                    node("ul", {
                        attrs: { class: "replay-catalog-list" },
                        children: state.candidates.map((candidate) => renderCandidate(candidate, selected, busy)),
                    }),
                ]),
            ...(selected
                ? [renderResumeIntent(selected, state.instruction, busy)]
                : []),
        ],
    });
}
function renderCandidate(candidate, selected, busy) {
    const isSelected = selected?.candidateId === candidate.candidateId;
    return node("li", {
        attrs: {
            class: "replay-catalog-item",
            "data-recovery-state": "blocked",
        },
        children: [
            node("p", {
                attrs: { class: "replay-catalog-title" },
                text: `Session ${shortId(candidate.sessionId)}`,
            }),
            node("p", {
                attrs: { class: "replay-catalog-meta" },
                text: `${candidate.createdAt} · source ${shortId(candidate.sourceRunId)} · blocked`,
            }),
            node("p", {
                attrs: { class: "replay-catalog-meta" },
                text: "new run · fresh instruction · fresh approval · current workspace/grant validation",
            }),
            node("div", {
                attrs: { class: "display-preference-choices" },
                children: [
                    node("button", {
                        attrs: {
                            type: "button",
                            class: isSelected
                                ? "display-choice is-current"
                                : "secondary-button",
                            "data-action": "context-select-candidate",
                            "data-context-candidate-id": candidate.candidateId,
                            "data-focus-key": `context-candidate-${candidate.candidateId}`,
                            "aria-pressed": isSelected ? "true" : "false",
                            ...(busy ? { disabled: "" } : {}),
                        },
                        text: isSelected ? "已选择" : "准备恢复",
                    }),
                    node("button", {
                        attrs: {
                            type: "button",
                            class: "secondary-button",
                            "data-action": "context-delete-session",
                            "data-context-candidate-id": candidate.candidateId,
                            "data-focus-key": `context-delete-${candidate.candidateId}`,
                            ...(busy ? { disabled: "" } : {}),
                        },
                        text: "删除 session",
                    }),
                ],
            }),
        ],
    });
}
function renderResumeIntent(candidate, instruction, busy) {
    return node("section", {
        attrs: {
            class: "replay-recovery-boundary",
            "aria-label": "Explicit resume intent",
        },
        children: [
            node("h3", { text: "明确恢复意图" }),
            node("p", {
                attrs: { class: "replay-sensitive-warning", role: "note" },
                text: "Checkpoint 可能包含敏感任务文本。Prior side effects 状态未知；恢复不会重放工具、provider state、grant 或旧审批。",
            }),
            node("label", {
                attrs: { for: "context-resume-instruction" },
                text: "新的恢复指令",
            }),
            node("textarea", {
                attrs: {
                    id: "context-resume-instruction",
                    "data-role": "context-resume-instruction",
                    "data-focus-key": "context-resume-instruction",
                    maxlength: "65536",
                    rows: "4",
                    value: instruction,
                    placeholder: "说明现在要做什么；Core 会先要求重新读取和校验当前状态。",
                    ...(busy ? { disabled: "" } : {}),
                },
            }),
            node("button", {
                attrs: {
                    type: "button",
                    class: "primary-button",
                    "data-action": "context-confirm-resume",
                    "data-context-candidate-id": candidate.candidateId,
                    "data-focus-key": "context-confirm-resume",
                    ...(busy || instruction.trim().length === 0
                        ? { disabled: "" }
                        : {}),
                },
                text: "确认创建新的恢复 run",
            }),
        ],
    });
}
function shortId(value) {
    return value.length <= 16
        ? value
        : `${value.slice(0, 8)}…${value.slice(-6)}`;
}
function node(tag, options = {}) {
    return { tag, ...options };
}
