import { randomUUID } from "node:crypto";
import type {
  AssistantMemoryProposal,
  EstimateCostBreakdown,
  EstimateCalculation,
} from "@aires/shared";
import {
  interpretMemoryEstimate,
  type InterpretedMemoryEstimate,
} from "../ai/interpret-memory-estimate.js";
import { AppError } from "../errors.js";
import { adminClient } from "../supabase.js";
import { recordAssistantUsage } from "./assistant-store.js";
import { todayInSaoPaulo } from "./assistant-financial-proposals.js";
import { calculateEstimate, targetRevenueForMargin } from "./estimate-calculations.js";

type MemoryRow = {
  id: string;
  client_id: string | null;
  subject: string;
  memory_type: "opportunity" | "visit" | "quotation" | "commercial_note";
  summary: string;
  client_reference: string | null;
  location: string | null;
  estimated_amount_cents: number | string | null;
  status: "open" | "won" | "lost" | "archived";
  version: number;
  updated_at: string;
};
type EstimateRow = {
  revenue_cents: number | string;
  labor_cents: number | string;
  materials_cents: number | string;
  equipment_cents: number | string;
  transport_cents: number | string;
  food_cents: number | string;
  outsourced_cents: number | string;
  additional_cents: number | string;
  taxes_cents: number | string;
  contingency_cents: number | string;
  contingency_basis_points: number | null;
  materials_responsibility: "aires" | "client" | "shared" | "unknown";
  informed_costs_cents: number | string;
  result_cents: number | string;
  margin_basis_points: number | null;
};
type ProposalRow = {
  id: string;
  proposal_type: AssistantMemoryProposal["kind"];
  status: AssistantMemoryProposal["status"];
  payload: Record<string, unknown>;
  expires_at: string;
};

const normalize = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("pt-BR");
const cents = (value: number | string | null | undefined): number => Number(value ?? 0);
const formatMoney = (value: number): string =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(value / 100);
const formatMargin = (basisPoints: number | null): string =>
  basisPoints === null ? "não calculável" : `${(basisPoints / 100).toLocaleString("pt-BR")}%`;

const loadMemories = async (organizationId: string): Promise<MemoryRow[]> => {
  const { data, error } = await adminClient
    .from("assistant_memories")
    .select(
      "id, client_id, subject, memory_type, summary, client_reference, location, estimated_amount_cents, status, version, updated_at",
    )
    .eq("organization_id", organizationId)
    .is("deleted_at", null)
    .order("updated_at", { ascending: false })
    .limit(50);
  if (error) throw error;
  return (data ?? []) as MemoryRow[];
};

const resolveClientId = async (
  organizationId: string,
  clientReference: string | null,
): Promise<string | null> => {
  if (!clientReference) return null;
  const { data, error } = await adminClient
    .from("clients")
    .select("id, name")
    .eq("organization_id", organizationId)
    .eq("active", true)
    .limit(50);
  if (error) throw error;
  const matches = (data ?? []).filter(
    (client) => normalize(client.name) === normalize(clientReference),
  );
  return matches.length === 1 ? String(matches[0]!.id) : null;
};

export const findMemoryMatches = (memories: MemoryRow[], query: string): MemoryRow[] => {
  const requested = normalize(query);
  const exact = memories.filter((memory) =>
    [memory.subject, memory.client_reference, memory.location]
      .filter(Boolean)
      .some((value) => normalize(String(value)) === requested),
  );
  if (exact.length) return exact;
  return memories.filter((memory) =>
    [memory.subject, memory.client_reference, memory.location, memory.summary]
      .filter(Boolean)
      .some((value) => {
        const candidate = normalize(String(value));
        return candidate.includes(requested) || requested.includes(candidate);
      }),
  );
};

export const assertMemoryActionPermission = (
  intent: InterpretedMemoryEstimate["intent"],
  canWrite: boolean,
): void => {
  if (
    ["memory_create", "memory_update", "memory_archive", "memory_delete", "estimate_save"].includes(
      intent,
    ) &&
    !canWrite
  )
    throw new AppError(403, "insufficient_role", "Você não pode preparar esta operação.");
};

