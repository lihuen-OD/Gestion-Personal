import type { RoleName } from "@prisma/client";

declare global {
  namespace Express {
    interface AuthUser {
      id: string;
      email: string;
      name: string;
      role: RoleName;
      companyId?: string | null;
      /**
       * Nivel 3 con grupos de turnos restringidos (`User.shiftGroupScopeRestricted`).
       * Ausente = herencia completa de sus Nivel 2. `supervisorUserIds` son sólo
       * candidatos: cada query vuelve a verificar rol, estado, supervisión y grupos.
       */
      shiftGroupRestriction?: { readonly supervisorUserIds: readonly string[] };
    }

    interface Request {
      user?: AuthUser;
      // Lo setea sólo requireClockDevice (modules/clock-devices). Nunca
      // incluye tokenHash ni pairingCodeHash y nunca convive con req.user.
      clockDevice?: {
        id: string;
        status: "PENDING" | "ACTIVE" | "REVOKED";
        name: string | null;
      };
      clockPunchTimings?: { authMs?: number; parseMs?: number };
    }
  }
}

export {};
