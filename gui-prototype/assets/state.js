import { GUI_FIXTURE_CONTRACT_VERSION, } from "./contract.js";
import { decodeFixtureEvent, decodeFixtureSnapshot } from "./decode.js";
function invalidEvent(sequence, insertionIndex, reason) {
    return {
        schemaVersion: GUI_FIXTURE_CONTRACT_VERSION,
        id: `invalid-${sequence}-${insertionIndex}`,
        sequence,
        type: "error",
        title: "无法显示 fixture event",
        message: reason,
        evidenceLabel: "事件已安全忽略",
    };
}
function normalizeEvents(project) {
    const normalized = project.events.map((raw, index) => {
        const decoded = decodeFixtureEvent(raw);
        if (decoded.ok) {
            return decoded.event;
        }
        const rawSequence = typeof raw === "object" &&
            raw !== null &&
            "sequence" in raw &&
            Number.isSafeInteger(raw.sequence) &&
            raw.sequence >= 0
            ? raw.sequence
            : index;
        return invalidEvent(rawSequence, index, decoded.reason);
    });
    return normalized
        .map((event, insertionIndex) => ({ event, insertionIndex }))
        .sort((left, right) => left.event.sequence - right.event.sequence ||
        left.insertionIndex - right.insertionIndex)
        .map(({ event }) => event);
}
export function createGuiAppState(snapshotInput) {
    const snapshot = decodeFixtureSnapshot(snapshotInput);
    const projects = snapshot.projects.map((fixture) => ({
        ...fixture.project,
        sessionLabel: fixture.sessionLabel,
        runState: fixture.runState,
        events: normalizeEvents(fixture),
        draft: "",
    }));
    const selectedProjectId = projects.some((project) => project.id === snapshot.selectedProjectId)
        ? snapshot.selectedProjectId
        : projects[0].id;
    return { selectedProjectId, projects };
}
export function reduceGuiState(state, action) {
    if (action.type === "select-project") {
        return state.projects.some((project) => project.id === action.projectId)
            ? { ...state, selectedProjectId: action.projectId }
            : state;
    }
    const projects = state.projects.map((project) => {
        if (project.id !== state.selectedProjectId) {
            return project;
        }
        if (action.type === "set-draft") {
            return { ...project, draft: action.value };
        }
        const labels = {
            "request-add-directory": "需要 Core host：G1A 未打开目录选择器，也没有添加项目。",
            "request-send": "需要 Core host：输入仅保留在当前项目的本地视觉状态，未提交 session。",
            "request-stop": "需要 Core host：没有发送取消请求，fixture 运行状态保持不变。",
            "request-new-session": "需要 Core host：没有创建 session，也没有伪造 session id。",
            "request-reset-session": "需要 Core host：没有重置 session，fixture 事件与证据保持不变。",
        };
        return { ...project, notice: labels[action.type] };
    });
    return { ...state, projects };
}
export function getSelectedProject(state) {
    return (state.projects.find((project) => project.id === state.selectedProjectId) ?? state.projects[0]);
}
