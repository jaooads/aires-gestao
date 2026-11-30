import { describe, expect, it } from "vitest";
import { config } from "../config.js";
import { normalizeTranscriptionResponse, validateAudioUpload } from "./audio-transcription.js";

function wavBuffer(durationSeconds: number): Buffer {
  const sampleRate = 8_000;
  const dataSize = Math.ceil(durationSeconds * sampleRate);
  const buffer = Buffer.alloc(44 + dataSize, 128);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate, 28);
  buffer.writeUInt16LE(1, 32);
  buffer.writeUInt16LE(8, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

describe("audio upload validation", () => {
  it("accepts a real supported audio container and calculates duration", async () => {
    const result = await validateAudioUpload(wavBuffer(1), "audio/wav");
    expect(result.family).toBe("wav");
    expect(result.durationSeconds).toBeCloseTo(1, 1);
  });

  it("accepts MIME parameters produced by MediaRecorder", async () => {
    const result = await validateAudioUpload(wavBuffer(1), "audio/wav;codecs=pcm");
    expect(result.mimeType).toBe("audio/wav");
  });

  it("rejects empty recordings", async () => {
    await expect(validateAudioUpload(Buffer.alloc(20), "audio/wav")).rejects.toMatchObject({
      status: 400,
      code: "audio_empty",
    });
  });

  it("rejects unsupported MIME types", async () => {
    await expect(
      validateAudioUpload(wavBuffer(1), "application/octet-stream"),
    ).rejects.toMatchObject({ status: 415, code: "audio_type_unsupported" });
  });

  it("rejects MIME spoofing and malicious files", async () => {
    await expect(validateAudioUpload(Buffer.alloc(512, 65), "audio/wav")).rejects.toMatchObject({
      status: 415,
      code: "audio_content_invalid",
    });
  });

  it("rejects files above the configured size", async () => {
    await expect(
      validateAudioUpload(Buffer.alloc(config.AI_AUDIO_MAX_BYTES + 1), "audio/wav"),
    ).rejects.toMatchObject({ status: 413, code: "audio_too_large" });
  });

  it("rejects recordings above the configured duration", async () => {
    await expect(
      validateAudioUpload(wavBuffer(config.AI_AUDIO_MAX_DURATION_SECONDS + 1), "audio/wav"),
    ).rejects.toMatchObject({ status: 413, code: "audio_too_long" });
  });
});

describe("transcription response", () => {
  it("returns only reviewed text and normalized usage", () => {
    expect(
      normalizeTranscriptionResponse({
        text: "  Quanto foi gasto?  ",
        usage: { type: "duration", seconds: 3.4 },
      }),
    ).toEqual({ text: "Quanto foi gasto?", usage: { type: "duration", seconds: 3.4 } });
  });

  it("rejects an empty provider transcription", () => {
    expect(() => normalizeTranscriptionResponse({ text: "   " })).toThrowError(
      "Não foi possível entender a gravação",
    );
  });
});
