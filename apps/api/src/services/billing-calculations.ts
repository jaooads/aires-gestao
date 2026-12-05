import { z } from "zod";
import { AppError } from "../errors.js";
import type { BillingItem } from "@aires/shared";

const cents = z.number().int().positive().max(1_000_000_000);
export const itemSchema = z
  .object({
    id: z.uuid(),
    description: z.string().trim().min(1).max(240),
    quantity: z
      .string()
      .regex(/^\d{1,6}(?:[.,]\d{1,3})?$/)
      .nullable(),
    unit: z.string().trim().min(1).max(16).nullable(),
    unitPriceCents: cents.nullable(),
    flatCents: cents.nullable(),
  })
  .strict();

export const billingInput = z
  .object({
    projectId: z.uuid(),
    clientId: z.uuid().nullable(),
    contractId: z.uuid().nullable(),
    fromDate: z.iso.date().nullable(),
    toDate: z.iso.date().nullable(),
    classification: z.enum(["measurement", "contract_charge", "additional"]),
    items: z.array(itemSchema).max(50),
  })
  .strict()
  .refine(({ fromDate, toDate }) => !fromDate || !toDate || fromDate <= toDate);

export function calculateBilling(items: z.infer<typeof itemSchema>[]) {
  const ids = new Set<string>();
  const calculated: BillingItem[] = items.map((item) => {
    if (ids.has(item.id)) throw new AppError(422, "billing_duplicate_item", "Há itens repetidos.");
    ids.add(item.id);
    if (
      item.flatCents !== null &&
      item.quantity === null &&
      item.unit === null &&
      item.unitPriceCents === null
    ) {
      return { ...item, totalCents: item.flatCents };
    }
    if (
      item.quantity === null ||
      item.unit === null ||
      item.unitPriceCents === null ||
      item.flatCents !== null
    ) {
      throw new AppError(
        422,
        "billing_incomplete",
        "Informe quantidade, unidade e preço, ou somente um valor fechado.",
      );
    }
    const [whole, fraction = ""] = item.quantity.replace(",", ".").split(".");
    const thousandths = BigInt(whole!) * 1000n + BigInt(fraction.padEnd(3, "0"));
    const total = (thousandths * BigInt(item.unitPriceCents) + 500n) / 1000n;
    if (total < 1n)
      throw new AppError(422, "billing_zero", "Quantidade e total do item precisam ser positivos.");
    return { ...item, quantity: item.quantity.replace(",", "."), totalCents: Number(total) };
  });
  const total = calculated.reduce((sum, item) => sum + BigInt(item.totalCents), 0n);
  if (total > 1_000_000_000_000n)
    throw new AppError(422, "billing_total_limit", "O total excede o limite do faturamento.");
  return { items: calculated, totalCents: Number(total) };
}
