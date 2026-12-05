import { randomUUID } from "node:crypto";
import type { BillingDocument, BillingInput, BillingItemInput } from "@aires/shared";
import type { BillingOperation } from "../ai/interpret-billing.js";
import { AppError } from "../errors.js";
import { billingEditable } from "./billing-store.js";
import { resolveByName } from "./resolve-lookup.js";

export function applyBillingOperation(
  operation: BillingOperation,
  draft: BillingDocument | null,
  projects: { id: string; name: string }[] = [],
): BillingInput {
  if (operation.action === "create_draft") {
    if (draft)
      throw new AppError(
        409,
        "billing_existing_draft",
        "Revise, emita ou cancele o rascunho ativo antes de iniciar outro.",
      );
    const project = resolveByName(projects, operation.project, "Obra");
    return {
      projectId: project.id,
      clientId: null,
      contractId: null,
      classification: "measurement",
      fromDate: operation.fromDate,
      toDate: operation.toDate,
      items: operation.items.map(newItem),
    };
  }
  if (!draft)
    throw new AppError(
      422,
      "billing_incomplete",
      "Comece um faturamento informando a obra e os serviços.",
    );
  const current = billingEditable(draft.details);
  if (operation.action === "add_item")
    return { ...current, items: [...current.items, ...operation.items.map(newItem)] };
  if (operation.action !== "remove_item" && operation.action !== "update_item")
    throw new AppError(422, "billing_operation", "Escolha quais itens precisam ser alterados.");
  const changes = new Map<number, BillingOperation["items"][number]>();
  for (const change of operation.items) {
    if (!change.target || !current.items[change.target - 1] || changes.has(change.target))
      throw new AppError(
        422,
        "billing_item_not_found",
        "Qual item você quer alterar? Informe a descrição ou use a edição manual.",
      );
    changes.set(change.target, change);
  }
  return {
    ...current,
    items: current.items.flatMap((item, i) => {
      const change = changes.get(i + 1);
      if (!change) return [item];
      if (operation.action === "remove_item") return [];
      if (change.unit !== null && change.unit !== item.unit)
        throw new AppError(
          422,
          "billing_unit_change",
          "Confirme a mudança de unidade na edição manual para revisar o preço correspondente.",
        );
      return [
        {
          ...item,
          description: change.description ?? item.description,
          quantity: change.quantity ?? item.quantity,
          unitPriceCents: change.unitPriceCents ?? item.unitPriceCents,
          flatCents: change.flatCents ?? item.flatCents,
        },
      ];
    }),
  };
}

function newItem(item: BillingOperation["items"][number]): BillingItemInput {
  return {
    id: randomUUID(),
    description: item.description ?? "",
    quantity: item.quantity,
    unit: item.unit,
    unitPriceCents: item.unitPriceCents,
    flatCents: item.flatCents,
  };
}
