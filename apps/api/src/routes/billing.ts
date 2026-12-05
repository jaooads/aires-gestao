import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Router, type Request } from "express";
import { z } from "zod";
import { interpretBilling } from "../ai/interpret-billing.js";
import { config } from "../config.js";
import { AppError } from "../errors.js";
import { allowRoles, requireAuth } from "../middleware/auth.js";
import { getMonthlyTokenUsage, recordAssistantUsage } from "../services/assistant-store.js";
import { billingInput } from "../services/billing-calculations.js";
import { applyBillingOperation } from "../services/billing-operation.js";
import {
  activeBilling,
  billingDocument,
  billingHistory,
  billingOptions,
  changeBilling,
  downloadBilling,
  issueBilling,
  prepareBilling,
} from "../services/billing-store.js";
import { adminClient } from "../supabase.js";
import { consumeAssistantRateLimit, mapAssistantError } from "./assistant.js";

export const billingRouter = Router();
const actor = (req: Request) => ({ org: req.auth.organizationId, user: req.auth.user.id });
const uuid = z.uuid();
const version = z.number().int().positive();
const explicit = z.object({ version, confirmed: z.literal(true) }).strict();

billingRouter.use(requireAuth, allowRoles("owner", "admin", "finance"), (_req, res, next) => {
  res.setHeader("Cache-Control", "private, no-store");
  next();
});
billingRouter.get("/", async (req, res) => {
  const current = actor(req);
  const before = z.coerce.number().int().positive().optional().parse(req.query.before);
  const [draft, history] = await Promise.all([
    activeBilling(current),
    billingHistory(current, before),
  ]);
  res.json({ draft, history });
});
billingRouter.get("/options", async (req, res) => {
  res.json(await billingOptions(actor(req)));
});
billingRouter.post("/", async (req, res) => {
  const current = actor(req);
  const details = await prepareBilling(current, billingInput.parse(req.body));
  res.status(201).json(await changeBilling(current, { action: "create", details }));
});
billingRouter.patch("/:id", async (req, res) => {
  const current = actor(req);
  const input = z.object({ version, input: billingInput }).strict().parse(req.body);
  const id = uuid.parse(req.params.id);
  const details = await prepareBilling(current, input.input);
  res.json(await changeBilling(current, { action: "edit", id, version: input.version, details }));
});
billingRouter.post("/:id/issue", async (req, res) => {
  const input = explicit.parse(req.body);
  res.json(await issueBilling(actor(req), uuid.parse(req.params.id), input.version));
});
billingRouter.post("/:id/cancel", async (req, res) => {
  const input = explicit.parse(req.body);
  res.json(
    await changeBilling(actor(req), {
      action: "cancel",
      id: uuid.parse(req.params.id),
      version: input.version,
    }),
  );
});
billingRouter.post("/:id/correct", async (req, res) => {
  const input = explicit.parse(req.body);
  res
    .status(201)
    .json(
      await changeBilling(actor(req), {
        action: "correct",
        id: uuid.parse(req.params.id),
        version: input.version,
      }),
    );
});
billingRouter.get("/:id/pdf", async (req, res) => {
  const result = await downloadBilling(actor(req), uuid.parse(req.params.id));
  res.attachment(`faturamento-aires-${result.number}.pdf`).type("application/pdf").send(result.pdf);
});

