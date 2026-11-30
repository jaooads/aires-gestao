import { randomUUID } from "node:crypto";
import type { AssistantRegistrationProposal, ContractPricingModel } from "@aires/shared";
import {
  interpretRegistrationAction,
  type InterpretedRegistrationAction,
} from "../ai/interpret-registration-action.js";
import { AppError } from "../errors.js";
import { adminClient } from "../supabase.js";
import { recordAssistantUsage } from "./assistant-store.js";
import { todayInSaoPaulo } from "./assistant-financial-proposals.js";

type ClientRow = { id: string; name: string; phone: string | null; address: string | null };
type ProjectRow = { id: string; name: string };
type RegistrationRow = {
  id: string;
  proposal_type: "client_registration" | "project_registration" | "client_project_registration";
  status: "pending" | "confirmed" | "cancelled" | "expired";
  payload: Record<string, unknown>;
  expires_at: string;
};

const normalize = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLocaleLowerCase("pt-BR");

export function validateInterpretedRegistration(action: InterpretedRegistrationAction): void {
  if (
    action.intent === "unsupported" ||
    (action.intent !== "create_client" && !action.confirmedProject)
  )
    throw new AppError(
      422,
      "unconfirmed_project",
      action.clarification ??
        "Isso parece uma oportunidade ainda não fechada. Cadastros de oportunidades virão na próxima etapa.",
    );
  if (!action.clientName?.trim())
    throw new AppError(422, "missing_client_name", "Qual é o nome do cliente?");
  if (action.intent !== "create_client" && !action.projectName?.trim())
    throw new AppError(422, "missing_project_name", "Qual será o nome da obra?");
  if (action.clarification && !action.startsOn && /data|dia|m[eê]s/i.test(action.clarification))
    throw new AppError(422, "ambiguous_date", action.clarification);
  if (action.contractedAmountCents && !action.pricingModel)
    throw new AppError(
      422,
      "missing_pricing_model",
      "A cobrança será por empreitada, por etapas ou por hora?",
    );
  if (action.pricingModel === "fixed_contract" && !action.contractedAmountCents)
    throw new AppError(422, "missing_contract_amount", "Qual é o valor da empreitada?");
  if (action.pricingModel === "hourly" && !action.hourlyRateCents)
    throw new AppError(422, "missing_hourly_rate", "Qual é o valor por hora?");
}

export const findRegistrationMatches = <T extends { name: string }>(
  items: T[],
  name: string,
): T[] => {
  const requested = normalize(name);
  const exact = items.filter((item) => normalize(item.name) === requested);
  if (exact.length) return exact;
  return items.filter((item) => {
    const candidate = normalize(item.name);
    return candidate.includes(requested) || requested.includes(candidate);
  });
};

const toResponse = (row: RegistrationRow): AssistantRegistrationProposal => {
  const payload = row.payload;
  const client = payload.client as Record<string, unknown>;
  const project = payload.project as Record<string, unknown> | null;
  return {
    id: row.id,
    status: row.status,
    kind:
      row.proposal_type === "client_registration"
        ? "client"
        : row.proposal_type === "project_registration"
          ? "project"
          : "client_project",
    client: {
      id: typeof client.id === "string" ? client.id : null,
      name: String(client.name),
      phone: typeof client.phone === "string" ? client.phone : null,
      address: typeof client.address === "string" ? client.address : null,
      isNew: client.mode === "create",
    },
    project: project
      ? {
          name: String(project.name),
          address: typeof project.address === "string" ? project.address : null,
          description: typeof project.description === "string" ? project.description : null,
          startsOn: typeof project.startsOn === "string" ? project.startsOn : null,
          endsOn: typeof project.endsOn === "string" ? project.endsOn : null,
          contractedAmountCents:
            typeof project.contractedAmountCents === "number"
              ? project.contractedAmountCents
              : null,
          pricingModel:
            typeof project.pricingModel === "string"
              ? (project.pricingModel as ContractPricingModel)
              : null,
          hourlyRateCents:
            typeof project.hourlyRateCents === "number" ? project.hourlyRateCents : null,
        }
      : null,
    expiresAt: row.expires_at,
  };
};

