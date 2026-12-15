-- Nivel 3: alcance por grupos de turnos explícito. Aditiva; las filas
-- existentes quedan en false (herencia completa, comportamiento previo).
ALTER TABLE "User" ADD COLUMN "shiftGroupScopeRestricted" BOOLEAN NOT NULL DEFAULT false;