const resolveMemory = (memories: MemoryRow[], query: string | null): MemoryRow => {
  if (!query)
    throw new AppError(422, "missing_memory_reference", "Qual oportunidade você quis dizer?");
  const matches = findMemoryMatches(memories, query);
  if (matches.length === 1) return matches[0]!;
  if (!matches.length)
    throw new AppError(404, "memory_not_found", "Não encontrei uma memória correspondente.");
  throw new AppError(409, "ambiguous_memory", "Encontrei mais de uma memória parecida.", {
    matches: matches.slice(0, 5).map(({ id, subject }) => ({ id, name: subject })),
  });
};

const loadLatestEstimate = async (
  organizationId: string,
  memoryId: string,
): Promise<EstimateRow | null> => {
  const { data, error } = await adminClient
    .from("assistant_estimates")
    .select(
      "revenue_cents, labor_cents, materials_cents, equipment_cents, transport_cents, food_cents, outsourced_cents, additional_cents, taxes_cents, contingency_cents, contingency_basis_points, materials_responsibility, informed_costs_cents, result_cents, margin_basis_points",
    )
    .eq("organization_id", organizationId)
    .eq("memory_id", memoryId)
    .order("version", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data as EstimateRow | null;
};

const memorySnapshot = (memory: MemoryRow) => ({
  id: memory.id,
  subject: memory.subject,
  type: memory.memory_type,
  summary: memory.summary,
  clientReference: memory.client_reference,
  location: memory.location,
  estimatedAmountCents:
    memory.estimated_amount_cents === null ? null : cents(memory.estimated_amount_cents),
  businessStatus: memory.status,
});

const costsFrom = (
  action: InterpretedMemoryEstimate,
  latest: EstimateRow | null,
): EstimateCostBreakdown => ({
  laborCents: action.laborCents ?? cents(latest?.labor_cents),
  materialsCents: action.materialsCents ?? cents(latest?.materials_cents),
  equipmentCents: action.equipmentCents ?? cents(latest?.equipment_cents),
  transportCents: action.transportCents ?? cents(latest?.transport_cents),
  foodCents: action.foodCents ?? cents(latest?.food_cents),
  outsourcedCents: action.outsourcedCents ?? cents(latest?.outsourced_cents),
  additionalCents: action.additionalCents ?? cents(latest?.additional_cents),
  taxesCents: action.taxesCents ?? cents(latest?.taxes_cents),
});

const proposalResponse = (row: ProposalRow): AssistantMemoryProposal => {
  const payload = row.payload;
  return {
    id: row.id,
    status: row.status,
    kind: row.proposal_type,
    memory: payload.memory as AssistantMemoryProposal["memory"],
    estimate: (payload.estimate as AssistantMemoryProposal["estimate"]) ?? null,
    expiresAt: row.expires_at,
  };
};

const insertProposal = async (input: {
  organizationId: string;
  userId: string;
  message: string;
  type: ProposalRow["proposal_type"];
  payload: Record<string, unknown>;
}): Promise<AssistantMemoryProposal> => {
  const row: ProposalRow = {
    id: randomUUID(),
    proposal_type: input.type,
    status: "pending",
    payload: { version: 1, ...input.payload },
    expires_at: new Date(Date.now() + 15 * 60_000).toISOString(),
  };
  const { error } = await adminClient.from("financial_proposals").insert({
    id: row.id,
    organization_id: input.organizationId,
    proposal_type: row.proposal_type,
    status: row.status,
    payload: row.payload,
    source_text: input.message,
    created_by: input.userId,
    expires_at: row.expires_at,
  });
  if (error) throw error;
  return proposalResponse(row);
};

export async function handleAssistantMemoryEstimate(input: {
  organizationId: string;
  userId: string;
  message: string;
  canWrite: boolean;
  interpret?: typeof interpretMemoryEstimate;
}): Promise<{ answer: string; proposal?: AssistantMemoryProposal }> {
  const interpretation = await (input.interpret ?? interpretMemoryEstimate)(
    input.message,
    todayInSaoPaulo(),
  );
  await recordAssistantUsage(input.organizationId, interpretation.usage);
  const action = interpretation.action;
  if (action.intent === "unsupported")
    throw new AppError(
      422,
      "unsupported_memory_action",
      action.clarification ?? "Não consegui identificar a ação.",
    );
  assertMemoryActionPermission(action.intent, input.canWrite);
  const memories = await loadMemories(input.organizationId);

  if (action.intent === "memory_create") {
    if (!action.subject?.trim() || !action.summary?.trim() || !action.memoryType)
      throw new AppError(422, "missing_memory_data", "Qual é o assunto e o que devo guardar?");
    const similar = findMemoryMatches(memories, action.subject);
    if (similar.length)
      throw new AppError(409, "similar_memory", "Já existe uma memória semelhante.", {
        matches: similar.slice(0, 5).map(({ id, subject }) => ({ id, name: subject })),
      });
    const memory: AssistantMemoryProposal["memory"] = {
      id: null,
      subject: action.subject.trim(),
      type: action.memoryType,
      summary: action.summary.trim(),
      clientReference: action.clientReference?.trim() || null,
      location: action.location?.trim() || null,
      estimatedAmountCents: action.estimatedAmountCents,
      businessStatus: action.businessStatus ?? "open",
    };
    const clientId = await resolveClientId(input.organizationId, memory.clientReference);
    return {
      answer: "Posso guardar essa informação para retomarmos depois. Confira antes de salvar.",
      proposal: await insertProposal({
        ...input,
        type: "memory_create",
        payload: { clientId, memory, estimate: null },
      }),
    };
  }

  if (action.intent === "memory_query" && action.listRequested) {
    const from = action.fromDate ? new Date(`${action.fromDate}T00:00:00Z`).getTime() : null;
    const to = action.toDate ? new Date(`${action.toDate}T23:59:59Z`).getTime() : null;
    const query = action.memoryQuery ? normalize(action.memoryQuery) : "";
    const matches = memories.filter((memory) => {
      const updated = new Date(memory.updated_at).getTime();
      const text = normalize(
        [memory.subject, memory.summary, memory.client_reference, memory.location]
          .filter(Boolean)
          .join(" "),
      );
      return (
        (!query || text.includes(query)) &&
        (from === null || updated >= from) &&
        (to === null || updated <= to)
      );
    });
    if (!matches.length) return { answer: "Não encontrei memórias nesse período ou filtro." };
    return {
      answer: matches
        .slice(0, 10)
        .map(
          (memory, index) =>
            `${index + 1}. ${memory.subject} — ${memory.client_reference ?? "cliente não informado"}${memory.estimated_amount_cents !== null ? ` — ${formatMoney(cents(memory.estimated_amount_cents))}` : ""}`,
        )
        .join("\n"),
    };
  }

  const memory = resolveMemory(
    memories,
    action.memoryQuery ?? action.clientReference ?? action.subject,
  );
  const latest = await loadLatestEstimate(input.organizationId, memory.id);

  if (action.intent === "memory_query") {
    const estimateText = latest
      ? ` Última estimativa: receita ${formatMoney(cents(latest.revenue_cents))}, resultado preliminar ${formatMoney(cents(latest.result_cents))} e margem ${formatMargin(latest.margin_basis_points)}.`
      : " Ainda não há orçamento salvo para essa memória.";
    return {
      answer: `${memory.subject}: ${memory.summary}${memory.location ? ` Local: ${memory.location}.` : ""}${memory.estimated_amount_cents !== null ? ` Valor lembrado: ${formatMoney(cents(memory.estimated_amount_cents))}.` : ""}${estimateText}`,
    };
  }

  if (["memory_update", "memory_archive", "memory_delete"].includes(action.intent)) {
    const updated = {
      ...memorySnapshot(memory),
      subject: action.subject?.trim() || memory.subject,
      summary: action.summary?.trim() || memory.summary,
      clientReference: action.clientReference?.trim() || memory.client_reference,
      location: action.location?.trim() || memory.location,
      estimatedAmountCents:
        action.estimatedAmountCents ??
        (memory.estimated_amount_cents === null ? null : cents(memory.estimated_amount_cents)),
      businessStatus: action.businessStatus ?? memory.status,
    } as AssistantMemoryProposal["memory"];
    const clientId = await resolveClientId(input.organizationId, updated.clientReference);
    const type = action.intent as "memory_update" | "memory_archive" | "memory_delete";
    return {
      answer:
        type === "memory_update"
          ? "Preparei a atualização da memória. Confira antes de salvar."
          : type === "memory_archive"
            ? "Esta memória será arquivada após sua confirmação."
            : "A memória será removida da consulta ativa, mantendo rastreabilidade de auditoria.",
      proposal: await insertProposal({
        ...input,
        type,
        payload: {
          memoryId: memory.id,
          expectedMemoryVersion: memory.version,
          clientId,
          memory: updated,
          estimate: null,
        },
      }),
    };
  }

  const costs = costsFrom(action, latest);
  const revenueCents =
    action.revenueCents ??
    (latest
      ? cents(latest.revenue_cents)
      : memory.estimated_amount_cents === null
        ? 0
        : cents(memory.estimated_amount_cents));
  const materialsResponsibility =
    action.materialsResponsibility ?? latest?.materials_responsibility ?? "unknown";
  const contingencyBasisPoints =
    action.contingencyBasisPoints ?? latest?.contingency_basis_points ?? null;
  const contingencyCents =
    action.contingencyCents ??
    (contingencyBasisPoints === null ? cents(latest?.contingency_cents) : 0);

  if (action.intent === "target_price") {
    if (action.desiredMarginBasisPoints === null)
      throw new AppError(422, "missing_desired_margin", "Qual margem você deseja buscar?");
    const target = targetRevenueForMargin({
      costs,
      contingencyCents,
      contingencyBasisPoints,
      materialsResponsibility,
      desiredMarginBasisPoints: action.desiredMarginBasisPoints,
    });
    return {
      answer: `Com os custos informados e margem de ${(action.desiredMarginBasisPoints / 100).toLocaleString("pt-BR")}%, o preço-alvo é ${formatMoney(target)}. Isso é uma simulação e não altera o orçamento salvo.`,
    };
  }
  if (!revenueCents)
    throw new AppError(422, "missing_estimated_revenue", "Qual receita estimada devo usar?");
  const calculation = calculateEstimate({
    revenueCents,
    costs,
    contingencyCents,
    contingencyBasisPoints,
    materialsResponsibility,
  });
  const estimate: NonNullable<AssistantMemoryProposal["estimate"]> = {
    revenueCents,
    costs,
    contingencyCents: calculation.contingencyCents,
    contingencyBasisPoints,
    materialsResponsibility,
    calculation,
  };
  const resultText = `Receita ${formatMoney(revenueCents)}, custos conhecidos ${formatMoney(calculation.informedCostsCents)}, reserva ${formatMoney(calculation.contingencyCents)}, resultado preliminar ${formatMoney(calculation.resultCents)} e margem ${formatMargin(calculation.marginBasisPoints)}. Valores não informados não estão incluídos.`;
  if (action.intent === "estimate_simulate") {
    const comparison = latest
      ? ` Diferença do resultado para a última versão salva: ${formatMoney(calculation.resultCents - cents(latest.result_cents))}.`
      : "";
    return { answer: `${resultText}${comparison} Esta simulação não foi salva.` };
  }
  return {
    answer: `${resultText} Confira a proposta antes de salvar uma nova versão.`,
    proposal: await insertProposal({
      ...input,
      type: "estimate_save",
      payload: {
        memoryId: memory.id,
        expectedMemoryVersion: memory.version,
        memory: memorySnapshot(memory),
        estimate,
      },
    }),
  };
}

export async function listAssistantMemoryProposals(
  organizationId: string,
  userId: string,
): Promise<AssistantMemoryProposal[]> {
  const proposalTypes = [
    "memory_create",
    "memory_update",
    "memory_archive",
    "memory_delete",
    "estimate_save",
  ];
  const expiration = await adminClient
    .from("financial_proposals")
    .update({ status: "expired" })
    .eq("organization_id", organizationId)
    .eq("created_by", userId)
    .eq("status", "pending")
    .in("proposal_type", proposalTypes)
    .lt("expires_at", new Date().toISOString());
  if (expiration.error) throw expiration.error;
  const { data, error } = await adminClient
    .from("financial_proposals")
    .select("id, proposal_type, status, payload, expires_at")
    .eq("organization_id", organizationId)
    .eq("created_by", userId)
    .in("proposal_type", proposalTypes)
    .order("created_at", { ascending: false })
    .limit(5);
  if (error) throw error;
  return ((data ?? []) as ProposalRow[]).map(proposalResponse);
}
