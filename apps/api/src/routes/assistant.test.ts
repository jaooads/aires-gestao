import { describe, expect, it } from "vitest";
import { config } from "../config.js";
import {
  assistantProposalConfirmationMessage,
  consumeAssistantRateLimit,
  consumeTranscriptionRateLimit,
  mapAssistantError,
  mapTranscriptionError,
} from "./assistant.js";

describe("assistant operational controls", () => {
  it("uses grammatically correct confirmation messages", () => {
    expect(assistantProposalConfirmationMessage("expense")).toBe(
      "Despesa confirmada e registrada com sucesso.",
    );
    expect(assistantProposalConfirmationMessage("worker_advance")).toBe(
      "Vale / adiantamento confirmado e registrado com sucesso.",
    );
  });

  it("rate limits repeated calls per organization and user", () => {
    const key = `org:user:${Math.random()}`;
    for (let index = 0; index < config.AI_RATE_LIMIT_PER_MINUTE; index += 1)
      expect(consumeAssistantRateLimit(key, 10_000)).toBe(true);
    expect(consumeAssistantRateLimit(key, 10_000)).toBe(false);
    expect(consumeAssistantRateLimit(key, 70_001)).toBe(true);
  });

  it("uses an independent, stricter limit for transcription", () => {
    const key = `voice:${Math.random()}`;
    for (let index = 0; index < config.AI_TRANSCRIPTION_RATE_LIMIT_PER_MINUTE; index += 1)
      expect(consumeTranscriptionRateLimit(key, 10_000)).toBe(true);
    expect(consumeTranscriptionRateLimit(key, 10_000)).toBe(false);
    expect(consumeTranscriptionRateLimit(key, 70_001)).toBe(true);
  });

  it("isolates transcription limits by organization and user", () => {
    const first = `org-a:user:${Math.random()}`;
    const second = `org-b:user:${Math.random()}`;
    for (let index = 0; index < config.AI_TRANSCRIPTION_RATE_LIMIT_PER_MINUTE; index += 1)
      consumeTranscriptionRateLimit(first, 20_000);
    expect(consumeTranscriptionRateLimit(first, 20_000)).toBe(false);
    expect(consumeTranscriptionRateLimit(second, 20_000)).toBe(true);
  });

  it.each([
    [Object.assign(new Error("timeout"), { name: "APIConnectionTimeoutError" }), 504, "ai_timeout"],
    [
      Object.assign(new Error("limited"), { name: "RateLimitError" }),
      429,
      "ai_provider_rate_limited",
    ],
    [new Error("assistant_tool_limit"), 422, "ai_tool_limit"],
    [new Error("provider failure"), 502, "ai_unavailable"],
  ])("maps provider failures without leaking details", (error, status, code) => {
    const mapped = mapAssistantError(error);
    expect(mapped.status).toBe(status);
    expect(mapped.code).toBe(code);
    expect(mapped.message).not.toContain(error.message);
  });

  it.each([
    [
      Object.assign(new Error("timeout"), { name: "APIConnectionTimeoutError" }),
      504,
      "transcription_timeout",
    ],
    [
      Object.assign(new Error("limited"), { name: "RateLimitError" }),
      429,
      "transcription_provider_rate_limited",
    ],
    [new Error("provider failure"), 502, "transcription_unavailable"],
  ])("maps transcription provider failures safely", (error, status, code) => {
    const mapped = mapTranscriptionError(error);
    expect(mapped.status).toBe(status);
    expect(mapped.code).toBe(code);
    expect(mapped.message).not.toContain(error.message);
  });
});
