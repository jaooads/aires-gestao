import { describe, expect, it } from "vitest";
import {
  assertMemoryActionPermission,
  findMemoryMatches,
} from "../services/assistant-memory-estimates.js";
import { isMemoryEstimateRequest } from "./interpret-memory-estimate.js";

const memories = [
  {
    id: "1",
    subject: "Reforma da casa do Carlos",
    memory_type: "opportunity" as const,
    summary: "Possível reforma visitada em Brusque",
    client_reference: "Carlos",
    location: "Brusque",
    estimated_amount_cents: 4_000_000,
    status: "open" as const,
    version: 1,
    updated_at: "2026-11-29T12:00:00Z",
  },
  {
    id: "2",
    subject: "Reforma do Roberto",
    memory_type: "quotation" as const,
    summary: "Orçamento pendente",
    client_reference: "Roberto",
    location: "Guabiruba",
    estimated_amount_cents: null,
    status: "open" as const,
    version: 1,
    updated_at: "2026-11-29T12:00:00Z",
  },
];

describe("assistant memory and estimate routing", () => {
  it.each([
    "Hoje fui ver uma possível obra para o Carlos",
    "Lembra daquela reforma do Carlos?",
    "Quanto preciso cobrar para buscar margem de 30%?",
    "E se eu cobrar 45 mil?",
    "Arquive o orçamento do Roberto",
  ])("routes memory and estimate messages: %s", (message) => {
    expect(isMemoryEstimateRequest(message)).toBe(true);
  });

  it("does not capture an unrelated financial query", () => {
    expect(isMemoryEstimateRequest("Quanto temos em caixa?")).toBe(false);
  });

  it("finds a memory by client, subject or location without accents", () => {
    expect(findMemoryMatches(memories, "Carlos")).toEqual([memories[0]]);
    expect(findMemoryMatches(memories, "brusque")).toEqual([memories[0]]);
  });

  it("does not select silently when memories are ambiguous", () => {
    expect(findMemoryMatches(memories, "Reforma")).toHaveLength(2);
  });

  it("allows viewer queries but rejects persistent changes", () => {
    expect(() => assertMemoryActionPermission("memory_query", false)).not.toThrow();
    expect(() => assertMemoryActionPermission("estimate_simulate", false)).not.toThrow();
    expect(() => assertMemoryActionPermission("memory_create", false)).toThrowError(
      expect.objectContaining({ code: "insufficient_role" }),
    );
  });
});
