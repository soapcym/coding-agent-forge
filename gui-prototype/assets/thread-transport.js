import { GUI_THREAD_SCHEMA_VERSION, decodeGuiThreadResponse, } from "./thread-contract.js";
export class GuiThreadTransportError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "GuiThreadTransportError";
    }
}
export class HttpGuiThreadTransport {
    desktopExecutor;
    constructor(desktopExecutor) {
        this.desktopExecutor = desktopExecutor;
    }
    async command(input) {
        const requestId = `thread-request-${crypto.randomUUID()}`;
        const command = {
            schemaVersion: GUI_THREAD_SCHEMA_VERSION,
            requestId,
            ...input,
        };
        let raw;
        try {
            if (this.desktopExecutor) {
                raw = await this.desktopExecutor(command);
            }
            else {
                const response = await fetch("/api/thread", {
                    method: "POST",
                    credentials: "same-origin",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify(command),
                });
                if (!response.ok)
                    throw new Error("Thread endpoint rejected request.");
                raw = await response.json();
            }
        }
        catch {
            throw new GuiThreadTransportError("HOST_UNAVAILABLE", "本地 Thread Host 不可用。");
        }
        let decoded;
        try {
            decoded = decodeGuiThreadResponse(raw);
        }
        catch {
            throw new GuiThreadTransportError("UNKNOWN_SCHEMA", "本地 Thread Host 返回了无效安全投影。");
        }
        if (decoded.requestId !== requestId) {
            throw new GuiThreadTransportError("INVALID_REQUEST", "Thread 响应与请求不匹配。");
        }
        if (!decoded.ok) {
            throw new GuiThreadTransportError(decoded.error.code, decoded.error.message);
        }
        if (!responseMatches(input, decoded.data)) {
            throw new GuiThreadTransportError("INVALID_REQUEST", "Thread 响应与命令目标不匹配。");
        }
        return decoded.data;
    }
}
function responseMatches(command, data) {
    if (data.projectId !== command.projectId)
        return false;
    switch (command.command) {
        case "list_threads":
            return data.kind === "thread_catalog";
        case "create_thread":
            return data.kind === "thread_created";
        case "open_thread":
            return data.kind === "thread_opened" && data.thread.threadId === command.threadId;
        case "continue_thread":
            return (data.kind === "thread_instruction_accepted" &&
                data.threadId === command.threadId);
    }
}
