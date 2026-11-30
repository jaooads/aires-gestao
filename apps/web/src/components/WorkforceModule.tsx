import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { formatBrl } from "@aires/shared";
import {
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock3,
  FileCheck2,
  Filter,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import type {
  AppData,
  PayrollClosing,
  PayrollPreview,
  TimeEntry,
  TimeEntryStatus,
  Worker,
} from "../types";
import "./WorkforceModule.css";

type Props = {
  session: Session;
  data: AppData;
  initialView?: "time" | "payroll";
  initialWorkerId?: string;
  onBack?: () => void;
  onChanged?: (() => Promise<void> | void) | undefined;
};
type DraftRow = {
  selected: boolean;
  status: TimeEntryStatus;
  projectId: string;
  startedAt: string;
  endedAt: string;
  breakMinutes: string;
  note: string;
};

const today = new Intl.DateTimeFormat("fr-CA", {
  timeZone: "America/Sao_Paulo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
}).format(new Date());
const timeStatusLabels: Record<TimeEntryStatus, string> = {
  full_day: "Dia completo",
  half_day: "Meio período",
  hourly: "Por horas",
  absence: "Falta",
  day_off: "Folga",
};
const payrollStatusLabels: Record<PayrollClosing["status"], string> = {
  draft: "Rascunho",
  review: "Em revisão",
  paid: "Pago",
  cancelled: "Cancelado",
};
const paymentTypeLabels: Record<Worker["paymentType"], string> = {
  hourly: "Por hora",
  daily: "Por diária",
  weekly: "Semanal fixo",
};
const frequencyLabels = {
  daily: "diário",
  weekly: "semanal",
  biweekly: "quinzenal",
  monthly: "mensal",
} as const;

const dateLabel = (value: string) =>
  new Intl.DateTimeFormat("pt-BR").format(new Date(`${value}T12:00:00`));
const minutesLabel = (value: number) =>
  `${Math.floor(value / 60)}h${value % 60 ? ` ${value % 60}min` : ""}`;
function addDays(value: string, days: number) {
  const date = new Date(`${value}T12:00:00`);
  date.setDate(date.getDate() + days);
  return date.toISOString().slice(0, 10);
}
function weekRange(value: string) {
  const date = new Date(`${value}T12:00:00`);
  const from = addDays(value, date.getDay() === 0 ? -6 : 1 - date.getDay());
  return { from, to: addDays(from, 6) };
}

export function WorkforceModule({
  session,
  data,
  initialView = "time",
  initialWorkerId = "",
  onBack,
  onChanged,
}: Props) {
  const [view, setView] = useState<"time" | "payroll">(initialView);
  return (
    <section className="workforce-module">
      {onBack && (
        <button className="back-link" onClick={onBack}>
          <ChevronLeft size={18} />
          Voltar ao trabalhador
        </button>
      )}
      <div className="workforce-tabs" role="tablist" aria-label="Jornadas e pagamentos">
        <button
          role="tab"
          aria-selected={view === "time"}
          className={view === "time" ? "active" : ""}
          onClick={() => setView("time")}
        >
          <Clock3 size={18} />
          Ponto e jornadas
        </button>
        <button
          role="tab"
          aria-selected={view === "payroll"}
          className={view === "payroll" ? "active" : ""}
          onClick={() => setView("payroll")}
        >
          <FileCheck2 size={18} />
          Fechamentos
        </button>
      </div>
      {view === "time" ? (
        <TimeEntriesPanel
          session={session}
          data={data}
          initialWorkerId={initialWorkerId}
          onChanged={onChanged}
        />
      ) : (
        <PayrollPanel
          session={session}
          data={data}
          initialWorkerId={initialWorkerId}
          onChanged={onChanged}
        />
      )}
    </section>
  );
}

function TimeEntriesPanel({ session, data, initialWorkerId = "", onChanged }: Props) {
  const [mode, setMode] = useState<"day" | "week">("day");
  const [selectedDate, setSelectedDate] = useState(today);
  const [workerId, setWorkerId] = useState(initialWorkerId);
  const [projectId, setProjectId] = useState("");
  const [query, setQuery] = useState("");
  const [entries, setEntries] = useState<TimeEntry[]>([]);
  const [summary, setSummary] = useState({
    presentCount: 0,
    absenceCount: 0,
    dayOffCount: 0,
    workedMinutes: 0,
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [showRegister, setShowRegister] = useState(false);
  const [drafts, setDrafts] = useState<Record<string, DraftRow>>({});
  const range = mode === "day" ? { from: selectedDate, to: selectedDate } : weekRange(selectedDate);

  async function load() {
    setLoading(true);
    setError("");
    try {
      const filters: { from: string; to: string; workerId?: string; projectId?: string } = {
        from: range.from,
        to: range.to,
      };
      if (workerId) filters.workerId = workerId;
      if (projectId) filters.projectId = projectId;
      const result = await api.timeEntries(session, filters);
      setEntries(result.entries);
      setSummary(result.summary);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível carregar as jornadas.");
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, [selectedDate, mode, workerId, projectId]);

  const availableWorkers = useMemo(
    () =>
      data.workers.filter(
        (worker) =>
          worker.active &&
          `${worker.name} ${worker.role ?? ""}`.toLowerCase().includes(query.toLowerCase()),
      ),
    [data.workers, query],
  );
  const defaultDraft = (id: string): DraftRow => ({
    selected: false,
    status: "full_day",
    projectId:
      projectId || data.workers.find((worker) => worker.id === id)?.projects?.[0]?.id || "",
    startedAt: "07:00",
    endedAt: "17:00",
    breakMinutes: "60",
    note: "",
  });
  const draftFor = (id: string) => drafts[id] ?? defaultDraft(id);
  const updateDraft = (id: string, patch: Partial<DraftRow>) =>
    setDrafts((current) => ({ ...current, [id]: { ...draftFor(id), ...patch } }));

  async function saveBatch(event: FormEvent) {
    event.preventDefault();
    const selected = availableWorkers
      .map((worker) => ({ worker, draft: draftFor(worker.id) }))
      .filter(({ draft }) => draft.selected);
    if (!selected.length) return setError("Selecione ao menos um trabalhador.");
    if (selected.some(({ draft }) => !draft.projectId))
      return setError("Selecione a obra de todos os trabalhadores marcados.");
    setSaving(true);
    setError("");
    setSuccess("");
    try {
      await api.createTimeEntries(
        session,
        selected.map(({ worker, draft }) => ({
          workerId: worker.id,
          projectId: draft.projectId,
          workDate: selectedDate,
          status: draft.status,
          startTime: ["absence", "day_off"].includes(draft.status) ? null : draft.startedAt || null,
          endTime: ["absence", "day_off"].includes(draft.status) ? null : draft.endedAt || null,
          breakMinutes: ["absence", "day_off"].includes(draft.status)
            ? 0
            : Number(draft.breakMinutes || 0),
          note: draft.note.trim() || null,
        })),
      );
      setSuccess(
        `${selected.length} ${selected.length === 1 ? "jornada registrada" : "jornadas registradas"}.`,
      );
      setDrafts({});
      setShowRegister(false);
      await load();
      await onChanged?.();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível registrar o ponto.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="workforce-heading">
        <div>
          <p className="eyebrow">CONTROLE DE JORNADA</p>
          <h1>Ponto</h1>
          <p>Registre presenças e acompanhe horas antes do fechamento.</p>
        </div>
        <button className="primary-button" onClick={() => setShowRegister((value) => !value)}>
          {showRegister ? <X size={18} /> : <Plus size={18} />}
          {showRegister ? "Fechar" : "Registrar ponto"}
        </button>
      </div>
      <div className="period-toolbar">
        <div className="view-toggle">
          <button className={mode === "day" ? "active" : ""} onClick={() => setMode("day")}>
            Dia
          </button>
          <button className={mode === "week" ? "active" : ""} onClick={() => setMode("week")}>
            Semana
          </button>
        </div>
        <button
          aria-label="Período anterior"
          onClick={() => setSelectedDate(addDays(selectedDate, mode === "day" ? -1 : -7))}
        >
          <ChevronLeft size={18} />
        </button>
        <label>
          <CalendarDays size={17} />
          <input
            type="date"
            value={selectedDate}
            onChange={(event) => setSelectedDate(event.target.value)}
          />
        </label>
        <button
          aria-label="Próximo período"
          onClick={() => setSelectedDate(addDays(selectedDate, mode === "day" ? 1 : 7))}
        >
          <ChevronRight size={18} />
        </button>
        <strong>
          {mode === "day"
            ? dateLabel(selectedDate)
            : `${dateLabel(range.from)} a ${dateLabel(range.to)}`}
        </strong>
      </div>
      <div className="time-summary-grid">
        <article>
          <span>Presentes</span>
          <strong>{summary.presentCount}</strong>
          <small>presenças no período</small>
        </article>
        <article className="warning">
          <span>Faltas</span>
          <strong>{summary.absenceCount}</strong>
          <small>sem desconto automático</small>
        </article>
        <article>
          <span>Folgas</span>
          <strong>{summary.dayOffCount}</strong>
          <small>no período</small>
        </article>
        <article className="accent">
          <span>Total trabalhado</span>
          <strong>{minutesLabel(summary.workedMinutes)}</strong>
          <small>intervalos descontados</small>
        </article>
      </div>
      {showRegister && (
        <form className="batch-attendance" onSubmit={saveBatch}>
          <header>
            <div>
              <h2>Registro rápido</h2>
              <p>Marque várias pessoas para {dateLabel(selectedDate)}.</p>
            </div>
            <label className="search-field">
              <Search size={17} />
              <input
                aria-label="Buscar trabalhador"
                placeholder="Buscar nome ou função"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
          </header>
          <div className="batch-list">
            {availableWorkers.map((worker) => {
              const draft = draftFor(worker.id);
              return (
                <article className={draft.selected ? "selected" : ""} key={worker.id}>
                  <label className="batch-worker">
                    <input
                      type="checkbox"
                      checked={draft.selected}
                      onChange={(event) =>
                        updateDraft(worker.id, { selected: event.target.checked })
                      }
                    />
                    <span>{worker.name.slice(0, 2).toUpperCase()}</span>
                    <div>
                      <strong>{worker.name}</strong>
                      <small>{worker.role || "Função não informada"}</small>
                    </div>
                  </label>
                  {draft.selected && (
                    <div className="batch-fields">
                      <select
                        aria-label={`Situação de ${worker.name}`}
                        value={draft.status}
                        onChange={(event) =>
                          updateDraft(worker.id, { status: event.target.value as TimeEntryStatus })
                        }
                      >
                        {Object.entries(timeStatusLabels).map(([value, label]) => (
                          <option value={value} key={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label={`Obra de ${worker.name}`}
                        required
                        value={draft.projectId}
                        onChange={(event) =>
                          updateDraft(worker.id, { projectId: event.target.value })
                        }
                      >
                        <option value="">Selecione a obra</option>
                        {data.projects
                          .filter((project) => project.status !== "completed")
                          .map((project) => (
                            <option key={project.id} value={project.id}>
                              {project.name}
                            </option>
                          ))}
                      </select>
                      {!(["absence", "day_off"] as string[]).includes(draft.status) && (
                        <>
                          <input
                            aria-label="Entrada"
                            type="time"
                            value={draft.startedAt}
                            onChange={(event) =>
                              updateDraft(worker.id, { startedAt: event.target.value })
                            }
                          />
                          <input
                            aria-label="Saída"
                            type="time"
                            value={draft.endedAt}
                            onChange={(event) =>
                              updateDraft(worker.id, { endedAt: event.target.value })
                            }
                          />
                          <input
                            aria-label="Intervalo em minutos"
                            type="number"
                            min="0"
                            max="720"
                            value={draft.breakMinutes}
                            onChange={(event) =>
                              updateDraft(worker.id, { breakMinutes: event.target.value })
                            }
                          />
                        </>
                      )}
                      <input
                        aria-label="Observação"
                        maxLength={500}
                        placeholder="Observação opcional"
                        value={draft.note}
                        onChange={(event) => updateDraft(worker.id, { note: event.target.value })}
                      />
                    </div>
                  )}
                </article>
              );
            })}
          </div>
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => setShowRegister(false)}
            >
              Cancelar
            </button>
            <button className="primary-button" disabled={saving}>
              {saving ? "Salvando…" : "Salvar jornadas"}
              <Check size={17} />
            </button>
          </div>
        </form>
      )}
      <section className="content-card time-history-card">
        <div className="section-title">
          <div>
            <h2>Jornadas registradas</h2>
            <p>{entries.length} registros no período</p>
          </div>
          <button className="icon-text" onClick={() => void load()} disabled={loading}>
            <RefreshCw size={16} />
            Atualizar
          </button>
        </div>
        <div className="workforce-filters">
          <select
            aria-label="Filtrar trabalhador"
            value={workerId}
            onChange={(event) => setWorkerId(event.target.value)}
          >
            <option value="">Todos os trabalhadores</option>
            {data.workers.map((worker) => (
              <option value={worker.id} key={worker.id}>
                {worker.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Filtrar obra"
            value={projectId}
            onChange={(event) => setProjectId(event.target.value)}
          >
            <option value="">Todas as obras</option>
            {data.projects.map((project) => (
              <option value={project.id} key={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <span>
            <Filter size={15} />
            Dados persistidos
          </span>
        </div>
        {success && (
          <p className="inline-success" role="status">
            <Check size={16} />
            {success}
          </p>
        )}
        {error && !showRegister && (
          <p className="page-error" role="alert">
            {error}
          </p>
        )}
        {loading ? (
          <div className="inline-loading">
            <span className="spinner" />
            Carregando jornadas…
          </div>
        ) : entries.length ? (
          <div className="time-entry-list">
            {entries.map((entry) => (
              <TimeEntryRow
                key={entry.id}
                entry={entry}
                data={data}
                session={session}
                onSaved={load}
              />
            ))}
          </div>
        ) : (
          <div className="empty-state">
            <span>
              <Clock3 size={25} />
            </span>
            <h3>Nenhuma jornada no período</h3>
            <p>Use “Registrar ponto” para lançar presença, horas, falta ou folga.</p>
          </div>
        )}
      </section>
    </>
  );
}

function TimeEntryRow({
  entry,
  data,
  session,
  onSaved,
}: {
  entry: TimeEntry;
  data: AppData;
  session: Session;
  onSaved: () => Promise<void>;
}) {
  const worker = data.workers.find((item) => item.id === entry.workerId);
  const project = data.projects.find((item) => item.id === entry.projectId);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function update(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    const form = new FormData(event.currentTarget);
    try {
      await api.updateTimeEntry(session, entry.id, {
        status: String(form.get("status")),
        projectId: String(form.get("projectId")),
        startTime: String(form.get("startTime") || "") || null,
        endTime: String(form.get("endTime") || "") || null,
        breakMinutes: Number(form.get("breakMinutes") || 0),
        note: String(form.get("note") || "").trim() || null,
      });
      setEditing(false);
      await onSaved();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível editar a jornada.");
    } finally {
      setSaving(false);
    }
  }
  return (
    <article className={`time-entry-row ${entry.status}`}>
      <div className="time-entry-date">
        <strong>{new Date(`${entry.workDate}T12:00:00`).getDate()}</strong>
        <small>
          {new Intl.DateTimeFormat("pt-BR", { month: "short" }).format(
            new Date(`${entry.workDate}T12:00:00`),
          )}
        </small>
      </div>
      <div className="time-entry-person">
        <strong>{worker?.name || "Trabalhador"}</strong>
        <small>{project?.name || "Obra"}</small>
      </div>
      <span className="time-status">{timeStatusLabels[entry.status]}</span>
      <div className="time-entry-hours">
        <strong>{minutesLabel(entry.workedMinutes)}</strong>
        <small>
          {entry.startTime && entry.endTime
            ? `${entry.startTime.slice(0, 5)}–${entry.endTime.slice(0, 5)} · intervalo ${entry.breakMinutes}min`
            : "Sem horário"}
        </small>
      </div>
      {entry.payrollClosureId ? (
        <span className="locked-badge">
          <ShieldCheck size={14} />
          Fechado
        </span>
      ) : (
        <button className="text-button" onClick={() => setEditing((value) => !value)}>
          Editar
        </button>
      )}
      {editing && !entry.payrollClosureId && (
        <form className="inline-edit-time" onSubmit={update}>
          <select name="status" defaultValue={entry.status}>
            {Object.entries(timeStatusLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <select name="projectId" defaultValue={entry.projectId}>
            {data.projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
          <input name="startTime" type="time" defaultValue={entry.startTime?.slice(0, 5)} />
          <input name="endTime" type="time" defaultValue={entry.endTime?.slice(0, 5)} />
          <input
            name="breakMinutes"
            type="number"
            min="0"
            max="720"
            defaultValue={entry.breakMinutes}
          />
          <input name="note" placeholder="Observação" defaultValue={entry.note ?? ""} />
          {error && <p className="form-error">{error}</p>}
          <div className="form-actions">
            <button type="button" className="secondary-button" onClick={() => setEditing(false)}>
              Cancelar
            </button>
            <button className="primary-button" disabled={saving}>
              {saving ? "Salvando…" : "Salvar"}
            </button>
          </div>
        </form>
      )}
    </article>
  );
}

function PayrollPanel({ session, data, initialWorkerId = "", onChanged }: Props) {
  const [closings, setClosings] = useState<PayrollClosing[]>([]);
  const [selected, setSelected] = useState<PayrollClosing | null>(null);
  const [showNew, setShowNew] = useState(Boolean(initialWorkerId));
  const [workerId, setWorkerId] = useState(initialWorkerId);
  const [status, setStatus] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  async function load() {
    setLoading(true);
    setError("");
    try {
      const filters: { workerId?: string; status?: string } = {};
      if (workerId) filters.workerId = workerId;
      if (status) filters.status = status;
      setClosings((await api.payrollClosings(session, filters)).closures);
    } catch (reason) {
      setError(
        reason instanceof Error ? reason.message : "Não foi possível carregar os fechamentos.",
      );
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
  }, [workerId, status]);

  if (selected)
    return <PayrollDetail closing={selected} data={data} back={() => setSelected(null)} />;
  if (showNew)
    return (
      <PayrollWizard
        session={session}
        data={data}
        initialWorkerId={workerId}
        cancel={() => setShowNew(false)}
        completed={async () => {
          setShowNew(false);
          await load();
          await onChanged?.();
        }}
      />
    );
  return (
    <>
      <div className="workforce-heading">
        <div>
          <p className="eyebrow">PAGAMENTOS</p>
          <h1>Fechamentos</h1>
          <p>Revise jornada, vales, ajustes e rateio antes de pagar.</p>
        </div>
        <button className="primary-button" onClick={() => setShowNew(true)}>
          <Plus size={18} />
          Novo fechamento
        </button>
      </div>
      <div className="workforce-filters payroll-filters">
        <select value={workerId} onChange={(event) => setWorkerId(event.target.value)}>
          <option value="">Todos os trabalhadores</option>
          {data.workers.map((worker) => (
            <option key={worker.id} value={worker.id}>
              {worker.name}
            </option>
          ))}
        </select>
        <select value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">Todas as situações</option>
          {Object.entries(payrollStatusLabels).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      {error && <p className="page-error">{error}</p>}
      {loading ? (
        <div className="inline-loading">
          <span className="spinner" />
          Carregando fechamentos…
        </div>
      ) : closings.length ? (
        <div className="payroll-list">
          {closings.map((closing) => {
            const worker = data.workers.find((item) => item.id === closing.workerId);
            return (
              <button key={closing.id} onClick={() => setSelected(closing)}>
                <span className={`payroll-status ${closing.status}`}>
                  {payrollStatusLabels[closing.status]}
                </span>
                <div>
                  <strong>{worker?.name || "Trabalhador"}</strong>
                  <small>
                    {dateLabel(closing.periodStart)} a {dateLabel(closing.periodEnd)}
                  </small>
                </div>
                <dl>
                  <div>
                    <dt>Bruto</dt>
                    <dd>{formatBrl(closing.grossCents)}</dd>
                  </div>
                  <div>
                    <dt>Descontos</dt>
                    <dd>{formatBrl(closing.advancesCents + closing.deductionsCents)}</dd>
                  </div>
                  <div>
                    <dt>Líquido</dt>
                    <dd>{formatBrl(closing.netCents)}</dd>
                  </div>
                </dl>
                <ChevronRight size={18} />
              </button>
            );
          })}
        </div>
      ) : (
        <div className="empty-state">
          <span>
            <FileCheck2 size={25} />
          </span>
          <h3>Nenhum fechamento</h3>
          <p>Inicie um fechamento para calcular e revisar o próximo pagamento.</p>
          <button className="primary-button" onClick={() => setShowNew(true)}>
            <Plus size={17} />
            Novo fechamento
          </button>
        </div>
      )}
    </>
  );
}

function PayrollWizard({
  session,
  data,
  initialWorkerId,
  cancel,
  completed,
}: {
  session: Session;
  data: AppData;
  initialWorkerId: string;
  cancel: () => void;
  completed: () => Promise<void>;
}) {
  const [step, setStep] = useState<"select" | "review" | "confirm" | "success">("select");
  const [workerId, setWorkerId] = useState(initialWorkerId);
  const [periodStart, setPeriodStart] = useState(addDays(today, -6));
  const [periodEnd, setPeriodEnd] = useState(today);
  const [preview, setPreview] = useState<PayrollPreview | null>(null);
  const [closing, setClosing] = useState<PayrollClosing | null>(null);
  const [selectedAdvances, setSelectedAdvances] = useState<string[]>([]);
  const [addition, setAddition] = useState("0,00");
  const [deduction, setDeduction] = useState("0,00");
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [paidOn, setPaidOn] = useState(today);
  const [allocations, setAllocations] = useState<Record<string, string>>({});
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  function cents(value: string) {
    const parsed = Number(value.trim().replace(/\./g, "").replace(",", "."));
    if (!Number.isFinite(parsed) || parsed < 0)
      throw new Error("Valores de ajuste e rateio não podem ser negativos.");
    return Math.round(parsed * 100);
  }
  const advanceTotal =
    preview?.pendingAdvances
      .filter((item) => selectedAdvances.includes(item.id))
      .reduce((sum, item) => sum + item.amountCents, 0) ?? 0;
  const calculatedLaborCost = (preview?.grossCents ?? 0) + cents(addition) - cents(deduction);
  const calculatedNet = calculatedLaborCost - advanceTotal;
  const allocationRows =
    preview?.suggestedAllocations.map((item) => ({
      projectId: item.projectId,
      amountCents:
        allocations[item.projectId] === undefined
          ? item.amountCents
          : cents(allocations[item.projectId]!),
    })) ?? [];
  const allocationTotal = allocationRows.reduce((sum, item) => sum + item.amountCents, 0);

  async function getPreview(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError("");
    try {
      const result = await api.previewPayroll(session, {
        workerId,
        periodStart,
        periodEnd,
        selectedAdvanceIds: [],
        adjustments: [],
      });
      setPreview(result);
      setSelectedAdvances([]);
      setAllocations(
        Object.fromEntries(
          result.suggestedAllocations.map((item) => [
            item.projectId,
            (item.amountCents / 100).toLocaleString("pt-BR", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            }),
          ]),
        ),
      );
      setStep("review");
    } catch (reasonValue) {
      setError(
        reasonValue instanceof Error
          ? reasonValue.message
          : "Não foi possível calcular o fechamento.",
      );
    } finally {
      setLoading(false);
    }
  }
  async function createReview() {
    if (!preview) return;
    const additionAmountCents = cents(addition);
    const deductionAmountCents = cents(deduction);
    if ((additionAmountCents || deductionAmountCents) && reason.trim().length < 3)
      return setError("Justifique o acréscimo ou desconto manual.");
    if (calculatedLaborCost < 0 || calculatedNet < 0)
      return setError("Os descontos e vales não podem superar o valor devido.");
    if (allocationTotal !== calculatedLaborCost)
      return setError(`O rateio deve somar exatamente ${formatBrl(calculatedLaborCost)}.`);
    setLoading(true);
    setError("");
    const adjustments = [
      { kind: "addition" as const, amountCents: additionAmountCents },
      { kind: "deduction" as const, amountCents: deductionAmountCents },
    ]
      .filter((item) => item.amountCents > 0)
      .map((item) => ({ ...item, reason: reason.trim() }));
    try {
      const result = await api.createPayrollClosing(session, {
        workerId,
        periodStart,
        periodEnd,
        selectedAdvanceIds: selectedAdvances,
        adjustments,
        note: note.trim() || null,
        allocations: allocationRows,
        paidOn,
      });
      setClosing(result);
      setStep("confirm");
    } catch (reasonValue) {
      setError(
        reasonValue instanceof Error
          ? reasonValue.message
          : "Não foi possível preparar o fechamento.",
      );
    } finally {
      setLoading(false);
    }
  }
  async function confirmPayment() {
    if (!closing) return;
    setLoading(true);
    setError("");
    try {
      setClosing(await api.confirmPayrollClosing(session, closing.id, idempotencyKey));
      setStep("success");
      await completed();
    } catch (reasonValue) {
      setError(
        reasonValue instanceof Error
          ? reasonValue.message
          : "Não foi possível confirmar o pagamento.",
      );
    } finally {
      setLoading(false);
    }
  }
  const worker = data.workers.find((item) => item.id === workerId);

  return (
    <section className="payroll-wizard content-card">
      <header>
        <button
          className="back-link"
          onClick={
            step === "select" ? cancel : () => setStep(step === "confirm" ? "review" : "select")
          }
        >
          <ChevronLeft size={18} />
          Voltar
        </button>
        <div>
          <p className="eyebrow">NOVO FECHAMENTO</p>
          <h1>
            {step === "select"
              ? "Selecione o período"
              : step === "review"
                ? "Revise os cálculos"
                : step === "confirm"
                  ? "Confirme o pagamento"
                  : "Pagamento concluído"}
          </h1>
        </div>
        <span>{step === "select" ? "1 de 3" : step === "review" ? "2 de 3" : "3 de 3"}</span>
      </header>
      {step === "select" && (
        <form onSubmit={getPreview}>
          <label>
            Trabalhador
            <select required value={workerId} onChange={(event) => setWorkerId(event.target.value)}>
              <option value="">Selecione</option>
              {data.workers
                .filter((item) => item.active)
                .map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
            </select>
          </label>
          <div className="form-row">
            <label>
              Início
              <input
                required
                type="date"
                value={periodStart}
                onChange={(event) => setPeriodStart(event.target.value)}
              />
            </label>
            <label>
              Fim
              <input
                required
                type="date"
                min={periodStart}
                value={periodEnd}
                onChange={(event) => setPeriodEnd(event.target.value)}
              />
            </label>
          </div>
          {worker && (
            <div className="worker-pay-rule">
              <CalendarDays size={20} />
              <div>
                <strong>{paymentTypeLabels[worker.paymentType]}</strong>
                <small>
                  Fechamento {frequencyLabels[worker.paymentFrequency ?? "weekly"]} ·{" "}
                  {worker.paymentType === "hourly"
                    ? `${formatBrl(worker.hourlyRateCents ?? 0)}/h`
                    : worker.paymentType === "daily"
                      ? `${formatBrl(worker.dailyRateCents ?? 0)}/dia`
                      : `${formatBrl(worker.weeklyRateCents ?? 0)}/semana`}
                </small>
              </div>
            </div>
          )}
          {error && <p className="form-error">{error}</p>}
          <div className="form-actions">
            <button type="button" className="secondary-button" onClick={cancel}>
              Cancelar
            </button>
            <button className="primary-button" disabled={loading}>
              {loading ? "Calculando…" : "Carregar jornadas"}
              <ChevronRight size={17} />
            </button>
          </div>
        </form>
      )}
      {step === "review" && preview && (
        <div className="payroll-review">
          <PayrollNumbers
            values={{
              grossCents: preview.grossCents,
              advancesCents: advanceTotal,
              additionsCents: cents(addition),
              deductionsCents: cents(deduction),
              netCents: calculatedNet,
            }}
          />
          <div className="payroll-review-grid">
            <section>
              <h2>Jornadas incluídas</h2>
              <p>
                {preview.fullDays + preview.halfDays} dias · {minutesLabel(preview.workedMinutes)}
              </p>
              <small>{preview.timeEntryIds.length} registros serão bloqueados na revisão.</small>
              {preview.suggestedAbsenceDeductionCents > 0 && (
                <small>
                  Sugestão por faltas: {formatBrl(preview.suggestedAbsenceDeductionCents)} — aplique
                  somente após revisão.
                </small>
              )}
            </section>
            <section>
              <h2>Vales pendentes</h2>
              {preview.pendingAdvances.length ? (
                preview.pendingAdvances.map((advance) => (
                  <label className="advance-check" key={advance.id}>
                    <input
                      type="checkbox"
                      checked={selectedAdvances.includes(advance.id)}
                      onChange={(event) =>
                        setSelectedAdvances((current) =>
                          event.target.checked
                            ? [...current, advance.id]
                            : current.filter((id) => id !== advance.id),
                        )
                      }
                    />
                    <div>
                      <strong>{formatBrl(advance.amountCents)}</strong>
                      <small>
                        {dateLabel(advance.paidOn)} · {advance.note || "Vale"}
                      </small>
                    </div>
                  </label>
                ))
              ) : (
                <p className="muted">Nenhum vale pendente.</p>
              )}
            </section>
            <section>
              <h2>Ajustes manuais</h2>
              <div className="form-row">
                <label>
                  Acréscimo (R$)
                  <input
                    inputMode="decimal"
                    value={addition}
                    onChange={(event) => setAddition(event.target.value)}
                  />
                </label>
                <label>
                  Desconto (R$)
                  <input
                    inputMode="decimal"
                    value={deduction}
                    onChange={(event) => setDeduction(event.target.value)}
                  />
                </label>
              </div>
              <label>
                Justificativa
                <input
                  maxLength={500}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                  placeholder="Obrigatória quando houver ajuste"
                />
              </label>
              <label>
                Data do pagamento
                <input
                  type="date"
                  value={paidOn}
                  onChange={(event) => setPaidOn(event.target.value)}
                />
              </label>
              <label>
                Observação
                <textarea
                  rows={2}
                  maxLength={500}
                  value={note}
                  onChange={(event) => setNote(event.target.value)}
                />
              </label>
            </section>
            <section>
              <h2>Rateio por obra</h2>
              {preview.suggestedAllocations.map((allocation) => (
                <label className="allocation-edit" key={allocation.projectId}>
                  <span>
                    {data.projects.find((item) => item.id === allocation.projectId)?.name || "Obra"}
                  </span>
                  <input
                    inputMode="decimal"
                    value={allocations[allocation.projectId] ?? ""}
                    onChange={(event) =>
                      setAllocations((current) => ({
                        ...current,
                        [allocation.projectId]: event.target.value,
                      }))
                    }
                  />
                </label>
              ))}
              <div
                className={
                  allocationTotal === calculatedLaborCost
                    ? "allocation-total valid"
                    : "allocation-total invalid"
                }
              >
                <span>Total do rateio</span>
                <strong>{formatBrl(allocationTotal)}</strong>
              </div>
            </section>
          </div>
          {error && <p className="form-error">{error}</p>}
          <div className="form-actions">
            <button className="secondary-button" onClick={() => setStep("select")}>
              Corrigir período
            </button>
            <button className="primary-button" disabled={loading} onClick={createReview}>
              {loading ? "Preparando…" : "Continuar para confirmação"}
              <ChevronRight size={17} />
            </button>
          </div>
        </div>
      )}
      {step === "confirm" && closing && (
        <div className="payroll-confirm">
          <PayrollNumbers values={closing} />
          {error && <p className="form-error">{error}</p>}
          <div className="safe-callout">
            <ShieldCheck size={19} />
            <span>A API recalcula os totais e impede pagamento ou desconto duplicado.</span>
          </div>
          <div className="form-actions">
            <button className="secondary-button" onClick={() => setStep("review")}>
              Voltar à revisão
            </button>
            <button className="primary-button" disabled={loading} onClick={confirmPayment}>
              {loading ? "Confirmando…" : "Confirmar e pagar"}
              <Check size={17} />
            </button>
          </div>
        </div>
      )}
      {step === "success" && closing && (
        <div className="modal-success">
          <span>
            <Check size={30} />
          </span>
          <h3>Pagamento registrado</h3>
          <p>{formatBrl(closing.netCents)} foi lançado no histórico financeiro com auditoria.</p>
          <button className="primary-button" onClick={cancel}>
            Concluir
          </button>
        </div>
      )}
    </section>
  );
}

type PayrollAmounts = Pick<
  PayrollClosing,
  "grossCents" | "advancesCents" | "additionsCents" | "deductionsCents" | "netCents"
>;
function PayrollNumbers({ values }: { values: PayrollAmounts }) {
  return (
    <div className="payroll-numbers">
      <div>
        <span>Bruto</span>
        <strong>{formatBrl(values.grossCents)}</strong>
      </div>
      <div>
        <span>Vales</span>
        <strong>− {formatBrl(values.advancesCents)}</strong>
      </div>
      <div>
        <span>Acréscimos</span>
        <strong>+ {formatBrl(values.additionsCents)}</strong>
      </div>
      <div>
        <span>Outros descontos</span>
        <strong>− {formatBrl(values.deductionsCents)}</strong>
      </div>
      <div className="net">
        <span>Valor líquido</span>
        <strong>{formatBrl(values.netCents)}</strong>
      </div>
    </div>
  );
}

function PayrollDetail({
  closing,
  data,
  back,
}: {
  closing: PayrollClosing;
  data: AppData;
  back: () => void;
}) {
  const worker = data.workers.find((item) => item.id === closing.workerId);
  return (
    <section className="payroll-detail">
      <button className="back-link" onClick={back}>
        <ChevronLeft size={18} />
        Voltar aos fechamentos
      </button>
      <div className="detail-hero">
        <div>
          <p className="eyebrow">FECHAMENTO DE PAGAMENTO</p>
          <h1>{worker?.name || "Trabalhador"}</h1>
          <p>
            {dateLabel(closing.periodStart)} a {dateLabel(closing.periodEnd)}
          </p>
        </div>
        <span className={`payroll-status ${closing.status}`}>
          {payrollStatusLabels[closing.status]}
        </span>
      </div>
      <PayrollNumbers values={closing} />
      <div className="detail-grid">
        <section className="content-card">
          <h2>Apuração</h2>
          <dl className="detail-list">
            <div>
              <dt>Forma de cálculo</dt>
              <dd>{paymentTypeLabels[closing.paymentType]}</dd>
            </div>
            <div>
              <dt>Dias trabalhados</dt>
              <dd>{closing.fullDays + closing.halfDays}</dd>
            </div>
            <div>
              <dt>Horas trabalhadas</dt>
              <dd>{minutesLabel(closing.workedMinutes)}</dd>
            </div>
            <div>
              <dt>Data do pagamento</dt>
              <dd>{dateLabel(closing.paidOn)}</dd>
            </div>
          </dl>
        </section>
        <section className="content-card">
          <h2>Rateio por obra</h2>
          {closing.allocations.map((allocation) => (
            <div className="allocation-row" key={allocation.projectId}>
              <span>
                {data.projects.find((item) => item.id === allocation.projectId)?.name || "Obra"}
              </span>
              <strong>{formatBrl(allocation.amountCents)}</strong>
            </div>
          ))}
        </section>
      </div>
    </section>
  );
}
