import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { interpretBilling } from "./interpret-billing.js";
import type { BillingDocument } from "@aires/shared";

const { parse } = vi.hoisted(() => ({ parse: vi.fn() }));
vi.mock("openai", () => ({
  default: class {
    responses = { parse };
  },
}));

afterEach(() => vi.restoreAllMocks());

describe("interpretação estruturada simulada", () => {
  it("envia só a mensagem transcrita e o resumo identificável do rascunho", async () => {
    const key = config.OPENAI_API_KEY;
    config.OPENAI_API_KEY = "mock-billing-api-key";
    try {
      parse.mockResolvedValueOnce({
        output_parsed: {
          action: "add_item",
          items: [
            { description: "Reboco", quantity: "80,5", unit: "m²", unitPriceCents: 3500 },
            { description: "Andaime", flatCents: 35000 },
          ],
        },
        usage: { input_tokens: 70, output_tokens: 25 },
      });
      const draft = {
        id: "draft-id",
        details: {
          projectName: "Stuttgart",
          clientName: "Cliente reservado",
          items: [{ description: "Tijolo", unit: "m²", totalCents: 250000 }],
        },
      } as BillingDocument;
      const message = "Coloca mais 80,5 metros quadrados de reboco a 35 e 350 de andaime.";
      const result = await interpretBilling(message, draft);
      expect(result.action).toMatchObject({ action: "add_item" });
      expect(result.usage).toEqual({
        inputTokens: 70,
        outputTokens: 25,
        requests: 1,
        toolCalls: 0,
      });
      const request = parse.mock.calls[0]?.[0];
      expect(request.store).toBe(false);
      expect(JSON.parse(request.input[1].content)).toEqual({
        message,
        draft: { id: "draft-id", obra: "Stuttgart", items: [[1, "Tijolo", "m²"]] },
      });
    } finally {
      config.OPENAI_API_KEY = key;
    }
  });
});
