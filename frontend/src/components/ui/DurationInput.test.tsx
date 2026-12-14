import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { durationInputMinutes } from "../../utils/duration";
import { DurationInput } from "./DurationInput";

function Harness({ initial = "", maxMinutes = 1440, required, error }: { initial?: string; maxMinutes?: number; required?: boolean; error?: string }) {
  const [text, setText] = useState(initial);
  const minutes = durationInputMinutes(text, { maxMinutes });
  return <>
    <DurationInput label="Horas trabajadas" value={text} onChange={setText} maxMinutes={maxMinutes} required={required} error={error} />
    <output data-testid="minutes">{minutes === null ? "null" : String(minutes)}</output>
  </>;
}

describe("DurationInput", () => {
  it("tiene nombre accesible, ayuda vinculada y un teclado que permite «:»", () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas" });
    expect(input).toHaveAttribute("inputmode", "text");
    expect(input).toHaveAttribute("placeholder", "HH:MM");
    expect(input).toHaveAccessibleDescription(/por ejemplo 08:30/);
  });

  it("8:17 son exactamente 497 minutos y al salir se normaliza a 08:17", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas" });
    await userEvent.type(input, "8:17");
    expect(screen.getByTestId("minutes")).toHaveTextContent("497");
    await userEvent.tab();
    expect(input).toHaveValue("08:17");
  });

  it("acepta horas enteras y el separador «h» (teclados sin «:»)", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas" });
    await userEvent.type(input, "8");
    await userEvent.tab();
    expect(input).toHaveValue("08:00");
    expect(screen.getByTestId("minutes")).toHaveTextContent("480");
    await userEvent.clear(input);
    await userEvent.type(input, "9h16");
    expect(screen.getByTestId("minutes")).toHaveTextContent("556");
  });

  it("vacío no es cero: 0:00 es un valor explícito", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas" });
    expect(screen.getByTestId("minutes")).toHaveTextContent("null");
    await userEvent.type(input, "0:00");
    expect(screen.getByTestId("minutes")).toHaveTextContent("0");
  });

  it("un decimal se marca inválido al salir del campo, con un mensaje claro y sin convertirlo", async () => {
    render(<Harness />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas" });
    await userEvent.type(input, "8.17");
    expect(input).not.toHaveAttribute("aria-invalid");
    await userEvent.tab();
    expect(input).toHaveValue("8.17");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(/no decimales/);
    expect(input).toHaveAccessibleDescription(/no decimales/);
    expect(screen.getByTestId("minutes")).toHaveTextContent("null");
  });

  it("respeta el máximo del campo", async () => {
    render(<Harness maxMinutes={1440} />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas" });
    await userEvent.type(input, "25:00");
    await userEvent.tab();
    expect(screen.getByRole("alert")).toHaveTextContent("El máximo es 24:00.");
  });

  it("requerido: avisa al salir vacío", async () => {
    render(<Harness required />);
    const input = screen.getByRole("textbox", { name: "Horas trabajadas *" });
    await userEvent.click(input);
    await userEvent.tab();
    expect(screen.getByRole("alert")).toHaveTextContent("Completá la duración.");
  });

  it("muestra el error externo (regla de negocio)", () => {
    render(<Harness initial="10:00" error="Supera las Horas base del día." />);
    expect(screen.getByRole("alert")).toHaveTextContent("Supera las Horas base del día.");
    expect(screen.getByRole("textbox", { name: "Horas trabajadas" })).toHaveAttribute("aria-invalid", "true");
  });
});
