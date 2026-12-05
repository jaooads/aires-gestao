import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { app } from "../app.js";

describe("assistant authentication", () => {
  let server: Server;
  let baseUrl = "";

  beforeAll(async () => {
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test_server_unavailable");
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it("rejects audio before reading the upload when authentication is missing", async () => {
    const response = await fetch(`${baseUrl}/api/assistant/transcribe`, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: Buffer.alloc(512),
    });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "missing_token" } });
  });

  it.each([
    ["GET", "/api/assistant/proposals"],
    ["POST", "/api/assistant/proposals/00000000-0000-4000-8000-000000000000/confirm"],
    ["POST", "/api/assistant/proposals/00000000-0000-4000-8000-000000000000/cancel"],
    ["GET", "/api/billing"],
    ["GET", "/api/billing/00000000-0000-4000-8000-000000000000/pdf"],
    ["POST", "/api/billing/00000000-0000-4000-8000-000000000000/issue"],
  ])("rejects unauthenticated financial proposal operation %s %s", async (method, path) => {
    const response = await fetch(`${baseUrl}${path}`, { method });
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "missing_token" } });
  });
});
