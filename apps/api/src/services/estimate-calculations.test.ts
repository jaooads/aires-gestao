import { describe, expect, it } from "vitest";
import { calculateEstimate, targetRevenueForMargin } from "./estimate-calculations.js";

const costs = {
  laborCents: 1_800_000,
  materialsCents: 0,
  equipmentCents: 0,
  transportCents: 0,
  foodCents: 0,
  outsourcedCents: 0,
  additionalCents: 700_000,
  taxesCents: 0,
};

describe("estimate calculations", () => {
  it("calculates preliminary result and margin using integer cents", () => {
    expect(
      calculateEstimate({ revenueCents: 4_000_000, costs, materialsResponsibility: "unknown" }),
    ).toEqual({
      revenueCents: 4_000_000,
      informedCostsCents: 2_500_000,
      contingencyCents: 0,
      resultCents: 1_500_000,
      marginBasisPoints: 3_750,
      excludedMaterialsCents: 0,
    });
  });

  it("does not include materials paid by the client as an Aires cost", () => {
    const result = calculateEstimate({
      revenueCents: 4_000_000,
      costs: { ...costs, materialsCents: 900_000 },
      materialsResponsibility: "client",
    });
    expect(result.informedCostsCents).toBe(2_500_000);
    expect(result.excludedMaterialsCents).toBe(900_000);
  });

  it("calculates a percentage contingency once", () => {
    const result = calculateEstimate({
      revenueCents: 4_000_000,
      costs,
      contingencyBasisPoints: 1_000,
      materialsResponsibility: "aires",
    });
    expect(result.contingencyCents).toBe(400_000);
    expect(result.resultCents).toBe(1_100_000);
  });

  it("handles zero revenue without dividing by zero", () => {
    expect(
      calculateEstimate({ revenueCents: 0, costs, materialsResponsibility: "aires" })
        .marginBasisPoints,
    ).toBeNull();
  });

  it("calculates target price from margin over revenue, not markup", () => {
    expect(
      targetRevenueForMargin({
        costs,
        materialsResponsibility: "aires",
        desiredMarginBasisPoints: 3_000,
      }),
    ).toBe(3_571_429);
  });

  it("rejects duplicated contingency", () => {
    expect(() =>
      calculateEstimate({
        revenueCents: 4_000_000,
        costs,
        contingencyCents: 100_000,
        contingencyBasisPoints: 500,
        materialsResponsibility: "aires",
      }),
    ).toThrow("duplicated_contingency");
  });
});
