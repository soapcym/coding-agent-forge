import { ControlledMcpClient } from "../mcp/client.js";
import { McpServerRegistry } from "../mcp/registry.js";
import { SkillCatalog, SkillRuntime } from "../skills/runtime.js";
import { expectedSkillSource, pluginReference, type DecodedPluginBundle } from "./contracts.js";

/**
 * Declarative-only bridge into Actions 27 and 28. It never imports code,
 * executes a script, opens a transport, registers an MCP tool, or grants a
 * capability. MCP connection remains a separate current-run Host action.
 */
export class PluginContributionBridge {
  private readonly active = new Map<string, { skillOwnerRef: string; serverIds: string[] }>();

  constructor(private readonly options: {
    skills: SkillCatalog;
    mcpServers: McpServerRegistry;
    mcpClient?: ControlledMcpClient;
    skillRuntime?: SkillRuntime;
  }) {}

  async activate(bundle: DecodedPluginBundle, signal?: AbortSignal): Promise<void> {
    const ownerRef = pluginReference(bundle);
    if (this.active.has(ownerRef)) throw new Error("PLUGIN_CONTRIBUTIONS_ACTIVE");
    checkCancelled(signal);
    const serverIds: string[] = [];
    let skillsContributed = false;
    try {
      await this.options.skills.contribute(
        ownerRef,
        bundle.contributions.skills,
        expectedSkillSource(bundle.source.type),
      );
      skillsContributed = true;
      checkCancelled(signal);
      for (const declaration of bundle.contributions.mcpServers) {
        this.options.mcpServers.declare(declaration);
        serverIds.push(declaration.serverId);
        checkCancelled(signal);
      }
      this.active.set(ownerRef, { skillOwnerRef: ownerRef, serverIds: [...serverIds] });
      this.options.skillRuntime?.invalidate();
    } catch (error) {
      for (const serverId of [...serverIds].reverse()) {
        try { this.options.mcpServers.undeclare(serverId); } catch { /* continue rollback */ }
      }
      if (skillsContributed) this.options.skills.revoke(ownerRef);
      this.options.skillRuntime?.invalidate();
      throw error;
    }
  }

  async deactivate(bundle: DecodedPluginBundle): Promise<void> {
    const ownerRef = pluginReference(bundle);
    const contribution = this.active.get(ownerRef);
    if (!contribution) {
      this.options.skills.revoke(ownerRef);
      this.options.skillRuntime?.invalidate();
      return;
    }
    for (const serverId of [...contribution.serverIds].reverse()) {
      try { await this.options.mcpClient?.close(serverId); } catch { /* connection authority is already removed */ }
      try { this.options.mcpServers.undeclare(serverId); } catch { /* continue complete revocation */ }
    }
    this.options.skills.revoke(contribution.skillOwnerRef);
    this.options.skillRuntime?.invalidate();
    this.active.delete(ownerRef);
  }

  isActive(bundle: DecodedPluginBundle): boolean { return this.active.has(pluginReference(bundle)); }
}

function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new Error("PLUGIN_OPERATION_CANCELLED");
}
