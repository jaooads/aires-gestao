import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import type {
  BillingDocument,
  BillingInput,
  BillingItemInput,
  BillingOptions,
} from "@aires/shared";
import { billingApi } from "../lib/billing";
import "./BillingPanel.css";

const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const brl = (cents: number) => money.format(cents / 100);
const date = (value: string) => value.split("-").reverse().join("/");
const classifications = {
  measurement: "Medição",
  contract_charge: "Cobrança contratual",
  additional: "Cobrança adicional",
};
const states = {
  draft: "Rascunho",
  issued: "Emitido",
  replaced: "Substituído",
  cancelled: "Cancelado",
};
type EditableItem = Omit<BillingItemInput, "unitPriceCents" | "flatCents"> & {
  amount: string;
  flat: boolean;
};
type Editor = Omit<BillingInput, "items"> & { items: EditableItem[] };

function editable(document: BillingDocument | null): Editor {
  if (!document) {
    return {
      projectId: "",
      clientId: null,
      contractId: null,
      fromDate: null,
      toDate: null,
      classification: "measurement",
      items: [],
    };
  }
  const { projectId, clientId, contractId, fromDate, toDate, classification, items } =
    document.details;
  return {
    projectId,
    clientId,
    contractId,
    fromDate,
    toDate,
    classification,
    items: items.map((item) => ({
      id: item.id,
      description: item.description,
      quantity: item.quantity,
      unit: item.unit,
      amount: ((item.flatCents ?? item.unitPriceCents ?? 0) / 100).toFixed(2).replace(".", ","),
      flat: item.flatCents !== null,
    })),
  };
}

function parseAmount(value: string) {
  const normalized = value.trim();
  if (!/^\d{1,8}(?:[.,]\d{1,2})?$/.test(normalized))
    throw new Error("Informe os valores em reais, por exemplo 125,50.");
  const [whole, fraction = ""] = normalized.replace(",", ".").split(".");
  return Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
}

