import { GUI_LOCAL_EXPORT_LIMITS, GUI_LOCAL_EXPORT_SCHEMA_VERSION, GuiLocalExportContractError, decodeGuiLocalExportResponseJson, } from "./local-export-contract.js";
export const GUI_LOCAL_EXPORT_ENDPOINT = "/api/local-export";
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
export class GuiLocalExportTransportError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "GuiLocalExportTransportError";
    }
}
export class HttpGuiLocalExportTransport {
    desktopExecutor;
    constructor(desktopExecutor) {
        this.desktopExecutor = desktopExecutor;
    }
    prepare(binding, format, signal) {
        const trusted = validateBinding(binding);
        if (format !== "markdown" && format !== "json") {
            throw invalidRequest();
        }
        return this.execute({
            schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
            requestId: newRequestId(),
            command: "prepare_session_export",
            ...trusted,
            format,
        }, signal);
    }
    confirm(binding, projection, decision, options, signal) {
        const trusted = validateBinding(binding);
        if (projection.projectId !== trusted.projectId ||
            projection.sessionId !== trusted.sessionId ||
            projection.runId !== trusted.runId ||
            projection.status !== "approval_required" ||
            (decision === "approve" &&
                options.sensitiveContentConfirmed !== true) ||
            (decision === "deny" &&
                (options.sensitiveContentConfirmed !== false ||
                    options.overwrite !== false))) {
            throw invalidRequest();
        }
        return this.execute({
            schemaVersion: GUI_LOCAL_EXPORT_SCHEMA_VERSION,
            requestId: newRequestId(),
            command: "confirm_session_export",
            ...trusted,
            intentId: projection.intentId,
            exportDigest: projection.exportDigest,
            decision,
            overwrite: options.overwrite,
            sensitiveContentConfirmed: options.sensitiveContentConfirmed,
        }, signal);
    }
    async execute(command, signal) {
        const response = await this.post(command, signal);
        if (!response.ok) {
            throw new GuiLocalExportTransportError(response.error.code, response.error.message);
        }
        const projection = response.data.projection;
        if (projection.projectId !== command.projectId ||
            projection.sessionId !== command.sessionId ||
            projection.runId !== command.runId) {
            throw invalidResponse();
        }
        return projection;
    }
    async post(command, signal) {
        let text;
        if (this.desktopExecutor !== undefined) {
            if (signal?.aborted)
                throw unavailable();
            try {
                text = JSON.stringify(await this.desktopExecutor(command));
            }
            catch {
                throw unavailable();
            }
        }
        else {
            let response;
            try {
                response = await fetch(GUI_LOCAL_EXPORT_ENDPOINT, {
                    method: "POST",
                    mode: "same-origin",
                    credentials: "same-origin",
                    redirect: "error",
                    cache: "no-store",
                    headers: {
                        "Content-Type": "application/json",
                        Accept: "application/json",
                    },
                    body: JSON.stringify(command),
                    signal,
                });
            }
            catch {
                throw unavailable();
            }
            if (!response.ok ||
                !response.headers
                    .get("content-type")
                    ?.toLowerCase()
                    .startsWith("application/json")) {
                throw unavailable();
            }
            try {
                text = await readBoundedUtf8Response(response, GUI_LOCAL_EXPORT_LIMITS.maxEnvelopeBytes);
            }
            catch {
                throw invalidResponse();
            }
        }
        if (new TextEncoder().encode(text).byteLength >
            GUI_LOCAL_EXPORT_LIMITS.maxEnvelopeBytes) {
            throw invalidResponse();
        }
        try {
            return decodeGuiLocalExportResponseJson(text, command.requestId);
        }
        catch (error) {
            if (error instanceof GuiLocalExportContractError) {
                throw invalidResponse();
            }
            throw invalidResponse();
        }
    }
}
async function readBoundedUtf8Response(response, maxBytes) {
    const declared = response.headers.get("content-length");
    if (declared !== null) {
        const bytes = Number(declared);
        if (!Number.isSafeInteger(bytes) ||
            bytes < 0 ||
            bytes > maxBytes) {
            throw new Error("Invalid local export response length.");
        }
    }
    if (response.body === null) {
        throw new Error("Missing local export response body.");
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (true) {
            const next = await reader.read();
            if (next.done)
                break;
            total += next.value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new Error("Local export response exceeds limit.");
            }
            chunks.push(next.value);
        }
    }
    finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return UTF8_DECODER.decode(bytes);
}
function validateBinding(value) {
    return {
        projectId: identifier(value.projectId),
        grantId: identifier(value.grantId),
        sessionId: identifier(value.sessionId),
        runId: identifier(value.runId),
    };
}
function identifier(value) {
    if (typeof value !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value)) {
        throw invalidRequest();
    }
    return value;
}
function newRequestId() {
    return `local-export-${crypto.randomUUID()}`;
}
function invalidRequest() {
    return new GuiLocalExportTransportError("EXPORT_INVALID_REQUEST", "本地导出请求或确认绑定无效。");
}
function invalidResponse() {
    return new GuiLocalExportTransportError("INVALID_RESPONSE", "本地导出 Host 响应未通过严格校验。");
}
function unavailable() {
    return new GuiLocalExportTransportError("HOST_UNAVAILABLE", "本地安全导出 Host 不可用。");
}
