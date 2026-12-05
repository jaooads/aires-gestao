import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import type {
  AssistantFinancialProposal,
  AssistantMemoryProposal,
  AssistantProposal,
  AssistantProposalUnion,
  BillingDocument,
} from "@aires/shared";
import {
  Bot,
  CheckCircle2,
  Mic,
  Pencil,
  RotateCcw,
  Send,
  Sparkles,
  Square,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { billingApi, isBillingMessage } from "../lib/billing";
import { BillingPanel } from "./BillingPanel";

type Message = { role: "user" | "assistant"; content: string };
const suggestions = [
  "Hoje fui ver uma possível reforma para o Carlos em Brusque.",
  "Lembra daquela reforma do Carlos?",
  "Cadastre a Ana como cliente.",
  "Crie uma obra de ampliação para o Roberto.",
  "Hoje dei 200 reais de vale para o Marcelo na Obra do Centro.",
  "Hoje gastei 80 reais de combustível.",
  "Qual é o resumo financeiro da empresa?",
  "Quais obras estão ativas?",
  "Quanto temos a receber?",
  "Quais trabalhadores têm vales pendentes?",
];
const maxRecordingSeconds = 120;
const preferredAudioTypes = [
  "audio/webm;codecs=opus",
  "audio/mp4",
  "audio/ogg;codecs=opus",
  "audio/webm",
];
const formatTimer = (seconds: number) =>
  `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
const formatMoney = (cents: number) =>
  new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(cents / 100);
const formatDate = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString("pt-BR");
const formatMargin = (basisPoints: number | null) =>
  basisPoints === null ? "Não calculável" : `${(basisPoints / 100).toLocaleString("pt-BR")}%`;
const isFinancialProposal = (
  proposal: AssistantProposalUnion,
): proposal is AssistantFinancialProposal =>
  proposal.kind === "advance" || proposal.kind === "expense";
const isMemoryProposal = (proposal: AssistantProposalUnion): proposal is AssistantMemoryProposal =>
  proposal.kind.startsWith("memory_") || proposal.kind === "estimate_save";
const proposalTitle = (proposal: AssistantProposalUnion) =>
  ({
    advance: "Vale / adiantamento",
    expense: "Despesa",
    client: "Cadastro de cliente",
    project: "Cadastro de obra",
    client_project: "Cadastro de cliente e obra",
    memory_create: "Guardar memória",
    memory_update: "Atualizar memória",
    memory_archive: "Arquivar memória",
    memory_delete: "Remover memória",
    estimate_save: "Salvar versão do orçamento",
  })[proposal.kind];
const proposalActionLabel = (proposal: AssistantProposalUnion) =>
  (
    ({
      memory_create: "Guardar",
      memory_update: "Atualizar",
      memory_archive: "Arquivar",
      memory_delete: "Remover",
      estimate_save: "Salvar orçamento",
    }) as Record<string, string>
  )[proposal.kind] ?? "Confirmar";

export function AssistantPage({
  session,
  canBill = false,
}: {
  session: Session;
  canBill?: boolean;
}) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [proposals, setProposals] = useState<AssistantProposalUnion[]>([]);
  const [proposalActionId, setProposalActionId] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [billingMode, setBillingMode] = useState(false);
  const [billingDraft, setBillingDraft] = useState<BillingDocument | null>(null);
  const [billingDocument, setBillingDocument] = useState<BillingDocument | null>(null);
  const billingRequest = useRef<{ message: string; id: string } | null>(null);
  const sendingRef = useRef(false);
  const [voiceState, setVoiceState] = useState<"idle" | "recording" | "recorded" | "transcribing">(
    "idle",
  );
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioUrl, setAudioUrl] = useState("");
  const [transcribed, setTranscribed] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const recordingStartedAtRef = useRef(0);
  const discardOnStopRef = useRef(false);
  const transcriptionAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    void Promise.all([api.assistantHistory(session), api.assistantProposals(session)])
      .then(([history, proposalResult]) => {
        setMessages(history.messages);
        setEnabled(history.enabled);
        setProposals(proposalResult.proposals);
      })
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "Não foi possível abrir o assistente."),
      )
      .finally(() => setLoading(false));
  }, [session]);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, sending]);
  useEffect(() => {
    if (!audioBlob) {
      setAudioUrl("");
      return;
    }
    const nextUrl = URL.createObjectURL(audioBlob);
    setAudioUrl(nextUrl);
    return () => URL.revokeObjectURL(nextUrl);
  }, [audioBlob]);
  useEffect(
    () => () => {
      transcriptionAbortRef.current?.abort();
      if (timerRef.current !== null) window.clearInterval(timerRef.current);
      if (recorderRef.current?.state === "recording") {
        discardOnStopRef.current = true;
        recorderRef.current.stop();
      }
      streamRef.current?.getTracks().forEach((track) => track.stop());
    },
    [],
  );

  const releaseMicrophone = () => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  const clearRecording = () => {
    setAudioBlob(null);
    setRecordingSeconds(0);
    setTranscribed(false);
    setVoiceState("idle");
  };

  const stopRecording = () => {
    const recorder = recorderRef.current;
    if (recorder?.state === "recording") recorder.stop();
    releaseMicrophone();
  };

  const cancelRecording = () => {
    discardOnStopRef.current = true;
    stopRecording();
    clearRecording();
  };

  const startRecording = async () => {
    if (voiceState === "recording" || voiceState === "transcribing") return;
    setError("");
    clearRecording();
    if (
      !window.isSecureContext ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      setError(
        "A gravação de voz não está disponível neste navegador. Use HTTPS ou localhost em um navegador atualizado.",
      );
      return;
    }
    const mimeType = preferredAudioTypes.find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) {
      setError("Este navegador não oferece um formato de gravação compatível.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      const recorder = new MediaRecorder(stream, { mimeType });
      streamRef.current = stream;
      recorderRef.current = recorder;
      chunksRef.current = [];
      discardOnStopRef.current = false;
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onerror = () => {
        releaseMicrophone();
        setVoiceState("idle");
        setError("A gravação foi interrompida. Tente novamente.");
      };
      recorder.onstop = () => {
        releaseMicrophone();
        if (discardOnStopRef.current) {
          discardOnStopRef.current = false;
          chunksRef.current = [];
          return;
        }
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || mimeType });
        chunksRef.current = [];
        if (blob.size < 256) {
          setVoiceState("idle");
          setError("A gravação ficou vazia. Tente novamente.");
          return;
        }
        setAudioBlob(blob);
        void transcribeRecording(blob);
      };
      recordingStartedAtRef.current = Date.now();
      setRecordingSeconds(0);
      setVoiceState("recording");
      timerRef.current = window.setInterval(() => {
        const elapsed = Math.min(
          maxRecordingSeconds,
          Math.floor((Date.now() - recordingStartedAtRef.current) / 1000),
        );
        setRecordingSeconds(elapsed);
        if (elapsed >= maxRecordingSeconds && recorder.state === "recording") recorder.stop();
      }, 250);
      recorder.start(1_000);
    } catch (reason) {
      releaseMicrophone();
      setVoiceState("idle");
      const name = reason instanceof DOMException ? reason.name : "";
      setError(
        name === "NotAllowedError"
          ? "Permissão do microfone negada. Libere o acesso nas configurações do navegador."
          : name === "NotFoundError"
            ? "Nenhum microfone foi encontrado neste dispositivo."
            : "Não foi possível iniciar o microfone. Tente novamente.",
      );
    }
  };

  const transcribeRecording = async (recording = audioBlob) => {
    if (!recording || transcriptionAbortRef.current) return;
    const controller = new AbortController();
    transcriptionAbortRef.current = controller;
    setError("");
    setVoiceState("transcribing");
    try {
      const result = await api.transcribeAssistantAudio(session, recording, controller.signal);
      setDraft(result.text);
      setAudioBlob(null);
      setRecordingSeconds(0);
      setTranscribed(true);
      setVoiceState("idle");
    } catch (reason) {
      if (reason instanceof DOMException && reason.name === "AbortError") return;
      setVoiceState("recorded");
      setError(reason instanceof Error ? reason.message : "Não foi possível transcrever o áudio.");
    } finally {
      if (transcriptionAbortRef.current === controller) transcriptionAbortRef.current = null;
    }
  };

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || sendingRef.current || !enabled) return;
    sendingRef.current = true;
    setDraft("");
    setError("");
    setSending(true);
    setProposals([]);
    setMessages((current) => [...current, { role: "user", content: message }]);
    try {
      if (canBill && (billingMode || isBillingMessage(message))) {
        const request =
          billingRequest.current?.message === message
            ? billingRequest.current
            : { message, id: crypto.randomUUID() };
        billingRequest.current = request;
        const result = await billingApi.interpret(session, message, request.id);
        billingRequest.current = null;
        setBillingMode(true);
        if (result.draft !== undefined) setBillingDraft(result.draft);
        if (result.document) setBillingDocument(result.document);
        setMessages((current) => [...current, { role: "assistant", content: result.answer }]);
      } else {
        const result = await api.askAssistant(session, message);
        setMessages((current) => [...current, { role: "assistant", content: result.answer }]);
        if (result.proposal) setProposals([result.proposal]);
      }
      if (transcribed) clearRecording();
    } catch (reason) {
      if (billingRequest.current) setDraft(message);
      setError(reason instanceof Error ? reason.message : "Não foi possível consultar agora.");
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void send(draft);
  };
  const clear = async () => {
    setError("");
    try {
      await api.clearAssistant(session);
      setMessages([]);
      setProposals([]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível limpar a conversa.");
    }
  };

  const confirmProposal = async (proposal: AssistantProposalUnion) => {
    if (proposalActionId) return;
    setProposalActionId(proposal.id);
    setError("");
    try {
      const result = await api.confirmAssistantProposal(session, proposal.id, crypto.randomUUID());
      setProposals((current) =>
        current.map((item) => (item.id === proposal.id ? { ...item, status: "confirmed" } : item)),
      );
      setMessages((current) => [
        ...current,
        {
          role: "assistant",
          content: result.message,
        },
      ]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível confirmar a proposta.");
      const refreshed = await api.assistantProposals(session).catch(() => null);
      if (refreshed) setProposals(refreshed.proposals);
    } finally {
      setProposalActionId("");
    }
  };

  const cancelProposal = async (proposal: AssistantProposalUnion, correct = false) => {
    if (proposalActionId) return;
    setProposalActionId(proposal.id);
    setError("");
    try {
      await api.cancelAssistantProposal(session, proposal.id);
      setProposals((current) =>
        current.map((item) => (item.id === proposal.id ? { ...item, status: "cancelled" } : item)),
      );
      if (correct) {
        if (isFinancialProposal(proposal)) {
          const subject =
            proposal.kind === "advance"
              ? `vale para ${proposal.worker?.name ?? "o trabalhador"}`
              : `despesa de ${proposal.description ?? proposal.category ?? "empresa"}`;
          setDraft(
            `Registre um ${subject}, no valor de ${formatMoney(proposal.amountCents)}, realizado em ${formatDate(proposal.occurredOn)}. Corrigindo: `,
          );
        } else if (!isMemoryProposal(proposal)) {
          const project = proposal.project ? ` e a obra ${proposal.project.name}` : "";
          setDraft(`Cadastre o cliente ${proposal.client.name}${project}. Corrigindo: `);
        } else {
          const correctionPrefix = {
            memory_create: `Guarde uma memória sobre ${proposal.memory.subject}.`,
            memory_update: `Atualize a memória ${proposal.memory.subject}.`,
            memory_archive: `Arquive a memória ${proposal.memory.subject}.`,
            memory_delete: `Apague a memória ${proposal.memory.subject}.`,
            estimate_save: `Revise o orçamento de ${proposal.memory.subject}.`,
          }[proposal.kind];
          setDraft(`${correctionPrefix} Corrigindo: `);
        }
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível cancelar a proposta.");
    } finally {
      setProposalActionId("");
    }
  };

  return (
    <section className="assistant-page">
      <div className="assistant-heading">
        <div>
          <p className="eyebrow">CONSULTA INTELIGENTE</p>
          <h1>Assistente Aires</h1>
          <p>Consulte obras, finanças e equipe com os dados autorizados da sua empresa.</p>
        </div>
        {messages.length > 0 && (
          <button className="secondary-button" onClick={() => void clear()} disabled={sending}>
            <Trash2 size={17} />
            Limpar conversa
          </button>
        )}
      </div>
      {canBill && (
        <>
          <button
            type="button"
            className="secondary-button"
            aria-pressed={billingMode}
            disabled={sending}
            onClick={() => setBillingMode((value) => !value)}
          >
            {billingMode
              ? "Voltar à conversa geral"
              : billingDraft
                ? "Continuar faturamento"
                : "Abrir faturamentos"}
          </button>
          <div hidden={!billingMode}>
            <BillingPanel
              session={session}
              draft={billingDraft}
              onDraft={setBillingDraft}
              selected={billingDocument}
              busyChat={sending}
            />
          </div>
        </>
      )}
      <div className="assistant-layout">
        <div className="assistant-chat">
          <div className="assistant-notice">
            <Sparkles size={18} />
            <span>
              {billingMode
                ? "Informe os serviços por texto ou áudio. A emissão exige confirmação."
                : "Consulte seus dados e confirme antes de registrar operações."}
            </span>
          </div>
          <div className="assistant-messages" aria-live="polite">
            {loading ? (
              <div className="assistant-state">
                <span className="spinner" />
                Carregando conversa…
              </div>
            ) : messages.length === 0 ? (
              <div className="assistant-welcome">
                <span>
                  <Bot size={28} />
                </span>
                <h2>Como posso ajudar?</h2>
                <p>Faça uma pergunta sobre os números e registros disponíveis no Aires Gestão.</p>
              </div>
            ) : (
              messages.map((message, index) => (
                <article
                  className={`assistant-message ${message.role}`}
                  key={`${message.role}-${index}`}
                >
                  <span>
                    {message.role === "assistant" ? <Bot size={18} /> : <UserRound size={18} />}
                  </span>
                  <div>
                    <strong>{message.role === "assistant" ? "Assistente Aires" : "Você"}</strong>
                    <p>{message.content}</p>
                  </div>
                </article>
              ))
            )}
            {proposals.map((proposal) => (
              <article className="assistant-proposal" key={proposal.id}>
                <header>
                  <div>
                    <span>PROPOSTA PARA REVISÃO</span>
                    <strong>{proposalTitle(proposal)}</strong>
                  </div>
                  <small className={`proposal-status ${proposal.status}`}>
                    {
                      {
                        pending: "Aguardando confirmação",
                        confirmed: "Confirmado",
                        cancelled: "Cancelado",
                        expired: "Expirado",
                      }[proposal.status]
                    }
                  </small>
                </header>
                {isFinancialProposal(proposal) ? (
                  <>
                    <dl>
                      {proposal.worker && (
                        <div>
                          <dt>Trabalhador</dt>
                          <dd>{proposal.worker.name}</dd>
                        </div>
                      )}
                      <div>
                        <dt>Obra</dt>
                        <dd>{proposal.project?.name ?? "Despesa geral"}</dd>
                      </div>
                      <div>
                        <dt>Valor</dt>
                        <dd>{formatMoney(proposal.amountCents)}</dd>
                      </div>
                      <div>
                        <dt>Data</dt>
                        <dd>{formatDate(proposal.occurredOn)}</dd>
                      </div>
                      {proposal.category && (
                        <div>
                          <dt>Categoria</dt>
                          <dd>{proposal.category}</dd>
                        </div>
                      )}
                      {(proposal.description || proposal.note) && (
                        <div>
                          <dt>Descrição</dt>
                          <dd>{proposal.description ?? proposal.note}</dd>
                        </div>
                      )}
                    </dl>
                    <p>
                      <strong>Efeito financeiro:</strong> saída de caixa
                      {proposal.kind === "advance" &&
                        "; valor antecipado a compensar no fechamento"}
                      .
                    </p>
                  </>
                ) : isMemoryProposal(proposal) ? (
                  <>
                    <dl>
                      <div>
                        <dt>Assunto</dt>
                        <dd>{proposal.memory.subject}</dd>
                      </div>
                      {proposal.memory.clientReference && (
                        <div>
                          <dt>Cliente citado</dt>
                          <dd>{proposal.memory.clientReference}</dd>
                        </div>
                      )}
                      {proposal.memory.location && (
                        <div>
                          <dt>Local</dt>
                          <dd>{proposal.memory.location}</dd>
                        </div>
                      )}
                      <div>
                        <dt>Situação</dt>
                        <dd>
                          {
                            {
                              open: "Em acompanhamento",
                              won: "Convertida",
                              lost: "Não fechada",
                              archived: "Arquivada",
                            }[proposal.memory.businessStatus]
                          }
                        </dd>
                      </div>
                      <div>
                        <dt>Resumo</dt>
                        <dd>{proposal.memory.summary}</dd>
                      </div>
                      {proposal.memory.estimatedAmountCents !== null && (
                        <div>
                          <dt>Valor lembrado</dt>
                          <dd>{formatMoney(proposal.memory.estimatedAmountCents)}</dd>
                        </div>
                      )}
                      {proposal.estimate && (
                        <>
                          <div>
                            <dt>Receita estimada</dt>
                            <dd>{formatMoney(proposal.estimate.revenueCents)}</dd>
                          </div>
                          <div>
                            <dt>Custos conhecidos</dt>
                            <dd>{formatMoney(proposal.estimate.calculation.informedCostsCents)}</dd>
                          </div>
                          <div>
                            <dt>Reserva</dt>
                            <dd>{formatMoney(proposal.estimate.calculation.contingencyCents)}</dd>
                          </div>
                          <div>
                            <dt>Resultado preliminar</dt>
                            <dd>{formatMoney(proposal.estimate.calculation.resultCents)}</dd>
                          </div>
                          <div>
                            <dt>Margem preliminar</dt>
                            <dd>{formatMargin(proposal.estimate.calculation.marginBasisPoints)}</dd>
                          </div>
                          <div>
                            <dt>Materiais</dt>
                            <dd>
                              {
                                {
                                  aires: "Responsabilidade da Aires",
                                  client: "Pagos pelo cliente",
                                  shared: "Responsabilidade compartilhada",
                                  unknown: "Responsabilidade não informada",
                                }[proposal.estimate.materialsResponsibility]
                              }
                            </dd>
                          </div>
                        </>
                      )}
                    </dl>
                    <p>
                      <strong>Importante:</strong>{" "}
                      {proposal.estimate
                        ? "resultado preliminar; custos não informados não estão incluídos e nada será lançado no caixa."
                        : "a memória só será persistida após esta confirmação e não cria uma obra contratada."}
                    </p>
                  </>
                ) : (
                  <>
                    <dl>
                      <div>
                        <dt>Cliente</dt>
                        <dd>
                          {proposal.client.name}
                          {!proposal.client.isNew && " · já cadastrado"}
                        </dd>
                      </div>
                      {proposal.client.phone && (
                        <div>
                          <dt>Telefone</dt>
                          <dd>{proposal.client.phone}</dd>
                        </div>
                      )}
                      {proposal.client.address && (
                        <div>
                          <dt>Endereço do cliente</dt>
                          <dd>{proposal.client.address}</dd>
                        </div>
                      )}
                      {proposal.project && (
                        <>
                          <div>
                            <dt>Obra</dt>
                            <dd>{proposal.project.name}</dd>
                          </div>
                          {proposal.project.address && (
                            <div>
                              <dt>Endereço da obra</dt>
                              <dd>{proposal.project.address}</dd>
                            </div>
                          )}
                          {proposal.project.startsOn && (
                            <div>
                              <dt>Início</dt>
                              <dd>{formatDate(proposal.project.startsOn)}</dd>
                            </div>
                          )}
                          {proposal.project.pricingModel && (
                            <div>
                              <dt>Modalidade</dt>
                              <dd>
                                {
                                  {
                                    fixed_contract: "Empreitada",
                                    stage: "Por etapas",
                                    hourly: "Por hora",
                                  }[proposal.project.pricingModel]
                                }
                              </dd>
                            </div>
                          )}
                          {(proposal.project.contractedAmountCents ||
                            proposal.project.hourlyRateCents) && (
                            <div>
                              <dt>
                                {proposal.project.hourlyRateCents ? "Valor por hora" : "Contrato"}
                              </dt>
                              <dd>
                                {formatMoney(
                                  proposal.project.hourlyRateCents ??
                                    proposal.project.contractedAmountCents!,
                                )}
                              </dd>
                            </div>
                          )}
                        </>
                      )}
                    </dl>
                    <p>
                      <strong>Efeito financeiro:</strong> nenhum recebimento ou despesa será criado
                      por este cadastro.
                    </p>
                  </>
                )}
                {proposal.status === "pending" && (
                  <footer>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={Boolean(proposalActionId)}
                      onClick={() => void cancelProposal(proposal)}
                    >
                      <X size={17} /> Cancelar
                    </button>
                    <button
                      type="button"
                      className="secondary-button"
                      disabled={Boolean(proposalActionId)}
                      onClick={() => void cancelProposal(proposal, true)}
                    >
                      <Pencil size={17} /> Corrigir
                    </button>
                    <button
                      type="button"
                      className="primary-button"
                      disabled={Boolean(proposalActionId)}
                      onClick={() => void confirmProposal(proposal)}
                    >
                      {proposalActionId === proposal.id ? (
                        <span className="spinner" />
                      ) : (
                        <CheckCircle2 size={17} />
                      )}
                      {proposalActionLabel(proposal)}
                    </button>
                  </footer>
                )}
              </article>
            ))}
            {sending && (
              <article className="assistant-message assistant">
                <span>
                  <Bot size={18} />
                </span>
                <div>
                  <strong>Assistente Aires</strong>
                  <p className="assistant-typing">Consultando dados autorizados…</p>
                </div>
              </article>
            )}
            <div ref={endRef} />
          </div>
          {!enabled && (
            <p className="assistant-error">
              O Assistente Aires ainda não foi configurado neste ambiente.
            </p>
          )}
          {error && (
            <p className="assistant-error" role="alert">
              {error}
            </p>
          )}
          {voiceState === "recording" && (
            <div className="voice-recorder recording" role="status">
              <span className="recording-indicator">
                <i />
                Microfone ativo
              </span>
              <strong>{formatTimer(recordingSeconds)}</strong>
              <div>
                <button
                  type="button"
                  className="voice-stop"
                  onClick={stopRecording}
                  aria-label="Parar gravação"
                >
                  <Square size={17} />
                  Parar
                </button>
                <button
                  type="button"
                  className="voice-cancel"
                  onClick={cancelRecording}
                  aria-label="Cancelar gravação"
                >
                  <X size={18} />
                  Cancelar
                </button>
              </div>
            </div>
          )}
          {voiceState === "transcribing" && (
            <div className="voice-recorder transcribing" role="status">
              <span className="spinner" />
              <div>
                <strong>Transcrevendo áudio…</strong>
                <small>O texto aparecerá no campo abaixo.</small>
              </div>
            </div>
          )}
          {voiceState === "recorded" && audioBlob && (
            <div className="voice-recorder review">
              <div>
                <strong>Não foi possível transcrever automaticamente</strong>
                <small>{formatTimer(recordingSeconds)} · ouça ou tente novamente</small>
              </div>
              {audioUrl && (
                <audio controls preload="metadata" src={audioUrl}>
                  Seu navegador não reproduz este áudio.
                </audio>
              )}
              <div className="voice-review-actions">
                <button type="button" className="secondary-button" onClick={clearRecording}>
                  <Trash2 size={16} />
                  Descartar
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void startRecording()}
                >
                  <RotateCcw size={16} />
                  Gravar novamente
                </button>
                <button
                  type="button"
                  className="primary-button"
                  onClick={() => void transcribeRecording()}
                >
                  Tentar transcrever novamente
                </button>
              </div>
            </div>
          )}
          <form className="assistant-composer" onSubmit={submit}>
            <label htmlFor="assistant-message" className="sr-only">
              Pergunta para o Assistente Aires
            </label>
            <textarea
              id="assistant-message"
              rows={2}
              maxLength={1000}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  void send(draft);
                }
              }}
              placeholder="Ex.: Lembra daquela reforma do Carlos?"
              disabled={
                !enabled || sending || voiceState === "recording" || voiceState === "transcribing"
              }
            />
            <button
              className="voice-button"
              type="button"
              onClick={() => void startRecording()}
              disabled={
                !enabled || sending || voiceState === "recording" || voiceState === "transcribing"
              }
              aria-label="Gravar mensagem de voz"
              title="Gravar mensagem de voz"
            >
              <Mic size={20} />
            </button>
            <button
              className="primary-button"
              type="submit"
              disabled={
                !draft.trim() ||
                !enabled ||
                sending ||
                voiceState === "recording" ||
                voiceState === "transcribing"
              }
              aria-label="Enviar pergunta"
            >
              <Send size={19} />
              <span>Enviar</span>
            </button>
          </form>
        </div>
        <aside className="assistant-suggestions">
          <h2>Sugestões</h2>
          <p>Perguntas rápidas para começar</p>
          {suggestions.map((suggestion) => (
            <button
              key={suggestion}
              onClick={() => void send(suggestion)}
              disabled={!enabled || sending}
            >
              <Sparkles size={16} />
              <span>{suggestion}</span>
            </button>
          ))}
        </aside>
      </div>
    </section>
  );
}
