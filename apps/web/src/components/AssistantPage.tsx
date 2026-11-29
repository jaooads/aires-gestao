import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Session } from "@supabase/supabase-js";
import { Bot, Send, Sparkles, Trash2, UserRound } from "lucide-react";
import { api } from "../lib/api";

type Message = { role: "user" | "assistant"; content: string };
const suggestions = [
  "Qual é o resumo financeiro da empresa?",
  "Quais obras estão ativas?",
  "Quanto temos a receber?",
  "Quais trabalhadores têm vales pendentes?",
];

export function AssistantPage({ session }: { session: Session }) {
  const [messages, setMessages] = useState<Message[]>([]);
  const [enabled, setEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.assistantHistory(session).then((result) => { setMessages(result.messages); setEnabled(result.enabled); }).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Não foi possível abrir o assistente.")).finally(() => setLoading(false));
  }, [session]);
  useEffect(() => { endRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, sending]);

  const send = async (text: string) => {
    const message = text.trim();
    if (!message || sending || !enabled) return;
    setDraft(""); setError(""); setSending(true);
    setMessages((current) => [...current, { role: "user", content: message }]);
    try {
      const result = await api.askAssistant(session, message);
      setMessages((current) => [...current, { role: "assistant", content: result.answer }]);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Não foi possível consultar agora.");
    } finally { setSending(false); }
  };
  const submit = (event: FormEvent) => { event.preventDefault(); void send(draft); };
  const clear = async () => {
    setError("");
    try { await api.clearAssistant(session); setMessages([]); } catch (reason) { setError(reason instanceof Error ? reason.message : "Não foi possível limpar a conversa."); }
  };

  return <section className="assistant-page">
    <div className="assistant-heading">
      <div><p className="eyebrow">CONSULTA INTELIGENTE</p><h1>Assistente Aires</h1><p>Consulte obras, finanças e equipe com os dados autorizados da sua empresa.</p></div>
      {messages.length > 0 && <button className="secondary-button" onClick={() => void clear()} disabled={sending}><Trash2 size={17} />Limpar conversa</button>}
    </div>
    <div className="assistant-layout">
      <div className="assistant-chat">
        <div className="assistant-notice"><Sparkles size={18} /><span><strong>Somente consulta.</strong> O assistente não cadastra, altera, paga ou exclui dados.</span></div>
        <div className="assistant-messages" aria-live="polite">
          {loading ? <div className="assistant-state"><span className="spinner" />Carregando conversa…</div> : messages.length === 0 ? <div className="assistant-welcome"><span><Bot size={28} /></span><h2>Como posso ajudar?</h2><p>Faça uma pergunta sobre os números e registros disponíveis no Aires Gestão.</p></div> : messages.map((message, index) => <article className={`assistant-message ${message.role}`} key={`${message.role}-${index}`}><span>{message.role === "assistant" ? <Bot size={18} /> : <UserRound size={18} />}</span><div><strong>{message.role === "assistant" ? "Assistente Aires" : "Você"}</strong><p>{message.content}</p></div></article>)}
          {sending && <article className="assistant-message assistant"><span><Bot size={18} /></span><div><strong>Assistente Aires</strong><p className="assistant-typing">Consultando dados autorizados…</p></div></article>}
          <div ref={endRef} />
        </div>
        {!enabled && <p className="assistant-error">O Assistente Aires ainda não foi configurado neste ambiente.</p>}
        {error && <p className="assistant-error" role="alert">{error}</p>}
        <form className="assistant-composer" onSubmit={submit}>
          <label htmlFor="assistant-message" className="sr-only">Pergunta para o Assistente Aires</label>
          <textarea id="assistant-message" rows={2} maxLength={1000} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void send(draft); } }} placeholder="Ex.: Quanto temos a receber?" disabled={!enabled || sending} />
          <button className="primary-button" type="submit" disabled={!draft.trim() || !enabled || sending} aria-label="Enviar pergunta"><Send size={19} /><span>Enviar</span></button>
        </form>
      </div>
      <aside className="assistant-suggestions"><h2>Sugestões</h2><p>Perguntas rápidas para começar</p>{suggestions.map((suggestion) => <button key={suggestion} onClick={() => void send(suggestion)} disabled={!enabled || sending}><Sparkles size={16} /><span>{suggestion}</span></button>)}</aside>
    </div>
  </section>;
}
