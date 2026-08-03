import { ControlledMcpClient } from "../mcp/client.js";
import { McpServerRegistry } from "../mcp/registry.js";
import { SkillCatalog, SkillRuntime } from "../skills/runtime.js";
import { HookRegistry } from "../hooks/registry.js";
import { SubagentRoleCatalog } from "../subagents/roles.js";
import { expectedSkillSource, pluginHookManifest, pluginReference, type DecodedPluginBundle } from "./contracts.js";

/**
 * Declarative-only bridge into Actions 27 and 28. It never imports code,
 * executes a script, opens a transport, registers an MCP tool, or grants a
 * capability. MCP connection remains a separate current-run Host action.
 */
export class PluginContributionBridge {
  private readonly active = new Map<string, { skillOwnerRef: string; serverIds: string[]; hookIds: string[]; subagentRoles: boolean }>();

  constructor(private readonly options: {
    skills: SkillCatalog;
    mcpServers: McpServerRegistry;
    mcpClient?: ControlledMcpClient;
    skillRuntime?: SkillRuntime;
    hooks?: HookRegistry;
    subagents?: SubagentRoleCatalog;
  }) {}

  async activate(bundle: DecodedPluginBundle, context: {
    sessionRef: string;
    runRef: string;
    freshOnly: boolean;
    signal?: AbortSignal;
  }): Promise<void> {
    const ownerRef = pluginReference(bundle);
    if (this.active.has(ownerRef)) throw new Error("PLUGIN_CONTRIBUTIONS_ACTIVE");
    checkCancelled(context.signal);
    const serverIds: string[] = [];
    const hookIds: string[] = [];
    let skillsContributed = false;
    let subagentRolesContributed = false;
    try {
      await this.options.skills.contribute(
        ownerRef,
        bundle.contributions.skills,
        expectedSkillSource(bundle.source.type),
      );
      skillsContributed = true;
      checkCancelled(context.signal);
      for (const declaration of bundle.contributions.mcpServers) {
        this.options.mcpServers.declare(declaration);
        serverIds.push(declaration.serverId);
        checkCancelled(context.signal);
      }
      if (bundle.contributions.hooks.length > 0 && !this.options.hooks) throw new Error("PLUGIN_HOOK_REGISTRY_UNAVAILABLE");
      for (const declaration of bundle.contributions.hooks) {
        await this.options.hooks!.register(pluginHookManifest(bundle, declaration), {
          sessionRef: context.sessionRef,
          runRef: context.runRef,
          freshOnly: context.freshOnly,
          sourceTrusted: true,
          ownerRef,
        });
        hookIds.push(declaration.hookId);
        checkCancelled(context.signal);
      }
      if ((bundle.contributions.subagentRoles?.length ?? 0) > 0 && !this.options.subagents) throw new Error("PLUGIN_SUBAGENT_ROLE_CATALOG_UNAVAILABLE");
      if ((bundle.contributions.subagentRoles?.length ?? 0) > 0) {
        this.options.subagents!.contribute(ownerRef, bundle.contributions.subagentRoles!);
        subagentRolesContributed = true;
      }
      this.active.set(ownerRef, { skillOwnerRef: ownerRef, serverIds: [...serverIds], hookIds: [...hookIds], subagentRoles: subagentRolesContributed });
      this.options.skillRuntime?.invalidate();
    } catch (error) {
      if (subagentRolesContributed) this.options.subagents?.revokeOwner(ownerRef);
      try { await this.options.hooks?.revokeOwner(ownerRef, "disabled"); } catch { /* continue rollback */ }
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
      this.options.subagents?.revokeOwner(ownerRef);
      await this.options.hooks?.revokeOwner(ownerRef, "disabled");
      this.options.skills.revoke(ownerRef);
      this.options.skillRuntime?.invalidate();
      return;
    }
    if (contribution.subagentRoles) this.options.subagents?.revokeOwner(ownerRef);
    await this.options.hooks?.revokeOwner(ownerRef, "disabled");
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
