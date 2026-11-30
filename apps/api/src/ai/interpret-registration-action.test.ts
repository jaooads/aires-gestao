import { describe, expect, it } from "vitest";
import {
  findRegistrationMatches,
  validateInterpretedRegistration,
} from "../services/assistant-registration-proposals.js";
import { isRegistrationActionRequest } from "./interpret-registration-action.js";

const projectAction = {
  intent: "create_project" as const,
  confirmedProject: true,
  clientName: "Roberto",
  clientPhone: null,
  clientAddress: null,
  projectName: "Ampliação da casa",
  projectAddress: null,
  projectDescription: null,
  startsOn: null,
  endsOn: null,
  contractedAmountCents: null,
  pricingModel: null,
  hourlyRateCents: null,
  clarification: null,
};

describe("assistant registration routing", () => {
  it.each([
    "Cadastre Carlos da Silva como cliente",
    "Crie uma obra de ampliação para o Roberto",
    "Fechei uma obra com o Carlos por 85 mil reais",
  ])("detects an explicit registration: %s", (message) => {
    expect(isRegistrationActionRequest(message)).toBe(true);
  });

  it.each([
    "Fui visitar uma possível obra de 40 mil reais",
    "Qual é o valor da obra do Centro?",
    "Mostre os clientes das obras ativas",
  ])("keeps opportunities and queries out of the write flow: %s", (message) => {
    expect(isRegistrationActionRequest(message)).toBe(false);
  });
});

describe("assistant registration validation", () => {
  it("accepts a contracted project with the real required fields", () => {
    expect(() => validateInterpretedRegistration(projectAction)).not.toThrow();
  });

  it("rejects an opportunity that is not contracted", () => {
    expect(() =>
      validateInterpretedRegistration({ ...projectAction, confirmedProject: false }),
    ).toThrowError(expect.objectContaining({ code: "unconfirmed_project" }));
  });

  it("asks for the client instead of inventing it", () => {
    expect(() =>
      validateInterpretedRegistration({ ...projectAction, clientName: null }),
    ).toThrowError(expect.objectContaining({ code: "missing_client_name" }));
  });

  it("requires a pricing model when a contract amount is informed", () => {
    expect(() =>
      validateInterpretedRegistration({
        ...projectAction,
        contractedAmountCents: 8_500_000,
      }),
    ).toThrowError(expect.objectContaining({ code: "missing_pricing_model" }));
  });

  it("requires the hourly rate for hourly contracts", () => {
    expect(() =>
      validateInterpretedRegistration({ ...projectAction, pricingModel: "hourly" }),
    ).toThrowError(expect.objectContaining({ code: "missing_hourly_rate" }));
  });

  it("detects duplicate and ambiguous normalized names", () => {
    const clients = [
      { id: "1", name: "José da Silva" },
      { id: "2", name: "José Souza" },
    ];
    expect(findRegistrationMatches(clients, "JOSE")).toHaveLength(2);
    expect(findRegistrationMatches(clients, "Jose da Silva")).toEqual([clients[0]]);
  });
});
