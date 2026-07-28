export interface LiveExperimentPlan {
  schemaVersion: "1.0";
  mode: "live";
  provider: string;
  model: string;
  repetitions: number;
  authorization: {
    confirmed: true;
    approvedBy: string;
    approvedAt: string;
  };
  budget: {
    maxRuns: number;
    maxInputTokens: number;
    maxOutputTokens: number;
    maxEstimatedUsd: number;
  };
}

export function validateLivePlan(value: unknown): LiveExperimentPlan {
  if (typeof value !== "object" || value === null) {
    throw new Error("Live experiment config must be an object.");
  }
  const candidate = value as Partial<LiveExperimentPlan>;
  assertExactKeys(candidate, [
    "schemaVersion",
    "mode",
    "provider",
    "model",
    "repetitions",
    "authorization",
    "budget",
  ], "config");
  if (candidate.schemaVersion !== "1.0" || candidate.mode !== "live") {
    throw new Error(
      "Live experiment config requires schemaVersion 1.0 and mode live.",
    );
  }
  if (!candidate.provider || !candidate.model) {
    throw new Error("Live experiment provider and model are required.");
  }
  if (
    !safeLabel(candidate.provider) ||
    !safeLabel(candidate.model)
  ) {
    throw new Error(
      "Live experiment provider and model must be short non-secret labels.",
    );
  }
  if (!positiveInteger(candidate.repetitions)) {
    throw new Error("Live experiment repetitions must be a positive integer.");
  }
  if (
    candidate.authorization?.confirmed !== true ||
    !candidate.authorization.approvedBy ||
    !candidate.authorization.approvedAt
  ) {
    throw new Error(
      "Live experiment config lacks explicit authorization evidence.",
    );
  }
  assertExactKeys(candidate.authorization, [
    "confirmed",
    "approvedBy",
    "approvedAt",
  ], "authorization");
  if (Number.isNaN(Date.parse(candidate.authorization.approvedAt))) {
    throw new Error("Live experiment approvedAt must be an ISO date-time.");
  }
  const budget = candidate.budget;
  if (
    !budget ||
    !positiveInteger(budget.maxRuns) ||
    !positiveInteger(budget.maxInputTokens) ||
    !positiveInteger(budget.maxOutputTokens) ||
    typeof budget.maxEstimatedUsd !== "number" ||
    !Number.isFinite(budget.maxEstimatedUsd) ||
    budget.maxEstimatedUsd <= 0
  ) {
    throw new Error(
      "Live experiment requires positive run, token, and USD caps.",
    );
  }
  assertExactKeys(budget, [
    "maxRuns",
    "maxInputTokens",
    "maxOutputTokens",
    "maxEstimatedUsd",
  ], "budget");
  return {
    schemaVersion: "1.0",
    mode: "live",
    provider: candidate.provider,
    model: candidate.model,
    repetitions: candidate.repetitions,
    authorization: {
      confirmed: true,
      approvedBy: candidate.authorization.approvedBy,
      approvedAt: candidate.authorization.approvedAt,
    },
    budget: {
      maxRuns: budget.maxRuns,
      maxInputTokens: budget.maxInputTokens,
      maxOutputTokens: budget.maxOutputTokens,
      maxEstimatedUsd: budget.maxEstimatedUsd,
    },
  };
}

function positiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0;
}

function safeLabel(value: string): boolean {
  return (
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(value)
  );
}

function assertExactKeys(
  value: object,
  allowed: readonly string[],
  context: string,
): void {
  const unexpected = Object.keys(value).filter(
    (key) => !allowed.includes(key),
  );
  if (unexpected.length > 0) {
    throw new Error(
      `Live experiment ${context} contains unsupported field(s): ${unexpected.join(", ")}.`,
    );
  }
}
