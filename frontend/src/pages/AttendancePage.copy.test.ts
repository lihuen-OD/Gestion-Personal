import { describe, expect, it } from "vitest";
// Etapa 8R: bug real detectado en la auditoría de UI/UX — esta pantalla
// usaba <EmptyState text="Cargando..."> para los 4 estados de carga
// (jornadas abiertas/cerradas, problemas de fichada, evidencia fotográfica),
// así que un usuario podía ver "Sin resultados" mientras todavía cargaba.
// Sin jsdom/RTL, se lee el código fuente real (?raw) para confirmar que
// ningún <EmptyState> sigue usándose para un texto de carga.
// Desde el rediseño con pestañas las tablas viven en components/attendance/,
// así que se revisan también esas fuentes.
import source from "./AttendancePage.tsx?raw";
import shiftsTableSource from "../components/attendance/AttendanceShiftsTable.tsx?raw";
import problemsTableSource from "../components/attendance/AttendanceProblemsTable.tsx?raw";

const allSources = [source, shiftsTableSource, problemsTableSource];

describe("AttendancePage — loading real, no EmptyState como loading (Etapa 8R)", () => {
  it("ningún <EmptyState> tiene un texto de 'Cargando...' (ese es un estado de loading, no de vacío)", () => {
    for (const file of allSources) expect(file).not.toMatch(/<EmptyState[^>]*text="[^"]*[Cc]argando/);
  });

  it("los 4 estados de carga usan LoadingState", () => {
    expect(source).toContain('<LoadingState variant="table" columns={7} />');
    expect(source).toContain('<LoadingState variant="table" columns={8} />');
    expect(source).toContain('<LoadingState variant="table" columns={6} rows={4} />');
    expect(source).toContain('<LoadingState text="Cargando evidencia fotográfica..." />');
  });

  it("los EmptyState que quedan son de resultados reales, no de carga", () => {
    expect(shiftsTableSource).toContain("<EmptyState text={emptyText} icon={Clock3} />");
    expect(problemsTableSource).toContain("No hay problemas de fichada para los filtros seleccionados.");
  });

  it("un error de carga muestra ErrorState con reintento, no un vacío falso", () => {
    expect(source).toContain('<ErrorState message="No pudimos cargar las jornadas de esta fecha." onRetry={retrySummary} />');
    expect(source).toMatch(/<ErrorState message=\{observationsError\} onRetry=/);
  });

  it("no anida un segundo .page-wrap (AppShell ya lo provee y es el único dueño del scroll)", () => {
    expect(source).not.toMatch(/className="page-wrap/);
  });
});
