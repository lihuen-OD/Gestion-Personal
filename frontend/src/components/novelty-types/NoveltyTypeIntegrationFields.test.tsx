import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { NoveltyTypeIntegrationFields } from "./NoveltyTypeIntegrationFields";
import { emptyNoveltyType } from "./NoveltyTypeFields";
import { noveltyTypeIssues } from "../../utils/noveltyTypeCoverage";
import type { NoveltyType } from "../../types/noveltyType.types";

// FN4 §21 (Codex Review 2/3 de FN4, P2): la estrategia conservada se valida
// (también en el backend) aunque la exportación esté desactivada.
function conflicting(exportsToFinnegans: boolean): NoveltyType {
  const base = emptyNoveltyType();
  return {
    ...base,
    name: "Tipo",
    description: "Descripción",
    finnegansCode: "ENF",
    finnegansName: "Enfermedad",
    rules: { ...base.rules, exportsToFinnegans, finnegansValueUnit: "HOURS", finnegansPeriodStrategy: "START_MONTH" },
    coverage: { ...base.coverage, mode: "FIXED_MINUTES", fixedMinutes: 480, onDayOff: "COVER", onHoliday: "COVER" },
  };
}

describe("NoveltyTypeIntegrationFields — conflicto de estrategia", () => {
  it("con la exportación desactivada: muestra el conflicto y cómo corregirlo, sin cambiar la configuración", () => {
    const item = conflicting(false);
    const setItem = vi.fn();
    render(<NoveltyTypeIntegrationFields item={item} setItem={setItem} issues={noveltyTypeIssues(item)} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/no puede exportarse sólo en el mes de inicio/i);
    expect(alert).toHaveTextContent(/activá «Exportar esta novedad a Finnegans» para corregirla/i);
    expect(setItem).not.toHaveBeenCalled();
    expect(item.rules).toMatchObject({ finnegansPeriodStrategy: "START_MONTH", finnegansValueUnit: "HOURS" });
  });

  it("con la exportación activada: el conflicto se muestra junto al campo, una sola vez", () => {
    const item = conflicting(true);
    render(<NoveltyTypeIntegrationFields item={item} setItem={vi.fn()} issues={noveltyTypeIssues(item)} />);
    const alerts = screen.getAllByRole("alert").filter((alert) => /mes de inicio/i.test(alert.textContent ?? ""));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).not.toHaveTextContent(/desactivada/);
  });
});
