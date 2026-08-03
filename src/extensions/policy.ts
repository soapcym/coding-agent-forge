import { createHash } from "node:crypto";

import {
  type ExtensionCapability,
  type ExtensionManifestV1,
  isSafeExtensionIdentifier,
} from "./contracts.js";

export interface ExtensionCapabilityGrant {
  schemaVersion: 1;
  grantId: string;
  extensionRef: string;
  capability: ExtensionCapability;
  sessionRef: string;
  runRef: string;
  policyDigest: string;
  expiresAt: string;
}

export interface ExtensionCapabilityPolicy {
  readonly policyVersion: string;
  allows(input: {
    extensionRef: string;
    capability: ExtensionCapability;
    source: ExtensionManifestV1["source"];
  }): boolean;
}

export interface ExtensionCapabilityEvaluation {
  allowed: boolean;
  reason: "allowed" | "default_deny" | "policy_deny" | "grant_missing" | "grant_stale" | "fresh_only";
}

export class DefaultDenyExtensionCapabilityPolicy implements ExtensionCapabilityPolicy {
  readonly policyVersion = "default-deny-v1";
  allows(): boolean { return false; }
}

export class ExtensionCapabilityPolicyAdapter {
  private readonly policy: ExtensionCapabilityPolicy;
  private readonly now: () => Date;

  constructor(options: {
    policy?: ExtensionCapabilityPolicy;
    now?: () => Date;
  } = {}) {
    this.policy = options.policy ?? new DefaultDenyExtensionCapabilityPolicy();
    this.now = options.now ?? (() => new Date());
  }

  policyDigest(manifest: ExtensionManifestV1): string {
    return createHash("sha256").update(JSON.stringify({
      schemaVersion: 1,
      extensionRef: extensionReference(manifest),
      source: manifest.source.type,
      trust: manifest.source.trust,
      capabilityRequests: manifest.capabilityRequests,
      policyVersion: this.policy.policyVersion,
    })).digest("hex");
  }

  evaluate(input: {
    manifest: ExtensionManifestV1;
    capability: ExtensionCapability;
    sessionRef: string;
    runRef: string;
    freshOnly: boolean;
    grants?: readonly ExtensionCapabilityGrant[];
  }): ExtensionCapabilityEvaluation {
    if (input.freshOnly) return { allowed: false, reason: "fresh_only" };
    const extensionRef = extensionReference(input.manifest);
    let policyAllows = false;
    try {
      policyAllows = this.policy.allows({
        extensionRef,
        capability: input.capability,
        source: structuredClone(input.manifest.source),
      }) === true;
    } catch {
      policyAllows = false;
    }
    if (!policyAllows) {
      return {
        allowed: false,
        reason: this.policy instanceof DefaultDenyExtensionCapabilityPolicy
          ? "default_deny"
          : "policy_deny",
      };
    }
    const expectedPolicyDigest = this.policyDigest(input.manifest);
    const candidates = input.grants ?? [];
    const matching = candidates.find((grant) =>
      validGrant(grant) &&
      grant.extensionRef === extensionRef &&
      grant.capability === input.capability &&
      grant.sessionRef === input.sessionRef &&
      grant.runRef === input.runRef
    );
    if (!matching) return { allowed: false, reason: "grant_missing" };
    if (
      matching.policyDigest !== expectedPolicyDigest ||
      Date.parse(matching.expiresAt) <= this.now().getTime()
    ) {
      return { allowed: false, reason: "grant_stale" };
    }
    return { allowed: true, reason: "allowed" };
  }
}

export function extensionReference(manifest: Pick<ExtensionManifestV1, "id" | "version">): string {
  return createHash("sha256").update(`extension:${manifest.id}:${manifest.version}`).digest("hex");
}

function validGrant(value: unknown): value is ExtensionCapabilityGrant {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length !== 0) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Object.values(descriptors).some((descriptor) => descriptor.get || descriptor.set || descriptor.enumerable !== true)) return false;
  const grant = value as Record<string, unknown>;
  return Object.keys(grant).length === 8 &&
    grant.schemaVersion === 1 &&
    isSafeExtensionIdentifier(grant.grantId) &&
    isDigest(grant.extensionRef) &&
    typeof grant.capability === "string" && CAPABILITIES.has(grant.capability) &&
    isSafeExtensionIdentifier(grant.sessionRef) &&
    isSafeExtensionIdentifier(grant.runRef) &&
    isDigest(grant.policyDigest) &&
    typeof grant.expiresAt === "string" && Number.isFinite(Date.parse(grant.expiresAt));
}

const CAPABILITIES = new Set<string>([
  "filesystem_read", "filesystem_write", "shell", "network", "secret_read",
  "renderer_node", "approval_decision", "state_transition",
  "verification_decision", "recovery_decision",
]);

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}
