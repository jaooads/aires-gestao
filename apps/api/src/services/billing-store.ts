import type { BillingDetails, BillingDocument, BillingInput, BillingOptions } from "@aires/shared";
import { AppError } from "../errors.js";
import { adminClient } from "../supabase.js";
import { billingInput, calculateBilling } from "./billing-calculations.js";
import { renderBillingPdf } from "./billing-pdf.js";

export type BillingActor = { org: string; user: string };
const columns = "id,previous_id,status,version,number,issued_at,details";
const missing = () => new AppError(404, "billing_not_found", "Faturamento não encontrado.");

export async function activeBilling({ org, user }: BillingActor) {
  const { data, error } = await adminClient
    .from("billing_documents")
    .select(columns)
    .eq("organization_id", org)
    .eq("created_by", user)
    .eq("status", "draft")
    .maybeSingle();
  if (error) throw error;
  return data as BillingDocument | null;
}

export async function billingDocument({ org, user }: BillingActor, id: string) {
  const { data, error } = await adminClient
    .from("billing_documents")
    .select(`${columns},created_by`)
    .eq("organization_id", org)
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data || (data.status === "draft" && data.created_by !== user)) throw missing();
  return data as BillingDocument;
}

export async function billingOptions({ org }: BillingActor): Promise<BillingOptions> {
  const [projects, clients, contracts] = await Promise.all([
    adminClient
      .from("projects")
      .select("id,name,client_id")
      .eq("organization_id", org)
      .order("name")
      .limit(1000),
    adminClient
      .from("clients")
      .select("id,name")
      .eq("organization_id", org)
      .order("name")
      .limit(1000),
    adminClient
      .from("contracts")
      .select("id,name,project_id")
      .eq("organization_id", org)
      .order("name")
      .limit(1000),
  ]);
  for (const response of [projects, clients, contracts]) if (response.error) throw response.error;
  return { projects: projects.data!, clients: clients.data!, contracts: contracts.data! };
}

export async function prepareBilling(
  { org }: BillingActor,
  data: BillingInput,
): Promise<BillingDetails> {
  const input = billingInput.parse(data);
  const totals = calculateBilling(input.items);
  const [organization, project, settings] = await Promise.all([
    adminClient.from("organizations").select("name").eq("id", org).single(),
    adminClient
      .from("projects")
      .select("name,address,client_id,client_name")
      .eq("organization_id", org)
      .eq("id", input.projectId)
      .maybeSingle(),
    adminClient
      .from("billing_settings")
      .select("issuer_tax_id,issuer_address,issuer_phone")
      .eq("organization_id", org)
      .maybeSingle(),
  ]);
  if (organization.error) throw organization.error;
  if (project.error) throw project.error;
  if (settings.error) throw settings.error;
  if (!project.data) throw new AppError(422, "billing_project", "Selecione uma obra cadastrada.");
  const clientId = input.clientId ?? (project.data.client_id as string | null);
  const [client, contract] = await Promise.all([
    clientId
      ? adminClient
          .from("clients")
          .select("name,address")
          .eq("organization_id", org)
          .eq("id", clientId)
          .maybeSingle()
      : null,
    input.contractId
      ? adminClient
          .from("contracts")
          .select("name")
          .eq("organization_id", org)
          .eq("id", input.contractId)
          .eq("project_id", input.projectId)
          .maybeSingle()
      : null,
  ]);
  for (const result of [client, contract]) {
    if (result?.error) throw result.error;
    if (result && !result.data)
      throw new AppError(
        422,
        "billing_link",
        "Cliente ou contrato inválido para este faturamento.",
      );
  }
  const legacyClient =
    project.data.client_name === "Cliente não informado" ? null : project.data.client_name;
  return {
    ...input,
    ...totals,
    clientId,
    organizationName: organization.data.name,
    ...(settings.data?.issuer_tax_id ? { issuerTaxId: settings.data.issuer_tax_id } : {}),
    ...(settings.data?.issuer_address ? { issuerAddress: settings.data.issuer_address } : {}),
    ...(settings.data?.issuer_phone ? { issuerPhone: settings.data.issuer_phone } : {}),
    projectName: project.data.name,
    projectAddress: project.data.address,
    clientName: client?.data?.name ?? legacyClient ?? null,
    clientAddress: client?.data?.address ?? null,
    contractName: contract?.data?.name ?? null,
  };
}

type Mutation = {
  action: "create" | "edit" | "issue" | "cancel" | "correct";
  id?: string;
  version?: number;
  details?: BillingDetails;
  request?: string;
  number?: number;
  pdf?: string;
  issuedAt?: string;
};

