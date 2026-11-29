import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { AppError } from "../errors.js";
import { requireAuth } from "../middleware/auth.js";
import { createAssistantModelClient, localAssistantRefusal, runAssistantTurn } from "../ai/assistant-service.js";
import { loadAppSnapshot } from "../services/app-snapshot.js";
import { clearAssistantHistory, getMonthlyTokenUsage, loadAssistantHistory, recordAssistantUsage, saveAssistantHistory } from "../services/assistant-store.js";

export const assistantRouter = Router();
const requestSchema = z.object({ message: z.string().trim().min(2).max(1_000) });
const rateBuckets = new Map<string, number[]>();

export function consumeAssistantRateLimit(key: string, now = Date.now()): boolean {
  const cutoff = now - 60_000;
  const recent = (rateBuckets.get(key) ?? []).filter((timestamp) => timestamp > cutoff);
  if (recent.length >= config.AI_RATE_LIMIT_PER_MINUTE) return false;
  recent.push(now);
  rateBuckets.set(key, recent);
  return true;
}

export function mapAssistantError(error: unknown): AppError {
  const name = error instanceof Error ? error.name : "unknown";
  if (name.includes("Timeout") || name === "AbortError") return new AppError(504, "ai_timeout", "O Assistente demorou além do esperado. Tente novamente.");
  if (name.includes("RateLimit")) return new AppError(429, "ai_provider_rate_limited", "O serviço de IA está temporariamente ocupado. Tente novamente em instantes.");
  if (error instanceof Error && error.message === "assistant_tool_limit") return new AppError(422, "ai_tool_limit", "A consulta ficou complexa demais. Faça uma pergunta mais específica.");
  return new AppError(502, "ai_unavailable", "Não foi possível consultar o Assistente Aires agora.");
}

assistantRouter.get("/", requireAuth, async (req, res) => {
  const history = await loadAssistantHistory(req.auth.organizationId, req.auth.user.id);
  res.json({ enabled: Boolean(config.OPENAI_API_KEY), messages: history });
});

assistantRouter.delete("/", requireAuth, async (req, res) => {
  await clearAssistantHistory(req.auth.organizationId, req.auth.user.id);
  res.status(204).end();
});

assistantRouter.post("/messages", requireAuth, async (req, res) => {
  const { message } = requestSchema.parse(req.body);
  const rateKey = `${req.auth.organizationId}:${req.auth.user.id}`;
  if (!consumeAssistantRateLimit(rateKey)) throw new AppError(429, "ai_rate_limited", "Muitas consultas em pouco tempo. Aguarde um minuto e tente novamente.");

  const history = await loadAssistantHistory(req.auth.organizationId, req.auth.user.id);
  const refusal = localAssistantRefusal(message);
  if (refusal) {
    await saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [...history, { role: "user", content: message }, { role: "assistant", content: refusal }]);
    res.json({ answer: refusal });
    return;
  }

  const client = createAssistantModelClient();
  if (!client) throw new AppError(503, "ai_not_configured", "O Assistente Aires ainda não foi configurado neste ambiente.");
  const monthlyUsage = await getMonthlyTokenUsage(req.auth.organizationId);
  if (monthlyUsage >= config.AI_MONTHLY_TOKEN_BUDGET) throw new AppError(429, "ai_budget_reached", "O limite mensal do Assistente Aires foi atingido.");

  try {
    const snapshot = await loadAppSnapshot(req.auth.organizationId, req.auth.role);
    const result = await runAssistantTurn({ message, history, snapshot, client });
    await Promise.all([
      saveAssistantHistory(req.auth.organizationId, req.auth.user.id, [...history, { role: "user", content: message }, { role: "assistant", content: result.answer }]),
      recordAssistantUsage(req.auth.organizationId, result.usage),
    ]);
    res.json({ answer: result.answer });
  } catch (error) {
    const name = error instanceof Error ? error.name : "unknown";
    console.warn("Falha segura no Assistente Aires", { name, organizationId: req.auth.organizationId, userId: req.auth.user.id });
    throw mapAssistantError(error);
  }
});