export function BillingPanel({
  session,
  draft,
  onDraft,
  selected,
  busyChat,
}: {
  session: Session;
  draft: BillingDocument | null;
  onDraft: (document: BillingDocument | null) => void;
  selected: BillingDocument | null;
  busyChat: boolean;
}) {
  const [history, setHistory] = useState<BillingDocument[]>([]);
  const [options, setOptions] = useState<BillingOptions | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [editingDraft, setEditingDraft] = useState<BillingDocument | null>(null);
  const [review, setReview] = useState<BillingDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const [notice, setNotice] = useState("");
  const historyDetails = useRef<HTMLDetailsElement>(null);
  const locked = busy || busyChat;

  useEffect(() => {
    let current = true;
    void billingApi
      .list(session)
      .then((result) => {
        if (!current) return;
        onDraft(result.draft);
        setHistory(result.history);
        setMore(result.history.length === 20);
      })
      .catch((reason) => {
        if (current) setError(reason.message);
      });
    return () => {
      current = false;
    };
  }, [onDraft, session]);

  useEffect(() => {
    if (selected && historyDetails.current) historyDetails.current.open = true;
  }, [selected]);

  async function run(operation: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Não foi possível concluir o faturamento.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function loadHistory(before?: number) {
    const result = await billingApi.list(session, before);
    onDraft(result.draft);
    setHistory((current) =>
      before === undefined ? result.history : [...current, ...result.history],
    );
    setMore(result.history.length === 20);
  }

  const open = () =>
    void run(async () => {
      setOptions(options ?? (await billingApi.options(session)));
      setEditingDraft(draft);
      setEditor(editable(draft));
      setReview(null);
    });

  const save = (event: FormEvent) => {
    event.preventDefault();
    if (!editor) return;
    void run(async () => {
      const items = editor.items.map(({ id, description, quantity, unit, amount, flat }) => {
        const cents = parseAmount(amount);
        return {
          id,
          description,
          quantity: flat ? null : quantity,
          unit: flat ? null : unit,
          unitPriceCents: flat ? null : cents,
          flatCents: flat ? cents : null,
        };
      });
      const updated = await billingApi.save(session, { ...editor, items }, editingDraft);
      onDraft(updated);
      setEditor(null);
      setReview(null);
      setNotice("Rascunho salvo.");
    });
  };

  const act = (document: BillingDocument, action: "issue" | "cancel" | "correct") => {
    if (
      action === "cancel" &&
      !window.confirm(
        document.number ? `Cancelar o faturamento nº ${document.number}?` : "Cancelar o rascunho?",
      )
    )
      return;
    void run(async () => {
      const updated = await billingApi.action(session, document, action);
      setReview(null);
      if (action === "correct") onDraft(updated);
      else {
        setEditor(null);
        if (action === "cancel" && !document.number) onDraft(null);
        else {
          await loadHistory();
          if (historyDetails.current) historyDetails.current.open = true;
        }
      }
      setNotice(
        action === "issue"
          ? `Faturamento nº ${updated.number} emitido.`
          : action === "correct"
            ? "Rascunho de correção criado."
            : "Faturamento cancelado.",
      );
    });
  };

  function editItem(id: string, change: Partial<EditableItem>) {
    setEditor(
      (current) =>
        current && {
          ...current,
          items: current.items.map((item) => (item.id === id ? { ...item, ...change } : item)),
        },
    );
  }

  return (
    <section className="content-card billing-panel" aria-label="Faturamentos">
      <h2>Faturamentos</h2>
      {error && (
        <p role="alert" className="form-error">
          {error}{" "}
          <button
            type="button"
            disabled={locked}
            onClick={() =>
              void run(async () => {
                await loadHistory();
                setEditor(null);
                setReview(null);
              })
            }
          >
            Atualizar
          </button>
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {draft && (
        <div className="billing-review">
          <h3>{draft.details.projectName}</h3>
          <p>
            {draft.details.clientName ?? "Contratante pendente"} ·{" "}
            {classifications[draft.details.classification]} · versão {draft.version}
          </p>
          {draft.previous_id && (
            <p>Rascunho de correção. A emissão substituirá o documento anterior.</p>
          )}
          {(draft.details.fromDate || draft.details.toDate) && (
            <p>
              {draft.details.fromDate && `De ${date(draft.details.fromDate)} `}
              {draft.details.toDate && `até ${date(draft.details.toDate)}`}
            </p>
          )}
          <ul>
            {draft.details.items.map((item) => (
              <li key={item.id}>
                <span>
                  {item.description}
                  {item.quantity !== null && item.unitPriceCents !== null && (
                    <small>
                      {item.quantity.replace(".", ",")} {item.unit} × {brl(item.unitPriceCents)}
                    </small>
                  )}
                </span>
                <strong>{brl(item.totalCents)}</strong>
              </li>
            ))}
          </ul>
          <p>
            <strong>Total {brl(draft.details.totalCents)}</strong>
          </p>
        </div>
      )}
      {!editor && (
        <div className="billing-actions">
          <button type="button" className="secondary-button" disabled={locked} onClick={open}>
            {draft ? "Editar rascunho" : "Criar rascunho manual"}
          </button>
          {draft && (
            <>
              <button
                type="button"
                className="primary-button"
                disabled={locked || !draft.details.items.length || !draft.details.clientName}
                onClick={() => setReview(draft)}
              >
                Revisar emissão
              </button>
              <button
                type="button"
                className="secondary-button"
                disabled={locked}
                onClick={() => act(draft, "cancel")}
              >
                Cancelar rascunho
              </button>
            </>
          )}
        </div>
      )}
      {review && draft?.id === review.id && draft.version === review.version && (
        <div className="billing-review">
          <h3>Confirmar emissão</h3>
          <p>
            {review.details.organizationName} · {review.details.projectName} ·{" "}
            {review.details.clientName}
          </p>
          {review.details.issuerTaxId && <p>CNPJ {review.details.issuerTaxId}</p>}
          {review.details.issuerAddress && (
            <p>Endereço da empresa {review.details.issuerAddress}</p>
          )}
          {review.details.issuerPhone && <p>Telefone {review.details.issuerPhone}</p>}
          {review.details.projectAddress && <p>Endereço da obra {review.details.projectAddress}</p>}
          {review.details.clientAddress && (
            <p>Endereço do contratante {review.details.clientAddress}</p>
          )}
          {review.details.contractName && <p>Contrato {review.details.contractName}</p>}
          <p>Total {brl(review.details.totalCents)}. A emissão não registra recebimento.</p>
          <div className="billing-actions">
            <button
              type="button"
              className="primary-button"
              disabled={locked}
              onClick={() => act(review, "issue")}
            >
              Confirmar e emitir PDF
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={locked}
              onClick={() => setReview(null)}
            >
              Voltar
            </button>
          </div>
        </div>
      )}
      {editor && options && (
        <form className="billing-editor" onSubmit={save}>
          <label>
            Obra
            <select
              required
              value={editor.projectId}
              onChange={(event) => {
                const project = options.projects.find((item) => item.id === event.target.value);
                setEditor({
                  ...editor,
                  projectId: event.target.value,
                  clientId: project?.client_id ?? null,
                  contractId: null,
                });
              }}
            >
              <option value="">Selecione</option>
              {options.projects.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Contratante
            <select
              value={editor.clientId ?? ""}
              onChange={(event) => setEditor({ ...editor, clientId: event.target.value || null })}
            >
              <option value="">Usar cadastro da obra</option>
              {options.clients.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Classificação
            <select
              value={editor.classification}
              onChange={(event) =>
                setEditor({
                  ...editor,
                  classification: event.target.value as Editor["classification"],
                })
              }
            >
              {Object.entries(classifications).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            Contrato
            <select
              value={editor.contractId ?? ""}
              onChange={(event) => setEditor({ ...editor, contractId: event.target.value || null })}
            >
              <option value="">Sem vínculo</option>
              {options.contracts
                .filter((item) => item.project_id === editor.projectId)
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Início da medição
            <input
              type="date"
              value={editor.fromDate ?? ""}
              onChange={(event) => setEditor({ ...editor, fromDate: event.target.value || null })}
            />
          </label>
          <label>
            Fim da medição
            <input
              type="date"
              min={editor.fromDate ?? undefined}
              value={editor.toDate ?? ""}
              onChange={(event) => setEditor({ ...editor, toDate: event.target.value || null })}
            />
          </label>
          {editor.items.map((item, index) => (
            <fieldset className="billing-item" key={item.id}>
              <legend>Item {index + 1}</legend>
              <label>
                Descrição
                <input
                  required
                  maxLength={240}
                  value={item.description}
                  onChange={(event) => editItem(item.id, { description: event.target.value })}
                />
              </label>
              <label>
                Tipo
                <select
                  value={item.flat ? "flat" : "measured"}
                  onChange={(event) => editItem(item.id, { flat: event.target.value === "flat" })}
                >
                  <option value="measured">Serviço medido</option>
                  <option value="flat">Valor fechado</option>
                </select>
              </label>
              {!item.flat && (
                <>
                  <label>
                    Quantidade
                    <input
                      required
                      inputMode="decimal"
                      value={item.quantity ?? ""}
                      onChange={(event) => editItem(item.id, { quantity: event.target.value })}
                    />
                  </label>
                  <label>
                    Unidade
                    <input
                      required
                      maxLength={16}
                      value={item.unit ?? ""}
                      onChange={(event) => editItem(item.id, { unit: event.target.value })}
                    />
                  </label>
                </>
              )}
              <label>
                {item.flat ? "Valor fechado (R$)" : "Preço unitário (R$)"}
                <input
                  required
                  inputMode="decimal"
                  value={item.amount}
                  onChange={(event) => editItem(item.id, { amount: event.target.value })}
                />
              </label>
              <button
                type="button"
                className="secondary-button"
                disabled={locked}
                onClick={() =>
                  setEditor({
                    ...editor,
                    items: editor.items.filter((value) => value.id !== item.id),
                  })
                }
              >
                Remover item
              </button>
            </fieldset>
          ))}
          <div className="billing-actions">
            <button
              type="button"
              className="secondary-button"
              disabled={locked || editor.items.length >= 50}
              onClick={() =>
                setEditor({
                  ...editor,
                  items: [
                    ...editor.items,
                    {
                      id: crypto.randomUUID(),
                      description: "",
                      quantity: null,
                      unit: null,
                      amount: "",
                      flat: false,
                    },
                  ],
                })
              }
            >
              Adicionar item
            </button>
            <button type="submit" className="primary-button" disabled={locked}>
              Salvar rascunho
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={locked}
              onClick={() => setEditor(null)}
            >
              Fechar edição
            </button>
          </div>
        </form>
      )}
      <details ref={historyDetails}>
        <summary>Histórico de faturamentos</summary>
        {history.length === 0 && !selected && <p>Nenhum faturamento emitido.</p>}
        {[
          ...(selected && !history.some((item) => item.id === selected.id) ? [selected] : []),
          ...history,
        ].map((document) => (
          <article className="billing-history-item" key={document.id}>
            <strong>
              Nº {document.number} · {document.details.projectName}
            </strong>
            <p>
              {states[document.status]} · {brl(document.details.totalCents)}
            </p>
            <div className="billing-actions">
              <button
                type="button"
                className="secondary-button"
                disabled={locked}
                onClick={() => void run(() => billingApi.download(session, document))}
              >
                Baixar PDF
              </button>
              {document.status === "issued" && (
                <>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={locked || Boolean(draft)}
                    onClick={() => act(document, "correct")}
                  >
                    Criar correção
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={locked}
                    onClick={() => act(document, "cancel")}
                  >
                    Cancelar documento
                  </button>
                </>
              )}
            </div>
          </article>
        ))}
        {more && (
          <button
            type="button"
            className="secondary-button"
            disabled={locked}
            onClick={() => void run(() => loadHistory(history.at(-1)?.number ?? undefined))}
          >
            Carregar anteriores
          </button>
        )}
      </details>
    </section>
  );
}
