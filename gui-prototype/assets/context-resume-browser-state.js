import { validateGuiContextResumeIdentifier, validateGuiContextResumeProject, validateGuiRecoveryCandidate, } from "./context-resume-browser-contract.js";
export function bindGuiContextResumeBrowserState(state, project) {
    if (project === undefined)
        return undefined;
    const binding = validateGuiContextResumeProject(project);
    if (state?.project.projectId === binding.projectId &&
        state.project.grantId === binding.grantId) {
        return state;
    }
    return {
        project: binding,
        generation: 0,
        status: "idle",
        candidates: [],
        instruction: "",
    };
}
export function beginGuiContextResumeOperation(state, status) {
    const generation = state.generation >= Number.MAX_SAFE_INTEGER
        ? 0
        : state.generation + 1;
    const next = {
        ...state,
        project: { ...state.project },
        candidates: state.candidates.map((candidate) => ({
            ...candidate,
        })),
        generation,
        status,
        error: undefined,
        notice: undefined,
    };
    return {
        state: next,
        token: {
            ...next.project,
            generation,
            status,
        },
    };
}
export function applyGuiContextResumeLoad(state, token, settings, candidates) {
    if (!matches(state, token, "loading"))
        return state;
    const trusted = candidates.map((candidate) => validateGuiRecoveryCandidate(candidate));
    if (trusted.some((candidate) => candidate.projectId !== state.project.projectId)) {
        return failCurrent(state, "恢复候选与当前项目绑定不匹配。");
    }
    return {
        ...state,
        status: "ready",
        settings: structuredClone(settings),
        candidates: trusted,
        selectedCandidateId: trusted.some((candidate) => candidate.candidateId === state.selectedCandidateId)
            ? state.selectedCandidateId
            : undefined,
        instruction: trusted.some((candidate) => candidate.candidateId === state.selectedCandidateId)
            ? state.instruction
            : "",
        error: undefined,
    };
}
export function applyGuiContextResumeSettings(state, token, settings) {
    if (!matches(state, token, "updating"))
        return state;
    return {
        ...state,
        status: "ready",
        settings: structuredClone(settings),
        error: undefined,
        notice: "Core 设置已原子更新。",
    };
}
export function applyGuiContextResumeCompleted(state, token, candidateId, runId) {
    if (!matches(state, token, "resuming"))
        return state;
    const trustedCandidateId = validateGuiContextResumeIdentifier(candidateId);
    const trustedRunId = validateGuiContextResumeIdentifier(runId);
    return {
        ...state,
        status: "ready",
        candidates: state.candidates.filter((candidate) => candidate.candidateId !== trustedCandidateId),
        selectedCandidateId: undefined,
        instruction: "",
        error: undefined,
        notice: `恢复已创建新 run ${shortId(trustedRunId)}；旧工具调用和审批未重放。`,
    };
}
export function applyGuiContextSessionDeleted(state, token, sessionId) {
    if (!matches(state, token, "deleting"))
        return state;
    const trusted = validateGuiContextResumeIdentifier(sessionId);
    return {
        ...state,
        status: "ready",
        candidates: state.candidates.filter((candidate) => candidate.sessionId !== trusted),
        selectedCandidateId: undefined,
        instruction: "",
        error: undefined,
        notice: `Session ${shortId(trusted)} 的 Core checkpoint 已删除。`,
    };
}
export function failGuiContextResumeOperation(state, token, message) {
    if (!matches(state, token))
        return state;
    return failCurrent(state, message);
}
export function selectGuiRecoveryCandidate(state, candidateId) {
    if (isGuiContextResumeBusy(state))
        return state;
    const candidate = state.candidates.find((item) => item.candidateId === candidateId);
    if (!candidate) {
        return failCurrent(state, "恢复候选已失效，请刷新。");
    }
    return {
        ...state,
        status: "ready",
        selectedCandidateId: candidate.candidateId,
        instruction: "",
        error: undefined,
        notice: undefined,
    };
}
export function updateGuiRecoveryInstruction(state, value) {
    if (isGuiContextResumeBusy(state) ||
        state.selectedCandidateId === undefined) {
        return state;
    }
    return {
        ...state,
        instruction: value.slice(0, 65_536),
        error: undefined,
        notice: undefined,
    };
}
export function selectedGuiRecoveryCandidate(state) {
    return state.candidates.find((candidate) => candidate.candidateId === state.selectedCandidateId);
}
export function isGuiContextResumeBusy(state) {
    return ["loading", "resuming", "deleting", "updating"].includes(state.status);
}
function matches(state, token, status) {
    return (state.project.projectId === token.projectId &&
        state.project.grantId === token.grantId &&
        state.generation === token.generation &&
        state.status === token.status &&
        (status === undefined || state.status === status));
}
function failCurrent(state, message) {
    return {
        ...state,
        status: "error",
        error: message.slice(0, 1_000),
        notice: undefined,
    };
}
function shortId(value) {
    return value.length <= 16
        ? value
        : `${value.slice(0, 8)}…${value.slice(-6)}`;
}
