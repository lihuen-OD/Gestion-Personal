import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveBackupPath } from "./holidayDefaultCoverageTransition";

vi.mock("../../shared/prisma/client", () => ({ prisma: {} }));

describe("resolveBackupPath — el respaldo nunca queda dentro del repositorio", () => {
  let base = "";
  let repo = "";
  let outside = "";
  const INSIDE = /fuera del repositorio/;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), "backup-path-")));
    repo = join(base, "repo");
    outside = join(base, "respaldos");
    mkdirSync(join(repo, "backend"), { recursive: true });
    mkdirSync(outside);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("acepta un archivo nuevo fuera del repositorio, también por ruta relativa, y devuelve la ruta real", () => {
    expect(resolveBackupPath(join(outside, "b.json"), repo)).toBe(join(outside, "b.json"));
    expect(resolveBackupPath(relative(process.cwd(), join(outside, "b.json")), repo)).toBe(join(outside, "b.json"));
    // Un directorio vecino con el mismo prefijo no es el repositorio.
    mkdirSync(`${repo}-respaldos`);
    expect(resolveBackupPath(join(`${repo}-respaldos`, "b.json"), repo)).toBe(join(`${repo}-respaldos`, "b.json"));
  });

  it("rechaza rutas dentro del repositorio: raíz, subdirectorio, relativa y con ..", () => {
    for (const path of [join(repo, "b.json"), join(repo, "backend", "b.json"), `${outside}/../repo/backend/b.json`]) expect(() => resolveBackupPath(path, repo)).toThrow(INSIDE);
    expect(() => resolveBackupPath("backup.json", process.cwd())).toThrow(INSIDE);
  });

  it("rechaza un enlace simbólico que termina en el repositorio y reconoce un repositorio recibido por enlace", () => {
    symlinkSync(join(repo, "backend"), join(outside, "enlace"));
    symlinkSync(repo, join(base, "repo-enlace"));
    expect(() => resolveBackupPath(join(outside, "enlace", "b.json"), repo)).toThrow(INSIDE);
    expect(() => resolveBackupPath(join(repo, "b.json"), join(base, "repo-enlace"))).toThrow(INSIDE);
  });

  it("un enlace del repositorio hacia afuera devuelve el destino real", () => {
    symlinkSync(outside, join(repo, "externo"));
    expect(resolveBackupPath(join(repo, "externo", "b.json"), repo)).toBe(join(outside, "b.json"));
  });

  it("rechaza otro árbol de Git (worktree: .git es un archivo)", () => {
    mkdirSync(join(base, "worktree", "sub"), { recursive: true });
    writeFileSync(join(base, "worktree", ".git"), "gitdir: x");
    expect(() => resolveBackupPath(join(base, "worktree", "sub", "b.json"), repo)).toThrow(INSIDE);
  });

  it("rechaza un destino existente, un enlace colgado y un directorio inexistente", () => {
    writeFileSync(join(outside, "viejo.json"), "{}");
    symlinkSync(join(repo, "b.json"), join(outside, "colgado.json"));
    for (const name of ["viejo.json", "colgado.json"]) expect(() => resolveBackupPath(join(outside, name), repo)).toThrow(/ya existe/);
    expect(() => resolveBackupPath(join(outside, "nuevo", "b.json"), repo)).toThrow(/no existe/);
  });
});
