import { randomUUID } from "node:crypto";
import {
  assistantExpenseCategorySchema,
  type AssistantFinancialProposal,
  type LookupItem,
} from "@aires/shared";
import {
  interpretFinancialAction,
  type InterpretedFinancialAction,
} from "../ai/interpret-financial-action.js";
import { AppError } from "../errors.js";
import { adminClient } from "../supabase.js";
import { resolveByName } from "./resolve-lookup.js";
import { recordAssistantUsage } from "./assistant-store.js";

type ProposalRow = {
  id: string;
  proposal_type: "worker_advance" | "expense";
  status: "pending" | "confirmed" | "cancelled" | "expired";
  payload: Record<string, unknown>;
  expires_at: string;
};

export const todayInSaoPaulo = (now = new Date()): string =>
  new Intl.DateTimeFormat("fr-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

const loadLookups = async (organizationId: string) => {
  const [projectsResult, workersResult] = await Promise.all([
    adminClient
      .from("projects")
      .select("id, name")
      .eq("organization_id", organizationId)
      .eq("active", true),
    adminClient
      .from("workers")
      .select("id, name")
      .eq("organization_id", organizationId)
      .eq("active", true),
  ]);
  const error = projectsResult.error ?? workersResult.error;
  if (error) throw error;
  return {
    projects: (projectsResult.data ?? []) as LookupItem[],
    workers: (workersResult.data ?? []) as LookupItem[],
  };
};

export const validateInterpretedFinancialAction = (action: InterpretedFinancialAction): void => {
  if (!action.realized || action.intent === "unsupported") {
    throw new AppError(
      422,
      "unsupported_financial_action",
      action.clarification ?? "Só posso preparar despesas ou vales que já foram realizados.",
    );
  }
  if (!action.amountCents)
    throw new AppError(422, "missing_amount", "Qual foi o valor do lançamento?");
  if (!action.occurredOn)
    throw new AppError(
      422,
      "missing_or_ambiguous_date",
      action.clarification ?? "Em qual data ocorreu o lançamento?",
    );
};

const toResponse = (
  row: ProposalRow,
  projects: LookupItem[],
  workers: LookupItem[],
): AssistantFinancialProposal => {
  const payload = row.payload;
  const workerId = typeof payload.workerId === "string" ? payload.workerId : null;
  const projectId = typeof payload.projectId === "string" ? payload.projectId : null;
  return {
    id: row.id,
    status: row.status,
    kind: row.proposal_type === "worker_advance" ? "advance" : "expense",
    worker: workerId ? (workers.find((item) => item.id === workerId) ?? null) : null,
    project: projectId ? (projects.find((item) => item.id === projectId) ?? null) : null,
    amountCents: Number(payload.amountCents),
    occurredOn: String(payload.paidOn ?? payload.incurredOn),
    category:
      row.proposal_type === "expense"
        ? assistantExpenseCategorySchema.parse(payload.category)
        : null,
    description: typeof payload.description === "string" ? payload.description : null,
    note: typeof payload.note === "string" ? payload.note : null,
    expiresAt: row.expires_at,
  };
};

export async function createAssistantFinancialProposal(input: {
  organizationId: string;
  userId: string;
  message: string;
  interpret?: typeof interpretFinancialAction;
}): Promise<AssistantFinancialProposal> {
  const interpretation = await (input.interpret ?? interpretFinancialAction)(
    input.message,
    todayInSaoPaulo(),
  );
  await recordAssistantUsage(input.organizationId, interpretation.usage);
  const action = interpretation.action;
  validateInterpretedFinancialAction(action);
  const { projects, workers } = await loadLookups(input.organizationId);
  let proposalType: ProposalRow["proposal_type"];
  let payload: Record<string, unknown>;

  if (action.intent === "create_advance") {
    const worker = resolveByName(workers, action.workerName, "Trabalhador");
    const project = resolveByName(projects, action.projectName, "Obra");
    proposalType = "worker_advance";
    payload = {
      workerId: worker.id,
      projectId: project.id,
      amountCents: action.amountCents,
      paidOn: action.occurredOn,
      note: action.note,
      version: 1,
    };
  } else {
    const project = action.projectName ? resolveByName(projects, action.projectName, "Obra") : null;
    if (!action.category)
      throw new AppError(422, "missing_category", "Qual é a categoria dessa despesa?");
    if (!action.description?.trim())
      throw new AppError(422, "missing_description", "Descreva brevemente a despesa.");
    proposalType = "expense";
    payload = {
      projectId: project?.id ?? null,
      amountCents: action.amountCents,
      incurredOn: action.occurredOn,
      category: action.category,
      description: action.description.trim(),
      version: 1,
    };
  }

  const row: ProposalRow = {
    id: randomUUID(),
    proposal_type: proposalType,
    status: "pending",
    payload,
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
  return toResponse(row, projects, workers);
}

export async function listAssistantFinancialProposals(
  organizationId: string,
  userId: string,
): Promise<AssistantFinancialProposal[]> {
  const expirationResult = await adminClient
    .from("financial_proposals")
    .update({ status: "expired" })
    .eq("organization_id", organizationId)
    .eq("created_by", userId)
    .eq("status", "pending")
    .in("proposal_type", ["worker_advance", "expense"])
    .lt("expires_at", new Date().toISOString());
  if (expirationResult.error) throw expirationResult.error;

  const [{ projects, workers }, proposalResult] = await Promise.all([
    loadLookups(organizationId),
    adminClient
      .from("financial_proposals")
      .select("id, proposal_type, status, payload, expires_at")
      .eq("organization_id", organizationId)
      .eq("created_by", userId)
      .in("proposal_type", ["worker_advance", "expense"])
      .order("created_at", { ascending: false })
      .limit(5),
  ]);
  if (proposalResult.error) throw proposalResult.error;
  return ((proposalResult.data ?? []) as ProposalRow[]).map((row) =>
    toResponse(row, projects, workers),
  );
}

export async function cancelAssistantFinancialProposal(
  organizationId: string,
  userId: string,
  proposalId: string,
): Promise<void> {
  const { error } = await adminClient.rpc("cancel_financial_proposal", {
    p_proposal_id: proposalId,
    p_actor_user_id: userId,
    p_organization_id: organizationId,
  });
  if (!error) return;
  if (error.message.includes("proposal_expired"))
    throw new AppError(409, "proposal_expired", "A proposta expirou.");
  if (error.message.includes("proposal_unavailable"))
    throw new AppError(409, "proposal_unavailable", "A proposta não pode mais ser cancelada.");
  throw error;
}
