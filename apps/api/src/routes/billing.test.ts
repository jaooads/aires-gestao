import express from "express";
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { billingRouter } from "./billing.js";

const { issue, download } = vi.hoisted(() => ({ issue: vi.fn(), download: vi.fn() }));
vi.mock("../services/billing-store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/billing-store.js")>()),
  issueBilling: issue,
  downloadBilling: download,
}));
vi.mock("../middleware/auth.js", () => ({
  requireAuth: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.auth = { user: { id: "test-user" }, organizationId: "test-organization", role: "owner" };
    next();
  },
  allowRoles: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
    next(),
}));

const id = "dea9de32-42d8-4b23-9c72-06a249dd357b";
let base: string;
let server: Server;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), billingRouter);
  app.use(
    (
      error: { status?: number; name: string },
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      res.sendStatus(error.status ?? (error.name === "ZodError" ? 400 : 500));
    },
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test_server_unavailable");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("confirmação e download de faturamento", () => {
  it("rejeita a emissão até o cliente confirmar a versão", async () => {
    const send = (body: object) =>
      fetch(`${base}/${id}/issue`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      });
    expect((await send({ version: 3 })).status).toBe(400);
    expect((await send({ confirmed: true })).status).toBe(400);
    expect(issue).not.toHaveBeenCalled();
    issue.mockResolvedValue({ id, version: 3, number: 7 });
    expect((await send({ version: 3, confirmed: true })).status).toBe(200);
    expect(issue).toHaveBeenCalledWith({ org: "test-organization", user: "test-user" }, id, 3);
  });

  it("retorna o PDF como anexo privado com o contexto da organização autenticada", async () => {
    download.mockResolvedValue({ number: 7, pdf: Buffer.from("%PDF- fixture") });
    const response = await fetch(`${base}/${id}/pdf`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("faturamento-aires-7.pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.text()).toBe("%PDF- fixture");
    expect(download).toHaveBeenCalledWith({ org: "test-organization", user: "test-user" }, id);
  });
});
