import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { AppError } from "./AppError";
import { errorCode } from "./errorCode";

const MESSAGE = 'ConnectorError { kind: QueryError(PostgresError { code: "23514", message: "violates", detail: Some("Failing row contains (Pérez, Ana · Legajo 123)") }) }';

describe("errorCode", () => {
  it.each<[string, unknown, string]>([
    ["AppError", new AppError("La persona Ana Pérez no existe", 404, "EMPLOYEE_NOT_FOUND"), "EMPLOYEE_NOT_FOUND"],
    ["Prisma conocido", new Prisma.PrismaClientKnownRequestError("Ana", { code: "P2002", clientVersion: "x" }), "P2002"],
    ["SQL crudo", new Prisma.PrismaClientKnownRequestError("Ana", { code: "P2010", clientVersion: "x", meta: { code: "40P01", message: "Ana" } }), "P2010:40P01"],
    ["Prisma desconocido", new Prisma.PrismaClientUnknownRequestError(MESSAGE, { clientVersion: "x" }), "PrismaClientUnknownRequestError:23514"],
    ["error común", new TypeError("Ana Pérez"), "TypeError"],
    ["código que no es un identificador", Object.assign(new Error("x"), { code: "Ana Pérez" }), "Error"],
    ["algo que no es un error", "Ana Pérez", "UNKNOWN"],
  ])("%s", (_name, error, expected) => expect(errorCode(error)).toBe(expected));
});