billingRouter.post("/interpret", async (req, res) => {
  const { message, requestId } = z
    .object({ message: z.string().trim().min(1).max(1000), requestId: uuid })
    .strict()
    .parse(req.body);
  const current = actor(req);
  const identity = { organization_id: current.org, user_id: current.user, request_id: requestId };
  const fingerprint = createHash("sha256").update(message).digest("hex");
  const command = () => adminClient.from("billing_commands");
  const { data: previous, error: lookupError } = await command()
    .select("fingerprint,response")
    .match(identity)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (previous) {
    if (previous.fingerprint !== fingerprint || !previous.response)
      throw new AppError(
        409,
        "billing_request_conflict",
        "Esta solicitação está em processamento ou foi reutilizada.",
      );
    res.json(
      "id" in previous.response
        ? { answer: "Rascunho atualizado.", draft: await activeBilling(current) }
        : previous.response,
    );
    return;
  }
  if (!consumeAssistantRateLimit(`${current.org}:${current.user}`))
    throw new AppError(429, "ai_rate_limited", "Aguarde um minuto antes de enviar outra mensagem.");
  const [usage, settings] = await Promise.all([
    getMonthlyTokenUsage(current.org),
    adminClient
      .from("billing_settings")
      .select("monthly_token_limit")
      .eq("organization_id", current.org)
      .maybeSingle(),
  ]);
  if (settings.error) throw settings.error;
  if (usage >= (settings.data?.monthly_token_limit ?? config.AI_MONTHLY_TOKEN_BUDGET))
    throw new AppError(
      429,
      "ai_budget_reached",
      "O limite mensal da empresa foi atingido. Use a edição manual.",
    );
  const claim = await command().insert({ ...identity, fingerprint });
  if (claim.error?.code === "23505")
    throw new AppError(
      409,
      "billing_request_conflict",
      "Esta solicitação já está em processamento.",
    );
  if (claim.error) throw claim.error;
  const start = performance.now();
  let actionName = "unavailable";
  let tokens = 0;
  let status = "ok";
  const complete = async (result: {
    answer: string;
    document?: Awaited<ReturnType<typeof billingDocument>>;
  }) => {
    const { error } = await command().update({ response: result }).match(identity);
    if (error) throw error;
    res.json(result);
  };
  try {
    const draft = await activeBilling(current);
    const interpreted = await interpretBilling(message, draft);
    tokens = interpreted.usage.inputTokens + interpreted.usage.outputTokens;
    await recordAssistantUsage(current.org, interpreted.usage);
    const action = interpreted.action;
    actionName = action?.action ?? "clarify";
    if (!action || action.action === "clarify") {
      await complete({
        answer:
          action?.clarification?.slice(0, 400) ||
          "Informe a obra, a unidade, a quantidade e o preço dos serviços, ou um valor fechado.",
      });
      return;
    }
    if (action.action === "review_draft" || action.action === "request_issue") {
      await complete({
        answer: draft
          ? "Revise o rascunho e confirme a emissão pelo botão."
          : "Ainda não há um rascunho ativo.",
      });
      return;
    }
    if (action.action === "retrieve_document") {
      const number = action.documentNumber;
      if (number === null) {
        await complete({ answer: "Escolha o documento no histórico de faturamentos." });
        return;
      }
      const { data, error } = await adminClient
        .from("billing_documents")
        .select("id")
        .eq("organization_id", current.org)
        .eq("number", number)
        .maybeSingle();
      if (error) throw error;
      await complete(
        data
          ? {
              answer: `Encontrei o faturamento nº ${number}.`,
              document: await billingDocument(current, data.id),
            }
          : { answer: "Não encontrei esse número no histórico da empresa." },
      );
      return;
    }
    const projects =
      action.action === "create_draft" ? (await billingOptions(current)).projects : [];
    const input = applyBillingOperation(action, draft, projects);
    const details = await prepareBilling(current, input);
    const updated = await changeBilling(
      current,
      draft
        ? { action: "edit", id: draft.id, version: draft.version, details, request: requestId }
        : { action: "create", details, request: requestId },
    );
    res.json({ answer: "Rascunho atualizado. Confira os dados antes de emitir.", draft: updated });
  } catch (error) {
    status = "error";
    if (error instanceof AppError && error.status < 500) {
      const matches = (error.details as { matches?: Array<{ name: string }> } | undefined)?.matches;
      await complete({
        answer: [error.message, matches?.map(({ name }) => name).join(", ")]
          .filter(Boolean)
          .join(" "),
      });
    } else if (error instanceof z.ZodError) {
      await complete({
        answer: "Revise os dados dos itens. A quantidade aceita até três casas decimais.",
      });
    } else {
      await complete({
        answer:
          mapAssistantError(error).status === 429
            ? "O Assistente está com limite de consultas. Use a edição manual."
            : "Não consegui interpretar a mensagem. Seu rascunho permanece disponível para edição manual.",
      });
    }
  } finally {
    console.info("billing_interpretation", {
      action: actionName,
      status,
      tokens,
      durationMs: Math.round(performance.now() - start),
    });
  }
});
