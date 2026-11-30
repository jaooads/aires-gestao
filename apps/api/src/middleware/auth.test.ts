import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { AppError } from "../errors.js";
import { allowRoles } from "./auth.js";

const requestFor = (role: "owner" | "viewer") =>
  ({ auth: { role, organizationId: "org", user: { id: "user" } } }) as Request;

describe("financial write authorization", () => {
  const middleware = allowRoles("owner", "admin", "finance");

  it("rejects viewers before a financial operation", () => {
    const next = vi.fn() as NextFunction;
    middleware(requestFor("viewer"), {} as Response, next);
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining<AppError>({ status: 403, code: "insufficient_role" }),
    );
  });

  it("allows an owner to continue", () => {
    const next = vi.fn() as NextFunction;
    middleware(requestFor("owner"), {} as Response, next);
    expect(next).toHaveBeenCalledWith();
  });
});
