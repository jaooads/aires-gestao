import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  SUPABASE_URL: z.string().url(),
  SUPABASE_PUBLISHABLE_KEY: z.string().min(10),
  SUPABASE_SECRET_KEY: z.string().min(10),
  SUPABASE_DB_SCHEMA: z
    .string()
    .regex(/^[a-z][a-z0-9_]*$/)
    .default("aires"),
  OPENAI_API_KEY: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.string().min(10).optional(),
  ),
  OPENAI_MODEL: z.string().min(1).default("gpt-6.2-astra"),
  OPENAI_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(20_000),
  OPENAI_TRANSCRIPTION_MODEL: z.string().min(1).default("gpt-4o-mini-transcribe"),
  OPENAI_TRANSCRIPTION_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
  AI_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(60).default(10),
  AI_MAX_OUTPUT_TOKENS: z.coerce.number().int().min(100).max(4_000).default(700),
  AI_MAX_TOOL_CALLS: z.coerce.number().int().min(1).max(10).default(4),
  AI_HISTORY_MESSAGES: z.coerce.number().int().min(2).max(20).default(8),
  AI_CONTEXT_TTL_MINUTES: z.coerce.number().int().min(5).max(1_440).default(60),
  AI_MONTHLY_TOKEN_BUDGET: z.coerce.number().int().min(1_000).default(250_000),
  AI_AUDIO_MAX_BYTES: z.coerce.number().int().min(1_024).max(25_000_000).default(10_485_760),
  AI_AUDIO_MAX_DURATION_SECONDS: z.coerce.number().int().min(1).max(600).default(120),
  AI_TRANSCRIPTION_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(30).default(5),
});

export const config = envSchema.parse(process.env);
