import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { BillingDetails, BillingDocument, BillingItemInput } from "@aires/shared";
import { calculateBilling, itemSchema } from "./billing-calculations.js";
import { applyBillingOperation } from "./billing-operation.js";
import { renderBillingPdf } from "./billing-pdf.js";
import type { BillingOperation } from "../ai/interpret-billing.js";

const measured = (
  id: string,
  description: string,
  quantity: string,
  unitPriceCents: number,
): BillingItemInput => ({ id, description, quantity, unit: "m²", unitPriceCents, flatCents: null });
const mockItems = [
  measured("tijolo", "Tijolo", "100", 2500),
  measured("reboco", "Reboco", "80", 3500),
  measured("chapisco", "Chapisco", "200", 1200),
];
const details: BillingDetails = {
  ...calculateBilling(mockItems),
  organizationName: "Aires Construções",
  projectId: "work",
  projectName: "Stuttgart",
  projectAddress: "Rua São João",
  clientId: "client",
  clientName: "João Gonçalves",
  clientAddress: null,
  contractId: null,
  contractName: null,
  classification: "measurement",
  fromDate: "2026-12-01",
  toDate: "2026-12-05",
};
const draft: BillingDocument = {
  id: "draft",
  previous_id: null,
  status: "draft",
  version: 1,
  number: null,
  issued_at: null,
  details,
};
const operation = (
  action: BillingOperation["action"],
  items: BillingOperation["items"],
): BillingOperation => ({
  action,
  items,
  project: "Stuttgart",
  fromDate: null,
  toDate: null,
  documentNumber: null,
  clarification: null,
});
const emptyChange = {
  target: null,
  description: null,
  quantity: null,
  unit: null,
  unitPriceCents: null,
  flatCents: null,
};

describe("cálculo do faturamento", () => {
  it("totaliza a medição do exemplo em centavos", () => {
    expect(details.items.map((item) => item.totalCents)).toEqual([250000, 280000, 240000]);
    expect(details.totalCents).toBe(770000);
  });

  it("arredonda metade para cima por linha e inclui valor fechado sem unidade", () => {
    const half = measured("half", "Medição", "1,005", 100);
    const flat = {
      id: "flat",
      description: "Andaime",
      quantity: null,
      unit: null,
      unitPriceCents: null,
      flatCents: 35000,
    };
    const totals = calculateBilling([half, flat]);
    expect(totals.items[0]?.totalCents).toBe(101);
    expect(totals.items[1]).toEqual({ ...flat, totalCents: 35000 });
    expect(totals.totalCents).toBe(35101);
  });

  it.each(["0", "-1", "1.0001", "2e5"])("recusa quantidade inválida %s", (amount) => {
    const raw = {
      ...measured("x", "Serviço", amount, 100),
      id: "86705a2b-0b69-48ec-aabe-49648d28730e",
    };
    expect(() => calculateBilling([itemSchema.parse(raw)])).toThrow();
  });

  it("recusa preço negativo, sem preço ou unidade e IDs repetidos", () => {
    const raw = { ...mockItems[0]!, id: "86705a2b-0b69-48ec-aabe-49648d28730e" };
    expect(itemSchema.safeParse({ ...raw, unitPriceCents: -5 }).success).toBe(false);
    expect(() => calculateBilling([{ ...raw, unitPriceCents: null }])).toThrow();
    expect(() => calculateBilling([{ ...raw, unit: null }])).toThrow();
    expect(() => calculateBilling([raw, raw])).toThrow();
  });
});

describe("operações conversacionais", () => {
  it("resolve a obra e recusa ambiguidades, cadastros ausentes ou troca de unidade sem revisão", () => {
    const action = operation(
      "create_draft",
      mockItems.map((item) => ({ ...item, target: null })),
    );
    expect(
      applyBillingOperation(action, null, [{ id: "work", name: "Stuttgart" }]).items,
    ).toHaveLength(3);
    expect(() => applyBillingOperation(action, null)).toThrow("não encontrado");
    expect(() =>
      applyBillingOperation(action, null, [
        { id: "a", name: "Stuttgart A" },
        { id: "b", name: "Stuttgart B" },
      ]),
    ).toThrow("ambíguo");
    expect(() =>
      applyBillingOperation(
        operation("update_item", [{ ...emptyChange, target: 1, unit: "m" }]),
        draft,
      ),
    ).toThrow("unidade");
  });

  it("adiciona, corrige e remove somente os itens referenciados em mensagens consecutivas", () => {
    const add = applyBillingOperation(
      operation("add_item", [
        { ...emptyChange, description: "Aluguel de andaime", flatCents: 35000 },
      ]),
      draft,
    );
    const edit = applyBillingOperation(
      operation("update_item", [{ ...emptyChange, target: 1, quantity: "120" }]),
      {
        ...draft,
        details: { ...details, ...calculateBilling(add.items) },
      },
    );
    const remove = applyBillingOperation(
      operation("remove_item", [{ ...emptyChange, target: 2 }]),
      {
        ...draft,
        details: { ...details, ...calculateBilling(edit.items) },
      },
    );
    expect(remove.items.map((item) => item.description)).toEqual([
      "Tijolo",
      "Chapisco",
      "Aluguel de andaime",
    ]);
    expect(calculateBilling(remove.items).totalCents).toBe(575000);
    expect(draft.details.items[0]?.quantity).toBe("100");
  });
});

describe("PDF de faturamento", () => {
  it("gera PDF determinístico com marca, português e cabeçalhos repetidos em várias páginas", async () => {
    const items = Array.from({ length: 50 }, (_, index) =>
      measured(
        String(index),
        `Medição nº ${index + 1} — assentamento, proteção e conservação em área de circulação`,
        "1,25",
        2450,
      ),
    );
    const snapshot = { ...details, ...calculateBilling(items) };
    const timestamp = "2026-12-05T12:00:00.000Z";
    const pdf = await renderBillingPdf(snapshot, 7, timestamp);
    expect(pdf.equals(await renderBillingPdf(snapshot, 7, timestamp))).toBe(true);
    const raw = pdf.toString("latin1");
    expect(raw.startsWith("%PDF-")).toBe(true);
    expect(raw).toContain("/Subtype /Image");
    const streams = [...raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)].flatMap((match) => {
      try {
        return [inflateSync(Buffer.from(match[1]!, "latin1")).toString("latin1")];
      } catch {
        return [];
      }
    });
    const pageText = streams
      .filter((stream) => stream.includes(" Tm"))
      .map((stream) =>
        [...stream.matchAll(/<([0-9a-f]+)>/gi)]
          .map((match) => Buffer.from(match[1]!, "hex").toString("latin1"))
          .join(""),
      );
    expect(pageText.length).toBeGreaterThan(1);
    expect(pageText[0]).toContain("João Gonçalves");
    expect(pageText[0]).toContain("Aires Construções");
    expect(pageText[0]).toContain("MEDIÇÃO Nº 1");
    expect(pageText[0]).not.toContain("Medição nº");
    for (const page of pageText) expect(page).toContain("Quantidade");
    expect(pageText.at(-1)).toContain("Total faturado");
  });
});
