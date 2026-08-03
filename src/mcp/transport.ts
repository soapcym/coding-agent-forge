import { byteLength, type McpFailureCategory, type McpTransportKind } from "./contracts.js";

export interface McpTransportRequest {
  jsonrpc: "2.0";
  id: number;
  method: "initialize" | "tools/list" | "tools/call";
  params: unknown;
}

export interface McpTransportNotification {
  jsonrpc: "2.0";
  method: "notifications/initialized";
}

export interface McpTransport {
  readonly kind: McpTransportKind;
  open(options: { signal: AbortSignal }): Promise<void>;
  request(request: McpTransportRequest, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<unknown>;
  notify(notification: McpTransportNotification, options: { signal: AbortSignal }): Promise<void>;
  close(): Promise<void>;
}

export class McpTransportError extends Error {
  constructor(public readonly category: Extract<McpFailureCategory, "disabled" | "transport" | "cancelled" | "output_budget">) {
    super("MCP transport operation failed.");
    this.name = "McpTransportError";
  }
}

export type FixtureMcpHandler = (request: McpTransportRequest, signal: AbortSignal) => unknown | Promise<unknown>;

/** Deterministic in-process transport. It never starts a process or opens a socket. */
export class FixtureMcpTransport implements McpTransport {
  readonly kind = "fixture" as const;
  private opened = false;
  private closed = false;

  constructor(private readonly handler: FixtureMcpHandler) {}

  async open(options: { signal: AbortSignal }): Promise<void> {
    if (options.signal.aborted) throw new McpTransportError("cancelled");
    if (this.opened || this.closed) throw new McpTransportError("transport");
    this.opened = true;
  }

  async request(request: McpTransportRequest, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<unknown> {
    if (!this.opened || this.closed) throw new McpTransportError("transport");
    if (options.signal.aborted) throw new McpTransportError("cancelled");
    const response = await this.handler(structuredClone(request), options.signal);
    if (options.signal.aborted) throw new McpTransportError("cancelled");
    if (byteLength(response) > options.maxResponseBytes) throw new McpTransportError("output_budget");
    return structuredClone(response);
  }

  async notify(_notification: McpTransportNotification, options: { signal: AbortSignal }): Promise<void> {
    if (!this.opened || this.closed) throw new McpTransportError("transport");
    if (options.signal.aborted) throw new McpTransportError("cancelled");
  }

  async close(): Promise<void> { this.closed = true; this.opened = false; }
}

export interface TrustedLocalStdioPort {
  open(options: { signal: AbortSignal }): Promise<void>;
  request(request: McpTransportRequest, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<unknown>;
  notify(notification: McpTransportNotification, options: { signal: AbortSignal }): Promise<void>;
  close(): Promise<void>;
}

export interface TrustedLocalStdioAuthorization {
  approved: true;
  sessionRef: string;
  runRef: string;
  expiresAt: string;
}

/**
 * Host-only stdio seam. Disabled unless an already trusted, explicitly
 * configured port is injected. This module imports no child_process API,
 * accepts no command/path/env, and performs no discovery or installation.
 */
export class ControlledLocalStdioTransport implements McpTransport {
  readonly kind = "local_stdio" as const;

  constructor(private readonly options: {
    enabled: boolean;
    trustedPort?: TrustedLocalStdioPort;
    binding?: { sessionRef: string; runRef: string; freshOnly: boolean };
    authorization?: TrustedLocalStdioAuthorization;
    now?: () => Date;
  }) {}

  async open(options: { signal: AbortSignal }): Promise<void> {
    const port = this.port();
    if (options.signal.aborted) throw new McpTransportError("cancelled");
    try { await port.open(options); } catch (error) { throw classify(error); }
  }

  async request(request: McpTransportRequest, options: { signal: AbortSignal; maxResponseBytes: number }): Promise<unknown> {
    const port = this.port();
    if (options.signal.aborted) throw new McpTransportError("cancelled");
    try {
      const response = await port.request(structuredClone(request), options);
      if (byteLength(response) > options.maxResponseBytes) throw new McpTransportError("output_budget");
      return structuredClone(response);
    } catch (error) { throw classify(error); }
  }

  async notify(notification: McpTransportNotification, options: { signal: AbortSignal }): Promise<void> {
    try { await this.port().notify(structuredClone(notification), options); } catch (error) { throw classify(error); }
  }

  async close(): Promise<void> {
    if (!this.options.enabled || !this.options.trustedPort) return;
    try { await this.options.trustedPort.close(); } catch { /* teardown is best effort and authority-free */ }
  }

  private port(): TrustedLocalStdioPort {
    const binding = this.options.binding;
    const authorization = this.options.authorization;
    if (!this.options.enabled || !this.options.trustedPort || !binding || !authorization || binding.freshOnly ||
      authorization.approved !== true || authorization.sessionRef !== binding.sessionRef || authorization.runRef !== binding.runRef ||
      !Number.isFinite(Date.parse(authorization.expiresAt)) || Date.parse(authorization.expiresAt) <= (this.options.now ?? (() => new Date()))().getTime()) {
      throw new McpTransportError("disabled");
    }
    return this.options.trustedPort;
  }
}

function classify(error: unknown): McpTransportError {
  if (error instanceof McpTransportError) return error;
  return new McpTransportError("transport");
}