export async function createAssistantRegistrationProposal(input: {
  organizationId: string;
  userId: string;
  message: string;
  interpret?: typeof interpretRegistrationAction;
}): Promise<AssistantRegistrationProposal> {
  const interpretation = await (input.interpret ?? interpretRegistrationAction)(
    input.message,
    todayInSaoPaulo(),
  );
  await recordAssistantUsage(input.organizationId, interpretation.usage);
  const action = interpretation.action;
  validateInterpretedRegistration(action);

  const [clientsResult, projectsResult] = await Promise.all([
    adminClient
      .from("clients")
      .select("id, name, phone, address")
      .eq("organization_id", input.organizationId)
      .eq("active", true),
    adminClient.from("projects").select("id, name").eq("organization_id", input.organizationId),
  ]);
  const lookupError = clientsResult.error ?? projectsResult.error;
  if (lookupError) throw lookupError;
  const clients = (clientsResult.data ?? []) as ClientRow[];
  const projects = (projectsResult.data ?? []) as ProjectRow[];
  const clientMatches = findRegistrationMatches(clients, action.clientName!);
  let clientPayload: Record<string, unknown>;

  if (action.intent === "create_client" || action.intent === "create_client_project") {
    if (clientMatches.length)
      throw new AppError(
        409,
        "possible_duplicate_client",
        "Já existe um cliente com nome semelhante.",
        {
          matches: clientMatches.map(({ id, name }) => ({ id, name })),
        },
      );
    clientPayload = {
      mode: "create",
      id: null,
      name: action.clientName!.trim(),
      phone: action.clientPhone?.trim() || null,
      address: action.clientAddress?.trim() || null,
    };
  } else {
    if (clientMatches.length !== 1)
      throw new AppError(
        clientMatches.length > 1 ? 409 : 422,
        clientMatches.length > 1 ? "ambiguous_client" : "client_not_found",
        clientMatches.length > 1
          ? "Há mais de um cliente com esse nome. Informe o nome completo."
          : "Cliente não cadastrado. Peça para cadastrá-lo junto com a obra.",
        { matches: clientMatches.map(({ id, name }) => ({ id, name })) },
      );
    const existing = clientMatches[0]!;
    clientPayload = { mode: "existing", ...existing };
  }

  let projectPayload: Record<string, unknown> | null = null;
  if (action.intent !== "create_client") {
    const projectMatches = findRegistrationMatches(projects, action.projectName!);
    if (projectMatches.length)
      throw new AppError(409, "similar_project", "Já existe uma obra com nome semelhante.", {
        matches: projectMatches.map(({ id, name }) => ({ id, name })),
      });
    projectPayload = {
      name: action.projectName!.trim(),
      address: action.projectAddress?.trim() || null,
      description: action.projectDescription?.trim() || null,
      startsOn: action.startsOn,
      endsOn: action.endsOn,
      contractedAmountCents: action.contractedAmountCents,
      pricingModel: action.pricingModel,
      hourlyRateCents: action.hourlyRateCents,
    };
  }

  const proposalType: RegistrationRow["proposal_type"] =
    action.intent === "create_client"
      ? "client_registration"
      : action.intent === "create_project"
        ? "project_registration"
        : "client_project_registration";
  const row: RegistrationRow = {
    id: randomUUID(),
    proposal_type: proposalType,
    status: "pending",
    payload: { version: 1, client: clientPayload, project: projectPayload },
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
  return toResponse(row);
}

export async function listAssistantRegistrationProposals(
  organizationId: string,
  userId: string,
): Promise<AssistantRegistrationProposal[]> {
  const proposalTypes = [
    "client_registration",
    "project_registration",
    "client_project_registration",
  ];
  const expirationResult = await adminClient
    .from("financial_proposals")
    .update({ status: "expired" })
    .eq("organization_id", organizationId)
    .eq("created_by", userId)
    .eq("status", "pending")
    .in("proposal_type", proposalTypes)
    .lt("expires_at", new Date().toISOString());
  if (expirationResult.error) throw expirationResult.error;

  const { data, error } = await adminClient
    .from("financial_proposals")
    .select("id, proposal_type, status, payload, expires_at")
    .eq("organization_id", organizationId)
    .eq("created_by", userId)
    .in("proposal_type", proposalTypes)
    .order("created_at", { ascending: false })
    .limit(5);
  if (error) throw error;
  return ((data ?? []) as RegistrationRow[]).map(toResponse);
}
