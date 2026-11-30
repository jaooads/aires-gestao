import { z } from "zod";
import type { AppSnapshotResponse } from "@aires/shared";

export const assistantToolDefinitions = [
  {
    type: "function" as const,
    name: "financial_summary",
    description: "Resumo financeiro consolidado da empresa em centavos.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    type: "function" as const,
    name: "active_projects",
    description: "Lista obras ativas e seus indicadores financeiros.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    type: "function" as const,
    name: "project_financials",
    description:
      "Consulta os números financeiros de uma obra pelo nome. Se houver ambiguidade, retorna opções.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function" as const,
    name: "worker_summary",
    description:
      "Consulta situação, remuneração, adiantamentos e pagamentos de um trabalhador pelo nome.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    type: "function" as const,
    name: "pending_payments",
    description:
      "Consulta valores a receber e adiantamentos de trabalhadores ainda não compensados.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    type: "function" as const,
    name: "expense_summary",
    description:
      "Resume despesas confirmadas, com filtros opcionais de obra, categoria e período YYYY-MM-DD.",
    parameters: {
      type: "object",
      properties: {
        project: { type: ["string", "null"] },
        category: { type: ["string", "null"] },
        from: { type: ["string", "null"] },
        to: { type: ["string", "null"] },
      },
      required: ["project", "category", "from", "to"],
      additionalProperties: false,
    },
    strict: true,
  },
];

const namedQuerySchema = z.object({ query: z.string().trim().min(1).max(120) });
const expenseArgsSchema = z.object({
  project: z.string().trim().min(1).max(120).nullable(),
  category: z.string().trim().min(1).max(80).nullable(),
  from: z.iso.date().nullable(),
  to: z.iso.date().nullable(),
});

const normalize = (value: string) =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLocaleLowerCase("pt-BR")
    .trim();

function resolveNamed<T extends { id: string; name: string }>(items: T[], query: string) {
  const wanted = normalize(query);
  const exact = items.filter((item) => normalize(item.name) === wanted);
  const matches = exact.length
    ? exact
    : items.filter((item) => normalize(item.name).includes(wanted));
  if (matches.length === 1) return { value: matches[0] };
  if (!matches.length)
    return { error: "not_found", message: "Nenhum registro encontrado com esse nome." };
  return {
    error: "ambiguous",
    message: "O nome corresponde a mais de um registro. Peça ao usuário para escolher.",
    options: matches.slice(0, 8).map((item) => ({ id: item.id, name: item.name })),
  };
}

export function executeAssistantTool(
  snapshot: AppSnapshotResponse,
  name: string,
  rawArguments: string,
): unknown {
  const args: unknown = rawArguments ? JSON.parse(rawArguments) : {};
  if (name === "financial_summary") return snapshot.summary;
  if (name === "active_projects")
    return snapshot.projects
      .filter((project) => project.status === "active")
      .map((project) => ({
        id: project.id,
        name: project.name,
        client: project.client,
        summary: project.summary,
      }));
  if (name === "project_financials") {
    const { query } = namedQuerySchema.parse(args);
    const resolved = resolveNamed(snapshot.projects, query);
    if (!("value" in resolved)) return resolved;
    const project = resolved.value;
    return {
      id: project.id,
      name: project.name,
      client: project.client,
      status: project.status,
      expectedCostCents: project.expectedCostCents,
      summary: project.summary,
    };
  }
  if (name === "worker_summary") {
    const { query } = namedQuerySchema.parse(args);
    const resolved = resolveNamed(snapshot.workers, query);
    if (!("value" in resolved)) return resolved;
    const worker = resolved.value;
    return {
      id: worker.id,
      name: worker.name,
      role: worker.role,
      active: worker.active,
      paymentType: worker.paymentType,
      paymentFrequency: worker.paymentFrequency,
      dailyRateCents: worker.dailyRateCents,
      hourlyRateCents: worker.hourlyRateCents,
      weeklyRateCents: worker.weeklyRateCents,
      pendingAdvanceCents: worker.pendingAdvanceCents,
      paymentsTotalCents: worker.paymentsTotalCents,
      projectIds: worker.projectIds,
    };
  }
  if (name === "pending_payments")
    return {
      receivableCents: snapshot.summary.receivableCents,
      workersWithPendingAdvances: snapshot.workers
        .filter((worker) => worker.pendingAdvanceCents > 0)
        .map((worker) => ({
          id: worker.id,
          name: worker.name,
          pendingAdvanceCents: worker.pendingAdvanceCents,
        })),
    };
  if (name === "expense_summary") {
    const parsed = expenseArgsSchema.parse(args);
    let projectId: string | null = null;
    if (parsed.project) {
      const resolved = resolveNamed(snapshot.projects, parsed.project);
      if (!("value" in resolved)) return resolved;
      projectId = resolved.value.id;
    }
    const expenses = snapshot.entries.filter(
      (entry) =>
        entry.type === "expense" &&
        (!projectId || entry.projectId === projectId) &&
        (!parsed.category ||
          normalize((entry as { category?: string }).category ?? "") ===
            normalize(parsed.category)) &&
        (!parsed.from || entry.occurredOn >= parsed.from) &&
        (!parsed.to || entry.occurredOn <= parsed.to),
    );
    return {
      count: expenses.length,
      totalCents: expenses.reduce((total, entry) => total + entry.amountCents, 0),
      filters: parsed,
    };
  }
  throw new Error("unknown_assistant_tool");
}
