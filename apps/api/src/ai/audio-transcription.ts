import OpenAI, { toFile } from "openai";
import { parseBuffer } from "music-metadata";
import { config } from "../config.js";
import { AppError } from "../errors.js";

type AudioFamily = "webm" | "ogg" | "mp4" | "mpeg" | "wav" | "flac";

const mimeFamilies: Record<string, AudioFamily> = {
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "application/ogg": "ogg",
  "audio/mp4": "mp4",
  "video/mp4": "mp4",
  "audio/x-m4a": "mp4",
  "audio/m4a": "mp4",
  "audio/mpeg": "mpeg",
  "audio/mp3": "mpeg",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

const extensions: Record<AudioFamily, string> = {
  webm: "webm",
  ogg: "ogg",
  mp4: "m4a",
  mpeg: "mp3",
  wav: "wav",
  flac: "flac",
};

export type ValidatedAudio = {
  buffer: Buffer;
  mimeType: string;
  family: AudioFamily;
  durationSeconds: number;
};

function sniffFamily(buffer: Buffer): AudioFamily | null {
  if (buffer.length < 12) return null;
  if (buffer.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "webm";
  if (buffer.subarray(0, 4).toString("ascii") === "OggS") return "ogg";
  if (buffer.subarray(0, 4).toString("ascii") === "fLaC") return "flac";
  if (
    buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
    buffer.subarray(8, 12).toString("ascii") === "WAVE"
  )
    return "wav";
  if (buffer.subarray(4, 8).toString("ascii") === "ftyp") return "mp4";
  if (
    buffer.subarray(0, 3).toString("ascii") === "ID3" ||
    (buffer[0] === 0xff && ((buffer[1] ?? 0) & 0xe0) === 0xe0)
  )
    return "mpeg";
  return null;
}

export async function validateAudioUpload(
  buffer: Buffer,
  rawMimeType: string | undefined,
): Promise<ValidatedAudio> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 256)
    throw new AppError(400, "audio_empty", "A gravação está vazia ou incompleta.");
  if (buffer.length > config.AI_AUDIO_MAX_BYTES)
    throw new AppError(413, "audio_too_large", "O áudio ultrapassa o limite permitido.");

  const mimeType = rawMimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const expectedFamily = mimeFamilies[mimeType];
  if (!expectedFamily)
    throw new AppError(415, "audio_type_unsupported", "Este formato de áudio não é compatível.");
  const detectedFamily = sniffFamily(buffer);
  if (!detectedFamily || detectedFamily !== expectedFamily)
    throw new AppError(
      415,
      "audio_content_invalid",
      "O conteúdo do arquivo não corresponde a um áudio compatível.",
    );

  try {
    const metadata = await parseBuffer(
      buffer,
      { mimeType, size: buffer.length },
      { duration: true, skipCovers: true },
    );
    const durationSeconds = metadata.format.duration;
    if (!durationSeconds || !Number.isFinite(durationSeconds) || durationSeconds <= 0)
      throw new AppError(
        422,
        "audio_duration_unknown",
        "Não foi possível validar a duração desta gravação. Grave novamente.",
      );
    if (durationSeconds > config.AI_AUDIO_MAX_DURATION_SECONDS + 0.5)
      throw new AppError(
        413,
        "audio_too_long",
        `A gravação deve ter no máximo ${config.AI_AUDIO_MAX_DURATION_SECONDS} segundos.`,
      );
    return { buffer, mimeType, family: detectedFamily, durationSeconds };
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      415,
      "audio_content_invalid",
      "Não foi possível validar este arquivo de áudio.",
    );
  }
}

export type TranscriptionResult = {
  text: string;
  usage:
    | { type: "tokens"; inputTokens: number; outputTokens: number }
    | { type: "duration"; seconds: number }
    | null;
};

export interface AudioTranscriptionClient {
  transcribe(audio: ValidatedAudio): Promise<TranscriptionResult>;
}

export function normalizeTranscriptionResponse(response: {
  text: string;
  usage?:
    | { type: "tokens"; input_tokens: number; output_tokens: number }
    | { type: "duration"; seconds: number };
}): TranscriptionResult {
  const text = response.text.trim();
  if (!text)
    throw new AppError(
      422,
      "audio_unintelligible",
      "Não foi possível entender a gravação. Tente novamente falando mais perto do microfone.",
    );
  const usage =
    response.usage?.type === "tokens"
      ? {
          type: "tokens" as const,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        }
      : response.usage?.type === "duration"
        ? { type: "duration" as const, seconds: response.usage.seconds }
        : null;
  return { text, usage };
}

export function createAudioTranscriptionClient(): AudioTranscriptionClient | null {
  if (!config.OPENAI_API_KEY) return null;
  const client = new OpenAI({
    apiKey: config.OPENAI_API_KEY,
    timeout: config.OPENAI_TRANSCRIPTION_TIMEOUT_MS,
    maxRetries: 0,
  });
  return {
    async transcribe(audio) {
      const file = await toFile(audio.buffer, `gravacao.${extensions[audio.family]}`, {
        type: audio.mimeType,
      });
      const response = await client.audio.transcriptions.create({
        file,
        model: config.OPENAI_TRANSCRIPTION_MODEL,
        language: "pt",
        response_format: "json",
        prompt:
          "Aires Construções. Obras, trabalhadores, vales, despesas, recebimentos e fechamentos.",
      });
      return normalizeTranscriptionResponse(response);
    },
  };
}

export function transcriptionFileLimit(): number {
  return config.AI_AUDIO_MAX_BYTES;
}
