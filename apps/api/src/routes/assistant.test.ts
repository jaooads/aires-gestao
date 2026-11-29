import { describe, expect, it } from "vitest";
import { config } from "../config.js";
import { consumeAssistantRateLimit, mapAssistantError } from "./assistant.js";

describe("assistant operational controls", () => {
  it("rate limits repeated calls per organization and user", () => {
    const key = `org:user:${Math.random()}`;
    for (let index = 0; index < config.AI_RATE_LIMIT_PER_MINUTE; index += 1) expect(consumeAssistantRateLimit(key, 10_000)).toBe(true);
    expect(consumeAssistantRateLimit(key, 10_000)).toBe(false);
    expect(consumeAssistantRateLimit(key, 70_001)).toBe(true);
  });

  it.each([
    [Object.assign(new Error("timeout"), { name: "APIConnectionTimeoutError" }), 504, "ai_timeout"],
    [Object.assign(new Error("limited"), { name: "RateLimitError" }), 429, "ai_provider_rate_limited"],
    [new Error("assistant_tool_limit"), 422, "ai_tool_limit"],
    [new Error("provider failure"), 502, "ai_unavailable"],
  ])("maps provider failures without leaking details", (error, status, code) => {
    const mapped = mapAssistantError(error);
    expect(mapped.status).toBe(status);
    expect(mapped.code).toBe(code);
    expect(mapped.message).not.toContain(error.message);
  });
});
