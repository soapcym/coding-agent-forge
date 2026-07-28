import { GUI_FIXTURE_CONTRACT_VERSION, } from "./contract.js";
const snapshot = {
    contractVersion: GUI_FIXTURE_CONTRACT_VERSION,
    selectedProjectId: "project-alpha",
    projects: [
        {
            project: {
                id: "project-alpha",
                displayName: "Agent Harness Lab",
                authorizationLabel: "Fixture only",
            },
            sessionLabel: "Fixture session A",
            runState: "completed",
            events: [
                {
                    schemaVersion: 1,
                    id: "alpha-1",
                    sequence: 1,
                    type: "user",
                    text: "检查离线 fixture 的界面信息架构。",
                },
                {
                    schemaVersion: 1,
                    id: "alpha-2",
                    sequence: 2,
                    type: "status",
                    state: "running",
                    label: "Fixture 正在渲染（未调用 Core）",
                },
                {
                    schemaVersion: 1,
                    id: "alpha-3",
                    sequence: 3,
                    type: "tool",
                    toolLabel: "search_code",
                    status: "completed",
                    summary: "仅显示有界摘要；原始参数和输出不会进入 renderer。",
                },
                {
                    schemaVersion: 1,
                    id: "alpha-4",
                    sequence: 4,
                    type: "assistant",
                    text: "两栏 fixture 已完成渲染。真实结果等待受信任 Core host。",
                },
                {
                    schemaVersion: 1,
                    id: "alpha-5",
                    sequence: 5,
                    type: "status",
                    state: "completed",
                    label: "Fixture 终态：completed",
                },
            ],
        },
        {
            project: {
                id: "project-beta",
                displayName: "Safety Review",
                authorizationLabel: "Fixture only",
            },
            sessionLabel: "Fixture session B",
            runState: "waiting-approval",
            events: [
                {
                    schemaVersion: 1,
                    id: "beta-1",
                    sequence: 1,
                    type: "user",
                    text: "展示审批与错误的只读视觉状态。",
                },
                {
                    schemaVersion: 1,
                    id: "beta-2",
                    sequence: 2,
                    type: "approval",
                    title: "写入请求（fixture）",
                    summary: "没有工具参数、路径或可执行操作。",
                    hostRequirement: "需要 Core host",
                },
                {
                    schemaVersion: 1,
                    id: "beta-3",
                    sequence: 3,
                    type: "error",
                    title: "Core host 未连接",
                    message: "G1A 不会伪造审批、取消或 session 成功。",
                    evidenceLabel: "无真实 run 证据",
                },
            ],
        },
        {
            project: {
                id: "project-empty",
                displayName: "Empty Project",
                authorizationLabel: "Fixture only",
            },
            sessionLabel: "No fixture session",
            runState: "idle",
            events: [],
        },
    ],
};
export class LocalFixtureTransport {
    async load() {
        return snapshot;
    }
}
