import type { Session } from "@supabase/supabase-js";
import type { BillingDocument, BillingInput, BillingOptions } from "@aires/shared";
import { authorizedRequest } from "./api";

export const billingApi = {
  list: (session: Session, before?: number) =>
    authorizedRequest<{ draft: BillingDocument | null; history: BillingDocument[] }>(
      `/api/billing${before === undefined ? "" : `?before=${before}`}`,
      session,
    ),
  options: (session: Session) => authorizedRequest<BillingOptions>("/api/billing/options", session),
  save: (session: Session, input: BillingInput, draft: BillingDocument | null) =>
    authorizedRequest<BillingDocument>(
      draft ? `/api/billing/${draft.id}` : "/api/billing",
      session,
      {
        method: draft ? "PATCH" : "POST",
        body: JSON.stringify(draft ? { input, version: draft.version } : input),
      },
    ),
  action: (session: Session, document: BillingDocument, action: "issue" | "cancel" | "correct") =>
    authorizedRequest<BillingDocument>(`/api/billing/${document.id}/${action}`, session, {
      method: "POST",
      body: JSON.stringify({ version: document.version, confirmed: true }),
    }),
  interpret: (session: Session, message: string, requestId: string) =>
    authorizedRequest<{
      answer: string;
      draft?: BillingDocument | null;
      document?: BillingDocument;
    }>("/api/billing/interpret", session, {
      method: "POST",
      body: JSON.stringify({ message, requestId }),
    }),
  async download(session: Session, document: BillingDocument) {
    const response = await fetch(
      `${import.meta.env.VITE_API_URL ?? ""}/api/billing/${document.id}/pdf`,
      {
        headers: { authorization: `Bearer ${session.access_token}` },
        cache: "no-store",
      },
    );
    if (!response.ok) throw new Error("Não foi possível baixar o faturamento.");
    const url = URL.createObjectURL(await response.blob());
    const anchor = window.document.createElement("a");
    anchor.href = url;
    anchor.download = `faturamento-aires-${document.number}.pdf`;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  },
};

export const isBillingMessage = (message: string) =>
  /\b(?:faturamento|fatura|mediç(?:ão|ões))\b/i.test(message);
