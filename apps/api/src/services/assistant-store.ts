import { config } from "../config.js";
import { adminClient } from "../supabase.js";
import type { AssistantMessage, AssistantUsage } from "../ai/assistant-service.js";

export async function loadAssistantHistory(
  organizationId: string,
  userId: string,
): Promise<AssistantMessage[]> {
  const { data, error } = await adminClient
    .from("ai_assistant_conversations")
    .select("messages, expires_at")
    .eq("organization_id", organizationId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  if (!data || new Date(data.expires_at).getTime() <= Date.now()) return [];
  return Array.isArray(data.messages) ? (data.messages as AssistantMessage[]) : [];
}

export async function saveAssistantHistory(
  organizationId: string,
  userId: string,
  messages: AssistantMessage[],
): Promise<void> {
  const expiresAt = new Date(Date.now() + config.AI_CONTEXT_TTL_MINUTES * 60_000).toISOString();
  const limited = messages
    .slice(-config.AI_HISTORY_MESSAGES)
    .map((message) => ({ role: message.role, content: message.content.slice(0, 2_000) }));
  const { error } = await adminClient.from("ai_assistant_conversations").upsert(
    {
      organization_id: organizationId,
      user_id: userId,
      messages: limited,
      expires_at: expiresAt,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "organization_id,user_id" },
  );
  if (error) throw error;
}

export async function clearAssistantHistory(organizationId: string, userId: string): Promise<void> {
  const { error } = await adminClient
    .from("ai_assistant_conversations")
    .delete()
    .eq("organization_id", organizationId)
    .eq("user_id", userId);
  if (error) throw error;
}

export async function getMonthlyTokenUsage(organizationId: string): Promise<number> {
  const start = new Date();
  start.setUTCDate(1);
  const date = start.toISOString().slice(0, 10);
  const { data, error } = await adminClient
    .from("ai_assistant_usage_daily")
    .select("input_tokens, output_tokens")
    .eq("organization_id", organizationId)
    .gte("usage_date", date);
  if (error) throw error;
  return (data ?? []).reduce(
    (total, row) => total + Number(row.input_tokens) + Number(row.output_tokens),
    0,
  );
}

export async function recordAssistantUsage(
  organizationId: string,
  usage: AssistantUsage,
): Promise<void> {
  const { error } = await adminClient.rpc("record_ai_assistant_usage", {
    p_organization_id: organizationId,
    p_request_count: usage.requests,
    p_tool_call_count: usage.toolCalls,
    p_input_tokens: usage.inputTokens,
    p_output_tokens: usage.outputTokens,
  });
  if (error) throw error;
}
