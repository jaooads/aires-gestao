import type { EstimateCalculation, EstimateCostBreakdown } from "@aires/shared";

export type EstimateInput = {
  revenueCents: number;
  costs: EstimateCostBreakdown;
  contingencyCents?: number;
  contingencyBasisPoints?: number | null;
  materialsResponsibility: "aires" | "client" | "shared" | "unknown";
};

const assertCents = (value: number, field: string): void => {
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000_000)
    throw new Error(`invalid_${field}`);
};

const includedCosts = (input: EstimateInput) => {
  Object.entries(input.costs).forEach(([field, value]) => assertCents(value, field));
  const excludedMaterialsCents =
    input.materialsResponsibility === "client" ? input.costs.materialsCents : 0;
  const informedCostsCents =
    Object.values(input.costs).reduce((total, value) => total + value, 0) - excludedMaterialsCents;
  return { informedCostsCents, excludedMaterialsCents };
};

export function calculateEstimate(input: EstimateInput): EstimateCalculation {
  assertCents(input.revenueCents, "revenue");
  const { informedCostsCents, excludedMaterialsCents } = includedCosts(input);
  const basisPoints = input.contingencyBasisPoints ?? null;
  if (
    basisPoints !== null &&
    (!Number.isInteger(basisPoints) || basisPoints < 0 || basisPoints > 10_000)
  )
    throw new Error("invalid_contingency_percentage");
  const explicitContingency = input.contingencyCents ?? 0;
  assertCents(explicitContingency, "contingency");
  if (basisPoints !== null && explicitContingency > 0) throw new Error("duplicated_contingency");
  const contingencyCents =
    basisPoints === null
      ? explicitContingency
      : Math.round((input.revenueCents * basisPoints) / 10_000);
  const resultCents = input.revenueCents - informedCostsCents - contingencyCents;
  const marginBasisPoints =
    input.revenueCents === 0 ? null : Math.round((resultCents * 10_000) / input.revenueCents);
  return {
    revenueCents: input.revenueCents,
    informedCostsCents,
    contingencyCents,
    resultCents,
    marginBasisPoints,
    excludedMaterialsCents,
  };
}

export function targetRevenueForMargin(
  input: Omit<EstimateInput, "revenueCents"> & { desiredMarginBasisPoints: number },
): number {
  const { informedCostsCents } = includedCosts({ ...input, revenueCents: 0 });
  const desired = input.desiredMarginBasisPoints;
  const contingencyRate = input.contingencyBasisPoints ?? 0;
  if (!Number.isInteger(desired) || desired < 0 || desired >= 10_000)
    throw new Error("invalid_desired_margin");
  if (!Number.isInteger(contingencyRate) || contingencyRate < 0 || contingencyRate > 10_000)
    throw new Error("invalid_contingency_percentage");
  const denominator = 10_000 - desired - contingencyRate;
  if (denominator <= 0) throw new Error("unreachable_margin");
  const fixedContingency = input.contingencyCents ?? 0;
  assertCents(fixedContingency, "contingency");
  if (contingencyRate > 0 && fixedContingency > 0) throw new Error("duplicated_contingency");
  return Math.ceil(((informedCostsCents + fixedContingency) * 10_000) / denominator);
}