export async function changeBilling(
  actor: BillingActor,
  mutation: Mutation,
): Promise<BillingDocument> {
  const { data, error } = await adminClient.rpc("change_billing_document", {
    p_org: actor.org,
    p_actor: actor.user,
    p_action: mutation.action,
    p_id: mutation.id,
    p_version: mutation.version,
    p_details: mutation.details,
    p_number: mutation.number,
    p_pdf: mutation.pdf,
    p_issued_at: mutation.issuedAt,
    p_request: mutation.request,
  });
  if (error?.message === "billing_not_found") throw missing();
  if (error?.message === "billing_forbidden")
    throw new AppError(
      403,
      "billing_forbidden",
      "Você não tem permissão para alterar este faturamento.",
    );
  if (error?.message === "billing_number_conflict")
    throw new AppError(
      409,
      "billing_number_conflict",
      "Outro faturamento foi emitido agora. Tente novamente.",
    );
  if (error?.message === "billing_conflict" || error?.code === "23505")
    throw new AppError(
      409,
      "billing_conflict",
      "Há um rascunho ativo ou o documento mudou. Atualize a revisão.",
    );
  if (error) {
    console.error("billing_mutation_failed", { action: mutation.action, code: error.code });
    throw new AppError(500, "billing_write_failed", "Não foi possível gravar o faturamento.");
  }
  const { id, previous_id, status, version, number, issued_at, details } = data as BillingDocument;
  return { id, previous_id, status, version, number, issued_at, details };
}

export function billingEditable(details: BillingDetails): BillingInput {
  const { projectId, clientId, contractId, fromDate, toDate, classification, items } = details;
  return {
    projectId,
    clientId,
    contractId,
    fromDate,
    toDate,
    classification,
    items: items.map(({ totalCents: _total, ...item }) => item),
  };
}

export async function issueBilling(actor: BillingActor, id: string, version: number) {
  const document = await billingDocument(actor, id);
  if (document.version !== version)
    throw new AppError(409, "billing_conflict", "A versão mudou. Revise antes de emitir.");
  if (document.number !== null) return document;
  if (document.status !== "draft")
    throw new AppError(409, "billing_conflict", "O rascunho foi cancelado.");
  const details = document.details;
  const totals = calculateBilling(billingInput.parse(billingEditable(details)).items);
  if (
    !totals.items.length ||
    !details.clientName ||
    !details.organizationName ||
    !details.projectName
  )
    throw new AppError(
      422,
      "billing_incomplete",
      "Informe o contratante, a obra e pelo menos um serviço.",
    );
  if (details.classification === "contract_charge" && !details.contractId)
    throw new AppError(422, "billing_incomplete", "Selecione o contrato da cobrança.");
  const snapshot = { ...details, ...totals };
  const issuedAt = new Date().toISOString();
  for (let attempt = 0; ; attempt++) {
    const { data, error } = await adminClient
      .from("billing_documents")
      .select("number")
      .eq("organization_id", actor.org)
      .not("number", "is", null)
      .order("number", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    const number = (data?.number ?? 0) + 1;
    const pdf = await renderBillingPdf(snapshot, number, issuedAt);
    try {
      return await changeBilling(actor, {
        action: "issue",
        id,
        version,
        details: snapshot,
        number,
        issuedAt,
        pdf: pdf.toString("base64"),
      });
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== "billing_number_conflict" || attempt === 2)
        throw error;
    }
  }
}

export async function billingHistory({ org }: BillingActor, before?: number) {
  let query = adminClient
    .from("billing_documents")
    .select(columns)
    .eq("organization_id", org)
    .not("number", "is", null);
  if (before !== undefined) query = query.lt("number", before);
  const { data, error } = await query.order("number", { ascending: false }).limit(20);
  if (error) throw error;
  return data as BillingDocument[];
}

export async function downloadBilling(actor: BillingActor, id: string) {
  const document = await billingDocument(actor, id);
  if (document.number === null) throw missing();
  const { data, error } = await adminClient
    .from("billing_files")
    .select("pdf")
    .eq("document_id", id)
    .single();
  if (error) throw error;
  const pdf = Buffer.from((data.pdf as string).slice(2), "hex");
  if (pdf.subarray(0, 5).toString() !== "%PDF-")
    throw new AppError(500, "billing_file_invalid", "O arquivo do faturamento está indisponível.");
  return { number: document.number, pdf };
}
