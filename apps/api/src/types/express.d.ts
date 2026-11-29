import type { OrganizationRole } from "@aires/shared";

declare global {
  namespace Express {
    interface Request {
      auth: {
        user: { id: string };
        organizationId: string;
        role: OrganizationRole;
      };
    }
  }
}

export {};

