import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { Bot, Mic, RotateCcw, Send, Sparkles, Square, Trash2, UserRound, X } from "lucide-react";
import { api } from "../lib/api";

type Message = { role: "user" | "assistant"; content: string };
const suggestions = [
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

export function AssistantPage({ session }: { session: Session }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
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
    void api
      .assistantHistory(session)
      .then((result) => {
        setMessages(result.messages);
        setEnabled(result.enabled);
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
    if (!message || sending || !enabled) return;
    setDraft("");
    setError("");
    setSending(true);
    setMessages((current) => [...current, { role: "user", content: message }]);
    try {
      const result = await api.askAssistant(session, message);
      setMessages((current) => [...current, { role: "assistant", content: result.answer }]);
      if (transcribed) clearRecording();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível consultar agora.");
    } finally {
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
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível limpar a conversa.");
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
      <div className="assistant-layout">
        <div className="assistant-chat">
          <div className="assistant-notice">
            <Sparkles size={18} />
            <span>
              <strong>Somente consulta.</strong> O assistente não cadastra, altera, paga ou exclui
              dados.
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
              placeholder="Ex.: Quanto temos a receber?"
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
