import { randomUUID } from "node:crypto";
import {
  Router,
  raw,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { z } from "zod";
import type {
  AssistantMessageResponse,
  ConfirmAssistantFinancialProposalResponse,
} from "@aires/shared";
import { config } from "../config.js";
import { AppError } from "../errors.js";
import { allowRoles, requireAuth } from "../middleware/auth.js";
import {
  createAssistantModelClient,
  localAssistantRefusal,
  localAssistantSecurityRefusal,
  runAssistantTurn,
} from "../ai/assistant-service.js";
import { isFinancialActionRequest } from "../ai/interpret-financial-action.js";
import { isRegistrationActionRequest } from "../ai/interpret-registration-action.js";
import { isMemoryEstimateRequest } from "../ai/interpret-memory-estimate.js";
import { loadAppSnapshot } from "../services/app-snapshot.js";
import {
  clearAssistantHistory,
  getMonthlyTokenUsage,
  loadAssistantHistory,
  recordAssistantUsage,
  saveAssistantHistory,
} from "../services/assistant-store.js";
import {
  createAudioTranscriptionClient,
  transcriptionFileLimit,
  validateAudioUpload,
} from "../ai/audio-transcription.js";
import {
  cancelAssistantFinancialProposal,
  createAssistantFinancialProposal,
  listAssistantFinancialProposals,
} from "../services/assistant-financial-proposals.js";
import { adminClient } from "../supabase.js";
import {
  createAssistantRegistrationProposal,
  listAssistantRegistrationProposals,
} from "../services/assistant-registration-proposals.js";
import {
  handleAssistantMemoryEstimate,
  listAssistantMemoryProposals,
} from "../services/assistant-memory-estimates.js";

export const assistantRouter = Router();
const requestSchema = z.object({ message: z.string().trim().min(2).max(1_000) });
const rateBuckets = new Map<string, number[]>();
const transcriptionRateBuckets = new Map<string, number[]>();
const activeTranscriptions = new Set<string>();
const audioBodyParser = raw({ type: () => true, limit: transcriptionFileLimit() });
const writableRoles = ["owner", "admin", "finance"] as const;

export const assistantProposalConfirmationMessage = (proposalType: string): string =>
  ({
    worker_advance: "Vale / adiantamento confirmado e registrado com sucesso.",
    expense: "Despesa confirmada e registrada com sucesso.",
    client_registration: "Cliente confirmado e cadastrado com sucesso.",
    project_registration: "Obra confirmada e cadastrada com sucesso.",
    client_project_registration: "Cliente e obra confirmados e cadastrados com sucesso.",
    memory_create: "Memória confirmada e guardada com sucesso.",
    memory_update: "Memória confirmada e atualizada com sucesso.",
    memory_archive: "Memória confirmada e arquivada com sucesso.",
    memory_delete: "Memória confirmada e removida com sucesso.",
    estimate_save: "Orçamento confirmado e salvo com sucesso.",
  })[proposalType] ?? "Proposta confirmada com sucesso.";

export function consumeAssistantRateLimit(key: string, now = Date.now()): boolean {
  const cutoff = now - 60_000;
  const recent = (rateBuckets.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
  if (recent.length >= config.AI_RATE_LIMIT_PER_MINUTE) return false;
  recent.push(now);
  rateBuckets.set(key, recent);
  return true;
}

export function consumeTranscriptionRateLimit(key: string, now = Date.now()): boolean {
  const cutoff = now - 60_000;
  const recent = (transcriptionRateBuckets.get(key) ?? []).filter(
    (timestamp) => timestamp > cutoff,
  );
  if (recent.length >= config.AI_TRANSCRIPTION_RATE_LIMIT_PER_MINUTE) return false;
  recent.push(now);
  transcriptionRateBuckets.set(key, recent);
  return true;
}

function rejectOversizedAudio(req: Request, _res: Response, next: NextFunction): void {
  const declaredLength = Number(req.header("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > transcriptionFileLimit()) {
    next(new AppError(413, "audio_too_large", "O áudio ultrapassa o limite permitido."));
    return;
  }
  next();
}

const parseAudioBody: RequestHandler = (req, res, next) => {
  audioBodyParser(req, res, (error) => {
    if (
      error &&
      typeof error === "object" &&
      "type" in error &&
      error.type === "entity.too.large"
    ) {
      next(new AppError(413, "audio_too_large", "O áudio ultrapassa o limite permitido."));
      return;
    }
    next(error);
  });
};

export function mapAssistantError(error: unknown): AppError {
  const name = error instanceof Error ? error.name : "unknown";
  if (name.includes("Timeout") || name === "AbortError")
    return new AppError(
      504,
      "ai_timeout",
      "O Assistente demorou além do esperado. Tente novamente.",
    );
  if (name.includes("RateLimit"))
    return new AppError(
      429,
      "ai_provider_rate_limited",
      "O serviço de IA está temporariamente ocupado. Tente novamente em instantes.",
    );
  if (error instanceof Error && error.message === "assistant_tool_limit")
    return new AppError(
      422,
      "ai_tool_limit",
      "A consulta ficou complexa demais. Faça uma pergunta mais específica.",
    );
  return new AppError(
    502,
    "ai_unavailable",
    "Não foi possível consultar o Assistente Aires agora.",
  );
}

export function mapTranscriptionError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const name = error instanceof Error ? error.name : "unknown";
  if (name.includes("Timeout") || name === "AbortError")
    return new AppError(
      504,
      "transcription_timeout",
      "A transcrição demorou além do esperado. Tente novamente.",
    );
  if (name.includes("RateLimit"))
    return new AppError(
      429,
      "transcription_provider_rate_limited",
      "O serviço de transcrição está ocupado. Tente novamente em instantes.",
    );
  return new AppError(
    502,
    "transcription_unavailable",
    "Não foi possível transcrever o áudio agora.",
  );
}

assistantRouter.get("/", requireAuth, async (req, res) => {
  const history = await loadAssistantHistory(req.auth.organizationId, req.auth.user.id);
  res.json({ enabled: Boolean(config.OPENAI_API_KEY), messages: history });
});

assistantRouter.get("/proposals", requireAuth, async (req, res) => {
  const [financial, registrations, memories] = await Promise.all([
    listAssistantFinancialProposals(req.auth.organizationId, req.auth.user.id),
    listAssistantRegistrationProposals(req.auth.organizationId, req.auth.user.id),
    listAssistantMemoryProposals(req.auth.organizationId, req.auth.user.id),
  ]);
  res.json({ proposals: [...financial, ...registrations, ...memories] });
});

assistantRouter.post(
  "/proposals/:proposalId/cancel",
  requireAuth,
  allowRoles(...writableRoles),
  async (req, res) => {
    const proposalId = z.uuid().parse(req.params.proposalId);
    await cancelAssistantFinancialProposal(req.auth.organizationId, req.auth.user.id, proposalId);
    res.status(204).end();
  },
);

assistantRouter.post(
  "/proposals/:proposalId/confirm",
  requireAuth,
  allowRoles(...writableRoles),
  async (req, res) => {
    const proposalId = z.uuid().parse(req.params.proposalId);
    const idempotencyKey = z.uuid().parse(req.header("idempotency-key"));
    const { data: proposal, error: proposalError } = await adminClient
      .from("financial_proposals")
      .select("proposal_type, payload")
      .eq("id", proposalId)
      .eq("organization_id", req.auth.organizationId)
      .eq("created_by", req.auth.user.id)
      .maybeSingle();
    if (proposalError) throw proposalError;
    const supportedTypes = [
      "worker_advance",
      "expense",
      "client_registration",
      "project_registration",
      "client_project_registration",
      "memory_create",
      "memory_update",
      "memory_archive",
      "memory_delete",
      "estimate_save",
    ];
    if (!proposal || !supportedTypes.includes(proposal.proposal_type))
      throw new AppError(404, "proposal_not_found", "Proposta não encontrada.");
    const payload = proposal.payload as Record<string, unknown>;
    if (payload.version !== 1)
      throw new AppError(409, "proposal_version_invalid", "A versão da proposta é inválida.");

    const memoryTypes = [
      "memory_create",
      "memory_update",
      "memory_archive",
      "memory_delete",
      "estimate_save",
    ];
    const rpcName = memoryTypes.includes(proposal.proposal_type)
      ? "confirm_memory_estimate_proposal"
      : proposal.proposal_type.endsWith("_registration")
        ? "confirm_registration_proposal"
        : proposal.proposal_type === "worker_advance"
          ? "confirm_assistant_advance_proposal"
          : "confirm_expense_proposal";
    const { data, error } = await adminClient.rpc(rpcName, {
      p_proposal_id: proposalId,
      p_actor_user_id: req.auth.user.id,
      p_organization_id: req.auth.organizationId,
      p_idempotency_key: idempotencyKey,
    });
    if (error) {
      if (error.message.includes("proposal_expired"))
        throw new AppError(409, "proposal_expired", "A proposta expirou. Crie outra.");
      if (error.message.includes("proposal_unavailable"))
        throw new AppError(409, "proposal_unavailable", "A proposta não pode ser confirmada.");
      if (error.message.includes("idempotency_conflict"))
        throw new AppError(
          409,
          "idempotency_conflict",
          "Esta confirmação conflita com outra operação.",
        );
      if (error.message.includes("duplicate_client"))
        throw new AppError(409, "duplicate_client", "Esse cliente já está cadastrado.");
      if (error.message.includes("duplicate_project"))
        throw new AppError(409, "duplicate_project", "Essa obra já está cadastrada.");
      if (error.message.includes("memory_version_conflict"))
        throw new AppError(
          409,
          "memory_version_conflict",
          "A memória mudou depois desta prévia. Prepare uma nova proposta.",
        );
      if (error.message.includes("memory_unavailable"))
        throw new AppError(409, "memory_unavailable", "A memória não está mais disponível.");
      if (error.message.includes("duplicate_memory"))
        throw new AppError(409, "duplicate_memory", "Já existe uma memória com esse assunto.");
      throw error;
    }
    const result = data as {
      entry_id?: string;
      advance_id?: string;
      proposal_id: string;
      idempotency_key: string;
      already_processed: boolean;
      confirmed_at: string;
    };
    const confirmationMessage = assistantProposalConfirmationMessage(proposal.proposal_type);
    if (!result.already_processed) {
      try {
        const history = await loadAssistantHistory(req.auth.organizationId, req.auth.user.id);
        await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
          ...history,
          { role: "assistant", content: confirmationMessage },
        ]);
      } catch (error) {
        console.warn("Falha ao registrar confirmação no histórico do assistente", {
          proposalId,
          organizationId: req.auth.organizationId,
          userId: req.auth.user.id,
          name: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    const body: ConfirmAssistantFinancialProposalResponse = {
      entryId: result.entry_id ?? result.advance_id!,
      proposalId: result.proposal_id,
      idempotencyKey: result.idempotency_key,
      alreadyProcessed: result.already_processed,
      confirmedAt: result.confirmed_at,
      message: confirmationMessage,
    };
    res.json(body);
  },
);

assistantRouter.delete("/", requireAuth, async (req, res) => {
  await clearAssistantHistory(req.auth.organizationId, req.auth.user.id);
  res.status(204).end();
});

assistantRouter.post(
  "/transcribe",
  requireAuth,
  rejectOversizedAudio,
  parseAudioBody,
  async (req, res) => {
    const key = `${req.auth.organizationId}:${req.auth.user.id}`;
    if (!consumeTranscriptionRateLimit(key))
      throw new AppError(
        429,
        "transcription_rate_limited",
        "Muitas transcrições em pouco tempo. Aguarde um minuto.",
      );
    if (activeTranscriptions.has(key))
      throw new AppError(
        409,
        "transcription_in_progress",
        "Já existe uma transcrição em andamento.",
      );

    const client = createAudioTranscriptionClient();
    if (!client)
      throw new AppError(
        503,
        "ai_not_configured",
        "A transcrição ainda não foi configurada neste ambiente.",
      );
    const operationId = randomUUID();
    let validatedDurationSeconds: number | null = null;
    activeTranscriptions.add(key);
    try {
      const audio = await validateAudioUpload(req.body as Buffer, req.header("content-type"));
      validatedDurationSeconds = Math.round(audio.durationSeconds * 10) / 10;
      const result = await client.transcribe(audio);
      console.info("Transcrição de áudio concluída", {
        operationId,
        organizationId: req.auth.organizationId,
        userId: req.auth.user.id,
        model: config.OPENAI_TRANSCRIPTION_MODEL,
        durationSeconds: validatedDurationSeconds,
        bytes: audio.buffer.length,
        usage: result.usage,
        status: "success",
        occurredAt: new Date().toISOString(),
      });
      res.json({ text: result.text, operationId, durationSeconds: validatedDurationSeconds });
    } catch (error) {
      const name = error instanceof Error ? error.name : "unknown";
      console.warn("Falha na transcrição de áudio", {
        operationId,
        organizationId: req.auth.organizationId,
        userId: req.auth.user.id,
        model: config.OPENAI_TRANSCRIPTION_MODEL,
        durationSeconds: validatedDurationSeconds,
        name,
        status: "error",
        occurredAt: new Date().toISOString(),
      });
      throw mapTranscriptionError(error);
    } finally {
      activeTranscriptions.delete(key);
    }
  },
);

assistantRouter.post("/messages", requireAuth, async (req, res) => {
  const { message } = requestSchema.parse(req.body);
  const rateKey = `${req.auth.organizationId}:${req.auth.user.id}`;
  if (!consumeAssistantRateLimit(rateKey))
    throw new AppError(
      429,
      "ai_rate_limited",
      "Muitas consultas em pouco tempo. Aguarde um minuto e tente novamente.",
    );

  const history = await loadAssistantHistory(req.auth.organizationId, req.auth.user.id);
  const securityRefusal = localAssistantSecurityRefusal(message);
  if (securityRefusal) {
    await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
      ...history,
      { role: "user", content: message },
      { role: "assistant", content: securityRefusal },
    ]);
    res.json({ answer: securityRefusal } satisfies AssistantMessageResponse);
    return;
  }

  if (isFinancialActionRequest(message)) {
    if (!writableRoles.includes(req.auth.role as (typeof writableRoles)[number]))
      throw new AppError(403, "insufficient_role", "Você não pode preparar lançamentos.");
    const monthlyUsage = await getMonthlyTokenUsage(req.auth.organizationId);
    if (monthlyUsage >= config.AI_MONTHLY_TOKEN_BUDGET)
      throw new AppError(429, "ai_budget_reached", "O limite mensal do Assistente foi atingido.");
    try {
      const proposal = await createAssistantFinancialProposal({
        organizationId: req.auth.organizationId,
        userId: req.auth.user.id,
        message,
      });
      const answer = "Preparei a proposta abaixo. Confira todos os dados antes de confirmar.";
      await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
        ...history,
        { role: "user", content: message },
        { role: "assistant", content: answer },
      ]);
      res.json({ answer, proposal } satisfies AssistantMessageResponse);
      return;
    } catch (error) {
      if (error instanceof AppError && [409, 422].includes(error.status)) {
        await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
          ...history,
          { role: "user", content: message },
          { role: "assistant", content: error.message },
        ]);
        res.json({ answer: error.message } satisfies AssistantMessageResponse);
        return;
      }
      if (error instanceof AppError) throw error;
      throw mapAssistantError(error);
    }
  }

  if (isRegistrationActionRequest(message)) {
    if (!writableRoles.includes(req.auth.role as (typeof writableRoles)[number]))
      throw new AppError(403, "insufficient_role", "Você não pode preparar cadastros.");
    const monthlyUsage = await getMonthlyTokenUsage(req.auth.organizationId);
    if (monthlyUsage >= config.AI_MONTHLY_TOKEN_BUDGET)
      throw new AppError(429, "ai_budget_reached", "O limite mensal do Assistente foi atingido.");
    try {
      const proposal = await createAssistantRegistrationProposal({
        organizationId: req.auth.organizationId,
        userId: req.auth.user.id,
        message,
      });
      const answer = "Preparei o cadastro abaixo. Confira os dados antes de confirmar.";
      await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
        ...history,
        { role: "user", content: message },
        { role: "assistant", content: answer },
      ]);
      res.json({ answer, proposal } satisfies AssistantMessageResponse);
      return;
    } catch (error) {
      if (error instanceof AppError && [409, 422].includes(error.status)) {
        await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
          ...history,
          { role: "user", content: message },
          { role: "assistant", content: error.message },
        ]);
        res.json({ answer: error.message } satisfies AssistantMessageResponse);
        return;
      }
      if (error instanceof AppError) throw error;
      throw mapAssistantError(error);
    }
  }

  if (isMemoryEstimateRequest(message)) {
    const monthlyUsage = await getMonthlyTokenUsage(req.auth.organizationId);
    if (monthlyUsage >= config.AI_MONTHLY_TOKEN_BUDGET)
      throw new AppError(429, "ai_budget_reached", "O limite mensal do Assistente foi atingido.");
    try {
      const result = await handleAssistantMemoryEstimate({
        organizationId: req.auth.organizationId,
        userId: req.auth.user.id,
        message,
        canWrite: writableRoles.includes(req.auth.role as (typeof writableRoles)[number]),
      });
      await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
        ...history,
        { role: "user", content: message },
        { role: "assistant", content: result.answer },
      ]);
      res.json(result satisfies AssistantMessageResponse);
      return;
    } catch (error) {
      if (error instanceof AppError && [404, 409, 422].includes(error.status)) {
        await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
          ...history,
          { role: "user", content: message },
          { role: "assistant", content: error.message },
        ]);
        res.json({ answer: error.message } satisfies AssistantMessageResponse);
        return;
      }
      if (error instanceof AppError) throw error;
      throw mapAssistantError(error);
    }
  }

  const refusal = localAssistantRefusal(message);
  if (refusal) {
    await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
      ...history,
      { role: "user", content: message },
      { role: "assistant", content: refusal },
    ]);
    res.json({ answer: refusal });
    return;
  }

  const client = createAssistantModelClient();
  if (!client)
    throw new AppError(
      503,
      "ai_not_configured",
      "O Assistente Aires ainda não foi configurado neste ambiente.",
    );
  const monthlyUsage = await getMonthlyTokenUsage(req.auth.organizationId);
  if (monthlyUsage >= config.AI_MONTHLY_TOKEN_BUDGET)
    throw new AppError(
      429,
      "ai_budget_reached",
      "O limite mensal do Assistente Aires foi atingido.",
    );

  try {
    const snapshot = await loadAppSnapshot(req.auth.organizationId, req.auth.role);
    const result = await runAssistantTurn({ message, history, snapshot, client });
    await Promise.all([
      saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [
        ...history,
        { role: "user", content: message },
        { role: "assistant", content: result.answer },
      ]),
      recordAssistantUsage(req.auth.organizationId, result.usage),
    ]);
    res.json({ answer: result.answer });
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    console.warn("Falha segura no Assistente Aires", {
      name,
      organizationId: req.auth.organizationId,
      userId: req.auth.user.id,
    });
    throw mapAssistantError(error);
  }
});
