import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { AppShell } from "./AppShell";
import { workforceApiService } from "../services/api/workforceApiService";

const user = { id: "user-1", name: "Ana Prueba", email: "", role: "Nivel 1 - RRHH" };
vi.mock("../context/AuthContext", () => ({ useAuth: () => ({ user, login: vi.fn(), logout: vi.fn() }) }));
vi.mock("../services/api/workforceApiService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/api/workforceApiService")>();
  return { ...actual, workforceApiService: { ...actual.workforceApiService, unreadNotificationCount: vi.fn() } };
});

const deferred = () => { let resolve!: (value: number) => void; const promise = new Promise<number>((done) => { resolve = done; }); return { promise, resolve }; };
const bell = () => screen.getByRole("button", { name: "Abrir notificaciones" });

beforeEach(() => {
  vi.mocked(workforceApiService.unreadNotificationCount).mockReset();
  Element.prototype.scrollTo = vi.fn() as never;
});

describe("AppShell — campana de notificaciones", () => {
  it("una respuesta anterior que llega tarde no pisa el contador más nuevo", async () => {
    const [first, second] = [deferred(), deferred()];
    vi.mocked(workforceApiService.unreadNotificationCount).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    render(<MemoryRouter><AppShell>contenido</AppShell></MemoryRouter>);
    act(() => { window.dispatchEvent(new Event("app:notifications-changed")); });
    await act(async () => { second.resolve(3); });
    expect(bell()).toHaveTextContent("3");
    await act(async () => { first.resolve(5); });
    expect(bell()).toHaveTextContent("3");
  });
});
