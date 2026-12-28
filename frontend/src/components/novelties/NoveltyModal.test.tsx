import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import type { HourConcept } from "../../types/hourConcept.types";
import userEvent from "@testing-library/user-event";
import { NoveltyModal } from "./NoveltyModal";
import { ApiError } from "../../services/api/apiClient";
import { noveltyApiService } from "../../services/api/noveltyApiService";
import { noveltyTypeApiService } from "../../services/api/noveltyTypeApiService";
import { hourConceptApiService } from "../../services/api/hourConceptApiService";
import type { NoveltyCorrectionSource, NoveltyCoveragePreview, NoveltyCoveragePreviewDay } from "../../services/api/noveltyApiService";
import type { Employee, Novelty } from "../../types";
import type { NoveltyType } from "../../types/noveltyType.types";
import { defaultNoveltyTypeCoverage } from "../../utils/noveltyTypeCoverage";

vi.mock("../../services/api/noveltyApiService", () => ({
  noveltyApiService: { create: vi.fn(), createWithDocument: vi.fn(), previewCoverage: vi.fn(), update: vi.fn() },
}));
vi.mock("../../services/api/noveltyTypeApiService", () => ({
  noveltyTypeApiService: { getAll: vi.fn() },
}));
vi.mock("../../services/api/hourConceptApiService", () => ({
  hourConceptApiService: { getAll: vi.fn() },
}));

// Etapa 15L.2B (docs/decisions/NOVELTY_TYPE_FRONTEND_REDESIGN_15L2B.md,
// punto 25): NoveltyModal ahora filtra el catálogo por allowedLoadRoles del
// usuario -- por defecto se mockea RRHH (autoridad global, ve todo) para no
// afectar los tests existentes; los tests de filtrado por rol sobreescriben esto.
const mockUseAuth = vi.fn();
vi.mock("../../context/AuthContext", () => ({
  useAuth: () => mockUseAuth(),
}));
function authAs(role: string) {
  mockUseAuth.mockReturnValue({ user: { id: "user-1", name: "Test", email: "", password: "", role, status: "Activo" }, login: vi.fn(), loginAs: vi.fn(), logout: vi.fn() });
}

function buildEmployee(overrides: Partial<Employee> = {}): Employee {
  return {
    id: "employee-1",
    legajo: "100",
    legajoInterno: "100",
    lastName: "Gomez",
    firstName: "Ana",
    dni: "12345678",
    cuil: "20-12345678-9",
    birthDate: "",
    gender: "",
    civilStatus: "",
    nationality: "Argentina",
    phone: "",
    mobile: "",
    email: "",
    address: "",
    addressStreet: "",
    addressNumber: "",
    city: "",
    department: "",
    province: "",
    zip: "",
    domicilio: {
      calle: "",
      numero: "",
      provinciaId: "",
      provinciaNombre: "",
      departamentoId: "",
      departamentoNombre: "",
      localidadId: "",
      localidadNombre: "",
      codigoPostal: "",
      ubicacionMapa: { lat: null, lng: null, source: "API", label: "" },
    },
    emergencyContact: "",
    emergencyRelation: "",
    emergencyPhone: "",
    company: "",
    businessUnit: "",
    establishment: "",
    costCenter: "",
    sector: "",
    position: "",
    receiptCategory: "",
    internalCategory: "",
    agreement: "",
    healthInsurance: "",
    directManager: "",
    timeResponsible: "",
    startDate: "",
    transport: false,
    transportRoute: "",
    transportNotes: "",
    enabledHours: [],
    status: "Activo",
    directManagerFrom: "",
    directManagerStatus: "",
    directManagerNotes: "",
    timeResponsibleRole: "",
    timeResponsibleFrom: "",
    timeResponsibleStatus: "",
    timeResponsibleNotes: "",
    mapLocation: "",
    locationMap: { lat: null, lng: null, source: "API", label: "" },
    novelties: [],
    documents: [],
    historyEvents: [],
    audit: [],
    routeHistory: [],
    ...overrides,
  };
}

function buildNoveltyType(overrides: Partial<NoveltyType> = {}): NoveltyType {
  return {
    id: "type-generic",
    code: "NOV-GENERICO",
    name: "Tipo genérico",
    uiColor: "blue",
    kind: "OTRO",
    description: "",
    status: "ACTIVO",
    rules: {
      exportsToFinnegans: false,
      requiresDocumentation: false,
      allowsHours: false,
      timeEntryBehavior: "NO_BLOQUEA",
      allowsDateRange: true,
      finnegansValueUnit: null,
      finnegansRequiresValidity: false, finnegansPeriodStrategy: null, finnegansIncludeDescription: false,
      requiresObservation: false,
    },
    coverage: defaultNoveltyTypeCoverage(),
    allowedLoadRoles: [],
    finnegansCode: null,
    finnegansName: null,
    createdAt: "",
    updatedAt: "",
    createdBy: "",
    updatedBy: "",
    ...overrides,
  };
}


// Etapa 8 (docs/decisions/NOVELTY_COVERAGE_ENGINE.md §15): los cinco tipos de
// validación son sólo configuraciones; el formulario nunca mira el nombre.
const baseRules = buildNoveltyType().rules;
const base = defaultNoveltyTypeCoverage();
const tramite = buildNoveltyType({
  id: "type-tramite", code: "TB", name: "Trámite bancario",
  rules: { ...baseRules, allowsDateRange: false },
  coverage: { ...base, mode: "FIXED_MINUTES", fixedMinutes: 240, onDayOff: "NO_COVERAGE", onHoliday: "NO_COVERAGE", countsTowardTotal: true, realWorkCompatibility: "INCOMPATIBLE" },
});
const vacaciones = buildNoveltyType({
  id: "type-vacaciones", code: "VAC", name: "Vacaciones",
  coverage: { ...base, mode: "EXPECTED_SCHEDULE", dayRule: "WORK_OBLIGATION", appliesSpecialHours: true, countsTowardTotal: true, realWorkCompatibility: "INCOMPATIBLE" },
});
const maternidad = buildNoveltyType({
  id: "type-maternidad", code: "MAT", name: "Maternidad",
  coverage: { ...base, mode: "FIXED_MINUTES", fixedMinutes: 480, dayRule: "SELECTED_WEEKDAYS", weekdays: [1, 2, 3, 4, 5], onDayOff: "COVER", onHoliday: "NO_COVERAGE", countsTowardTotal: true, realWorkCompatibility: "INCOMPATIBLE" },
});
const llegadaTarde = buildNoveltyType({
  id: "type-llegada", code: "LLT", name: "Llegada tarde",
  rules: { ...baseRules, allowsDateRange: false, allowsHours: true },
  coverage: { ...base, mode: "MANUAL_MINUTES" },
});
const faltaSinAviso = buildNoveltyType({
  id: "type-falta", code: "FSA", name: "Falta sin aviso",
  coverage: { ...base, realWorkCompatibility: "INCOMPATIBLE" },
});

function previewDay(date: string, overrides: Partial<NoveltyCoveragePreviewDay> = {}): NoveltyCoveragePreviewDay {
  return {
    date, outcome: "COVERED", scheduleReviewReason: null, reviewStatus: "NOT_REQUIRED", label: "Cubre", expectedMinutes: 480, baseMinutes: 480,
    resolution: null, resolvedBaseMinutes: null, effectiveBaseMinutes: 480, multiplier: 1, computedMinutes: 480, countsTowardTotal: true,
    workedMinutes: 0, stateWhenApproved: "COUNTED", reviewReasons: [], ...overrides,
  };
}

function previewOf(days: NoveltyCoveragePreviewDay[], initialStatus: NoveltyCoveragePreview["initialStatus"] = "APROBADO"): NoveltyCoveragePreview {
  return {
    noveltyType: { id: "type", code: "T", name: "Tipo" },
    initialStatus,
    employees: [{ employee: { id: "employee-1", legajo: "100", firstName: "Ana", lastName: "Gomez" }, days, totals: { days: days.length, coveredDays: 0, pendingReviewDays: 0, baseMinutes: 0, computedMinutes: 0 } }],
  };
}

function renderModal(types: NoveltyType[], props: Partial<Parameters<typeof NoveltyModal>[0]> = {}) {
  vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue(types);
  const saved = vi.fn();
  render(<NoveltyModal employees={[buildEmployee()]} close={vi.fn()} saved={saved} initialFromDate="2026-11-16" {...props} />);
  return { saved };
}

async function chooseType(name: string) {
  await userEvent.selectOptions(await screen.findByRole("combobox", { name: "Tipo de novedad" }), name);
}

const createdNovelties = [{ id: "nov-1", employeeId: "employee-1" }] as Novelty[];

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(hourConceptApiService.getAll).mockResolvedValue([]);
  authAs("Nivel 1 - RRHH");
  vi.mocked(noveltyApiService.previewCoverage).mockResolvedValue(previewOf([previewDay("2026-11-16")]));
  vi.mocked(noveltyApiService.create).mockResolvedValue(createdNovelties);
  vi.mocked(noveltyApiService.createWithDocument).mockResolvedValue(createdNovelties);
});

describe("NoveltyModal — Etapa 8: adaptación según el Tipo", () => {
  it("Trámite bancario: 4 h fijas, sin duración ni fecha hasta; preview 4 h y conflicto con trabajo real", async () => {
    vi.mocked(noveltyApiService.previewCoverage).mockResolvedValue(previewOf([
      previewDay("2026-11-16", { baseMinutes: 240, effectiveBaseMinutes: 240, computedMinutes: 240, workedMinutes: 300, stateWhenApproved: "REVIEW_REQUIRED", reviewReasons: ["REAL_WORK_ON_INCOMPATIBLE"] }),
    ]));
    renderModal([tramite]);

    expect(await screen.findByText("Este tipo cubre 4 h por día según su configuración.")).toBeInTheDocument();
    expect(screen.getByLabelText("Fecha *")).toHaveValue("2026-11-16");
    expect(screen.queryByLabelText(/Hasta/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Duración/)).not.toBeInTheDocument();
    expect(await screen.findByText(/Cubre: 4 h/)).toBeInTheDocument();
    expect(screen.getByText("Trabajo registrado: 5 h")).toBeInTheDocument();
    expect(screen.getByText(/Existe trabajo registrado en este día y este tipo de novedad no puede coexistir con horas trabajadas/)).toBeInTheDocument();
    expect(noveltyApiService.previewCoverage).toHaveBeenCalledWith({ employeeIds: ["employee-1"], noveltyTypeId: "type-tramite", fromDate: "2026-11-16", toDate: null, quantityHours: null }, expect.anything());

    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ toDate: null, quantityHours: null, quantityDays: null })));
  });

  it("Vacaciones: rango opcional y vista previa por día (domingo ×2, franco, feriado no convocado, sin jornada)", async () => {
    vi.mocked(noveltyApiService.previewCoverage).mockResolvedValue(previewOf([
      previewDay("2026-11-16"),
      previewDay("2026-11-17", { outcome: "DAY_OFF", label: "Franco", baseMinutes: 0, effectiveBaseMinutes: 0, computedMinutes: 0 }),
      previewDay("2026-11-20", { outcome: "HOLIDAY_NOT_CONVOKED", label: "Feriado sin convocatoria", baseMinutes: 0, effectiveBaseMinutes: 0, computedMinutes: 0 }),
      previewDay("2026-11-22", { multiplier: 2, computedMinutes: 960 }),
      previewDay("2026-11-23", { outcome: "SCHEDULE_UNRESOLVED", scheduleReviewReason: "EXPECTED_MINUTES_UNKNOWN", reviewStatus: "PENDING", baseMinutes: 0, effectiveBaseMinutes: 0, computedMinutes: 0, stateWhenApproved: "REVIEW_REQUIRED", reviewReasons: ["SCHEDULE_UNRESOLVED"] }),
    ], "PENDIENTE"));
    renderModal([vacaciones]);

    expect(await screen.findByText("Las horas se calcularán según la jornada que debía cumplir la persona.")).toBeInTheDocument();
    expect(screen.getByLabelText("Hasta (opcional)")).toHaveValue("");
    await userEvent.type(screen.getByLabelText("Hasta (opcional)"), "2026-11-23");

    const panel = screen.getByRole("region", { name: "Vista previa de cobertura" });
    await within(panel).findByText("Lunes 16/11");
    expect(within(panel).getByText("Franco")).toBeInTheDocument();
    expect(within(panel).getByText("Feriado · No convocado")).toBeInTheDocument();
    expect(within(panel).getByText("Cubre: 8 h · Multiplicador ×2 · Liquidación: 16 h")).toBeInTheDocument();
    expect(within(panel).getByText("Requiere revisión")).toBeInTheDocument();
    expect(within(panel).getByText("No se pudo determinar la jornada.")).toBeInTheDocument();
    expect(within(panel).getByText("Cobertura provisional: 0 h")).toBeInTheDocument();
    // Resumen agregado sólo con lo calculado por el backend.
    expect(within(panel).getByText("Computables").nextSibling).toHaveTextContent("16 h");
    expect(within(panel).getByText("Para liquidación").nextSibling).toHaveTextContent("24 h");
    expect(within(panel).getByText("Requieren revisión").nextSibling).toHaveTextContent("1 día");
    expect(panel.textContent).not.toMatch(/SCHEDULE_UNRESOLVED|EXPECTED_MINUTES_UNKNOWN|DAY_OFF|HOLIDAY_NOT_CONVOKED/);
    expect(noveltyApiService.previewCoverage).toHaveBeenLastCalledWith(expect.objectContaining({ toDate: "2026-11-23" }), expect.anything());
  });

  it("Maternidad: 8 h fijas, fin de semana fuera y política de feriado tal como la resolvió el backend", async () => {
    vi.mocked(noveltyApiService.previewCoverage).mockResolvedValue(previewOf([
      previewDay("2026-11-20", { outcome: "HOLIDAY_EXCLUDED", label: "Feriado: no cuenta", baseMinutes: 0, effectiveBaseMinutes: 0, computedMinutes: 0 }),
      previewDay("2026-11-21", { outcome: "WEEKDAY_NOT_INCLUDED", label: "Día no incluido", baseMinutes: 0, effectiveBaseMinutes: 0, computedMinutes: 0 }),
    ]));
    renderModal([maternidad]);

    expect(await screen.findByText("Este tipo cubre 8 h por día según su configuración.")).toBeInTheDocument();
    expect(await screen.findByText("Feriado · No cuenta")).toBeInTheDocument();
    expect(screen.getByText("Día no incluido")).toBeInTheDocument();
  });

  it("Llegada tarde: pide duración HH:mm, es informativa y envía la cantidad una sola vez", async () => {
    vi.mocked(noveltyApiService.previewCoverage).mockResolvedValue(previewOf([
      previewDay("2026-11-16", { baseMinutes: 90, effectiveBaseMinutes: 90, computedMinutes: 90, countsTowardTotal: false, stateWhenApproved: "INFORMATIVE" }),
    ]));
    renderModal([llegadaTarde]);

    const duration = await screen.findByLabelText("Duración *");
    expect(screen.queryByLabelText(/Cantidad de horas informativa/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Hasta/)).not.toBeInTheDocument();
    expect(screen.getByText("Completá la fecha y la duración para ver cómo quedará la novedad.")).toBeInTheDocument();
    await userEvent.type(duration, "01:30");

    expect(await screen.findByText("Duración: 1 h 30 min · No suma al total")).toBeInTheDocument();
    expect(screen.getByText("Informativa", { selector: ".novelty-preview-day-title" })).toBeInTheDocument();
    expect(noveltyApiService.previewCoverage).toHaveBeenCalledWith(expect.objectContaining({ quantityHours: 1.5 }), expect.anything());
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ quantityHours: 1.5, quantityDays: null, toDate: null })));
  });

  it("Falta sin aviso: sin horas; con trabajo registrado avisa que deberá revisarse", async () => {
    vi.mocked(noveltyApiService.previewCoverage).mockResolvedValue(previewOf([
      previewDay("2026-11-16", { outcome: "NO_COVERAGE", label: "No registra tiempo", baseMinutes: 0, effectiveBaseMinutes: 0, computedMinutes: 0, countsTowardTotal: false, expectedMinutes: null, workedMinutes: 480, stateWhenApproved: "REVIEW_REQUIRED", reviewReasons: ["REAL_WORK_ON_INCOMPATIBLE"] }),
    ]));
    renderModal([faltaSinAviso]);

    await screen.findByLabelText("Observación");
    expect(screen.queryByLabelText(/Duración|Cantidad de horas/)).not.toBeInTheDocument();
    expect(await screen.findByText("Sin horas de cobertura")).toBeInTheDocument();
    expect(screen.getByText("Existe trabajo registrado en la fecha. La novedad deberá revisarse.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ quantityHours: null })));
  });

  it("registro heredado: con allowsHours fuera de la cantidad manual, la cantidad es sólo informativa", async () => {
    const legacy = buildNoveltyType({ id: "type-legacy", name: "Licencia con horas", rules: { ...baseRules, allowsHours: true } });
    renderModal([legacy]);

    const hours = await screen.findByLabelText("Cantidad de horas informativa");
    expect(screen.getByText("Horas y minutos (HH:MM). Este valor es sólo un dato adicional: no cubre horas ni suma al total.")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Duración/)).not.toBeInTheDocument();
    await userEvent.type(hours, "2");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ quantityHours: 2 })));
    expect(noveltyApiService.previewCoverage).not.toHaveBeenCalledWith(expect.objectContaining({ quantityHours: 2 }), expect.anything());
  });

  it("cambiar de tipo adapta el formulario, limpia lo que no aplica y recalcula la vista previa", async () => {
    renderModal([llegadaTarde, vacaciones]);
    await userEvent.type(await screen.findByLabelText("Duración *"), "01:00");
    await waitFor(() => expect(noveltyApiService.previewCoverage).toHaveBeenCalledWith(expect.objectContaining({ noveltyTypeId: "type-llegada" }), expect.anything()));

    await chooseType("Vacaciones");

    expect(screen.queryByLabelText(/Duración/)).not.toBeInTheDocument();
    expect(screen.getByLabelText("Hasta (opcional)")).toBeInTheDocument();
    await waitFor(() => expect(noveltyApiService.previewCoverage).toHaveBeenLastCalledWith(expect.objectContaining({ noveltyTypeId: "type-vacaciones", quantityHours: null }), expect.anything()));
    expect(screen.queryByText("TB")).not.toBeInTheDocument();
  });
});

describe("NoveltyModal — Etapa 8: fechas", () => {
  it("Hasta vacío es un solo día (toDate null), nunca un rango abierto", async () => {
    renderModal([vacaciones]);
    await screen.findByLabelText("Hasta (opcional)");
    expect(screen.getByText("Si la dejás vacía, la novedad vale sólo para la fecha desde.")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ fromDate: "2026-11-16", toDate: null })));
  });

  it("Hasta anterior a Desde se marca y no se envía ni se pide vista previa", async () => {
    renderModal([vacaciones]);
    await userEvent.type(await screen.findByLabelText("Hasta (opcional)"), "2026-11-10");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));

    const to = screen.getByLabelText("Hasta (opcional)");
    expect(to).toHaveAttribute("aria-invalid", "true");
    expect(to).toHaveAccessibleDescription(/La fecha hasta no puede ser anterior a la fecha desde./);
    expect(noveltyApiService.create).not.toHaveBeenCalled();
    expect(noveltyApiService.previewCoverage).not.toHaveBeenCalledWith(expect.objectContaining({ toDate: "2026-11-10" }), expect.anything());
  });

  it("si el tipo exige vigencia, Hasta es obligatoria", async () => {
    renderModal([buildNoveltyType({ id: "type-vig", name: "Con vigencia", rules: { ...baseRules, finnegansRequiresValidity: true } })]);
    await screen.findByLabelText("Hasta *");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    expect(screen.getByText("Este tipo de novedad exige indicar la fecha hasta.")).toBeInTheDocument();
    expect(noveltyApiService.create).not.toHaveBeenCalled();
  });
});

describe("NoveltyModal — Etapa 8: observación, documentación y aprobación", () => {
  it("observación obligatoria: marca el campo, asocia el error y lleva el foco", async () => {
    renderModal([buildNoveltyType({ id: "type-obs", name: "Con observación", rules: { ...baseRules, requiresObservation: true } })], { initialObservation: undefined });
    const observation = await screen.findByLabelText("Observación *");

    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));

    expect(observation).toHaveFocus();
    expect(observation).toHaveAttribute("aria-invalid", "true");
    expect(observation).toHaveAccessibleDescription("Escribí la observación: este tipo de novedad la exige.");
    expect(noveltyApiService.create).not.toHaveBeenCalled();
    await userEvent.type(observation, "Detalle");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ observation: "Detalle" })));
  });

  it("observación opcional: se puede escribir y no es obligatoria", async () => {
    renderModal([vacaciones]);
    expect(await screen.findByLabelText("Observación")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ observation: null })));
  });

  // Etapa 8 (§15.1): novedad y documento viajan en un único pedido; el backend garantiza la regla.
  const conCertificado = buildNoveltyType({ id: "type-doc", name: "Con certificado", rules: { ...baseRules, requiresDocumentation: true } });

  it("documentación obligatoria sin archivo: no envía nada", async () => {
    renderModal([conCertificado]);
    await screen.findByLabelText("Documentación *");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));

    expect(screen.getByText("Adjuntá la documentación: este tipo de novedad la exige.")).toBeInTheDocument();
    expect(noveltyApiService.create).not.toHaveBeenCalled();
    expect(noveltyApiService.createWithDocument).not.toHaveBeenCalled();
  });

  it("documentación obligatoria con archivo: un solo pedido con la novedad y su documento", async () => {
    const { saved } = renderModal([conCertificado]);
    const file = new File(["%PDF"], "certificado.pdf", { type: "application/pdf" });
    await userEvent.upload(await screen.findByLabelText("Documentación *"), file);
    await userEvent.type(screen.getByLabelText("Observación"), "Certificado médico");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));

    await waitFor(() => expect(noveltyApiService.createWithDocument).toHaveBeenCalledWith(
      expect.objectContaining({ employeeIds: ["employee-1"], noveltyTypeId: "type-doc", observation: "Certificado médico" }), file, "Certificado médico",
    ));
    expect(noveltyApiService.create).not.toHaveBeenCalled();
    expect(saved).toHaveBeenCalledWith(createdNovelties);
  });

  it("si el documento no se guarda, se informa que la novedad no se creó; reintentar no duplica", async () => {
    vi.mocked(noveltyApiService.createWithDocument).mockRejectedValueOnce(
      new ApiError("No pudimos guardar la documentación, así que la novedad no se creó. Intentá nuevamente.", "NOVELTY_DOCUMENT_UPLOAD_FAILED", 502),
    );
    const { saved } = renderModal([conCertificado]);
    await userEvent.upload(await screen.findByLabelText("Documentación *"), new File(["x"], "c.pdf", { type: "application/pdf" }));
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));

    expect(await screen.findByText("No pudimos guardar la documentación, así que la novedad no se creó. Intentá nuevamente.")).toBeInTheDocument();
    expect(saved).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Guardar novedad" })).toBeEnabled();

    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    // El primer intento no creó nada (el backend compensa): sólo el segundo crea.
    expect(noveltyApiService.createWithDocument).toHaveBeenCalledTimes(2);
    expect(noveltyApiService.create).not.toHaveBeenCalled();
  });

  it("documentación opcional: no se pide archivo y el alta es la de siempre", async () => {
    renderModal([vacaciones]);
    await screen.findByLabelText("Observación");
    expect(screen.queryByLabelText(/Documentación/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalled());
    expect(noveltyApiService.createWithDocument).not.toHaveBeenCalled();
  });

  it("sin aprobación administrativa: ningún rol ve avisos de aprobación pendiente", async () => {
    authAs("Nivel 2 - Supervisión / Gestión");
    renderModal([buildNoveltyType({ ...vacaciones, allowedLoadRoles: ["Nivel 2 - Supervisión / Gestión"] })]);
    await screen.findByLabelText("Observación");
    expect(screen.queryByText(/quedará pendiente hasta ser aprobada/)).not.toBeInTheDocument();
    expect(screen.queryByText(/requiere aprobación/i)).not.toBeInTheDocument();
  });
});

describe("NoveltyModal — Etapa 8: vista previa", () => {
  it("muestra 'calculando' y luego el resultado", async () => {
    let resolve!: (value: NoveltyCoveragePreview) => void;
    vi.mocked(noveltyApiService.previewCoverage).mockReturnValue(new Promise((done) => { resolve = done; }));
    renderModal([tramite]);

    expect(await screen.findByText("Calculando vista previa…")).toBeInTheDocument();
    resolve(previewOf([previewDay("2026-11-16", { baseMinutes: 240, effectiveBaseMinutes: 240, computedMinutes: 240 })]));
    expect(await screen.findByText("Cubre: 4 h · Liquidación: 4 h")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Vista previa actualizada: 1 día.");
  });

  it("si falla, informa sin bloquear el guardado y permite reintentar", async () => {
    vi.mocked(noveltyApiService.previewCoverage).mockRejectedValueOnce(new Error("network"));
    renderModal([tramite]);

    expect(await screen.findByText("No pudimos calcular la vista previa. Intentá nuevamente.", { selector: ".novelty-preview-error p" })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("No pudimos calcular la vista previa.");
    await userEvent.click(screen.getByRole("button", { name: "Reintentar" }));
    expect(await screen.findByText(/Cubre: 8 h/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalled());
  });
});

describe("NoveltyModal — Etapa 8: errores del backend en lenguaje de negocio", () => {
  it("período cerrado", async () => {
    vi.mocked(noveltyApiService.create).mockRejectedValue(new ApiError("El período ya fue enviado a cierre.", "PERIOD_CLOSED", 409));
    renderModal([tramite]);
    await screen.findByText("Este tipo cubre 4 h por día según su configuración.");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    expect(await screen.findByText("No se puede cargar esta novedad porque el período está cerrado. Reabrilo desde Cierres mensuales para modificarlo.")).toBeInTheDocument();
  });

  it("período cerrado: no ofrece una corrección con motivo (hay que reabrir el mes)", async () => {
    vi.mocked(noveltyApiService.create).mockRejectedValue(new ApiError("El período está cerrado.", "PERIOD_CLOSED", 409));
    renderModal([tramite]);
    await screen.findByText("Este tipo cubre 4 h por día según su configuración.");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await screen.findByText(/Reabrilo desde Cierres mensuales/);
    expect(screen.queryByLabelText(/Motivo de la corrección/)).not.toBeInTheDocument();
    expect(noveltyApiService.create).toHaveBeenCalledWith(expect.not.objectContaining({ correctionReason: expect.anything() }));
  });

  it("duplicado y solapamiento: se muestra el mensaje específico del backend", async () => {
    vi.mocked(noveltyApiService.create).mockRejectedValue(new ApiError('Ya existe una novedad "Trámite bancario" para el legajo 100 en la fecha seleccionada.', "NOVELTY_DUPLICATE", 409));
    renderModal([tramite]);
    await screen.findByText("Este tipo cubre 4 h por día según su configuración.");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    expect(await screen.findByText('Ya existe una novedad "Trámite bancario" para el legajo 100 en la fecha seleccionada.')).toBeInTheDocument();
  });

  it("un error sin mensaje apto muestra el genérico", async () => {
    vi.mocked(noveltyApiService.create).mockRejectedValue(new Error("TypeError: failed"));
    renderModal([tramite]);
    await screen.findByText("Este tipo cubre 4 h por día según su configuración.");
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    expect(await screen.findByText("No pudimos guardar la novedad. Revisá los datos e intentá nuevamente.")).toBeInTheDocument();
  });
});

describe("NoveltyModal — Etapa 15G.2 (precarga desde alerta)", () => {
  it("una cantidad sugerida va a la duración del tipo manual y la observación queda editable", async () => {
    renderModal([llegadaTarde], { initialFromDate: "2026-08-20", initialQuantityHours: 2, initialObservation: "Ingreso 10:00", suggestedNoveltyTypeCode: "LLT", contextNote: "Precargado desde una alerta." });

    expect(await screen.findByLabelText("Duración *")).toHaveValue("02:00");
    expect(screen.getByLabelText("Fecha *")).toHaveValue("2026-08-20");
    expect(screen.getByLabelText("Observación")).toHaveValue("Ingreso 10:00");
    expect(screen.getByText("Precargado desde una alerta.")).toBeInTheDocument();
  });

  it("funciona con un empleado mínimo (id/legajo/nombre/apellido)", async () => {
    const minimal = { id: "employee-9", legajo: "900", firstName: "Min", lastName: "Imo" } as Employee;
    vi.mocked(noveltyTypeApiService.getAll).mockResolvedValue([tramite]);
    render(<NoveltyModal employees={[minimal]} close={vi.fn()} saved={vi.fn()} initialFromDate="2026-11-16" />);

    expect(await screen.findByText(/900 · /)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ employeeIds: ["employee-9"] })));
  });
});

describe("NoveltyModal — Etapa 15L.2B (filtro por allowedLoadRoles)", () => {
  it("un rol no-RRHH sólo ve los tipos que puede cargar", async () => {
    authAs("Nivel 2 - Supervisión / Gestión");
    renderModal([
      buildNoveltyType({ id: "type-loadable", name: "Cargable", allowedLoadRoles: ["Nivel 2 - Supervisión / Gestión"] }),
      buildNoveltyType({ id: "type-not-loadable", name: "Solo RRHH", allowedLoadRoles: ["Nivel 1 - RRHH"] }),
    ]);
    await screen.findAllByText("Cargable");
    expect(screen.queryByText("Solo RRHH")).not.toBeInTheDocument();
  });

  it("RRHH ve todos los tipos activos sin importar allowedLoadRoles", async () => {
    renderModal([buildNoveltyType({ id: "type-rrhh-only", name: "Solo RRHH", allowedLoadRoles: [] })]);
    expect((await screen.findAllByText("Solo RRHH")).length).toBeGreaterThan(0);
  });

  it("si ningún tipo cargable, muestra un mensaje distinto al de catálogo vacío", async () => {
    authAs("Nivel 3 - Administrativo de Carga Horaria");
    renderModal([buildNoveltyType({ id: "type-rrhh-only", name: "Solo RRHH", allowedLoadRoles: ["Nivel 1 - RRHH"] })]);
    expect(await screen.findByText("Tu rol no tiene tipos de novedad habilitados para cargar.")).toBeInTheDocument();
  });
});

describe("NoveltyModal — límite de personas con documentación (ADR §15.1)", () => {
  const people = (count: number) => Array.from({ length: count }, (_, index) => buildEmployee({ id: `employee-${index + 1}`, legajo: String(100 + index) }));
  const conCertificado = buildNoveltyType({ id: "type-doc", name: "Con certificado", rules: { ...baseRules, requiresDocumentation: true } });

  it("26 personas con documentación: lo avisa enseguida, explica el motivo y no envía nada", async () => {
    renderModal([conCertificado], { employees: people(26) });
    await userEvent.upload(await screen.findByLabelText("Documentación *"), new File(["x"], "c.pdf", { type: "application/pdf" }));

    expect(screen.getByText("Con documentación podés cargar la novedad para hasta 25 personas por vez. Dividí la carga en grupos más pequeños.")).toBeInTheDocument();
    expect(screen.getByText(/se guarda una copia del archivo en el legajo de cada persona/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    expect(noveltyApiService.createWithDocument).not.toHaveBeenCalled();
  });

  it("25 personas con documentación: se envía", async () => {
    renderModal([conCertificado], { employees: people(25) });
    await userEvent.upload(await screen.findByLabelText("Documentación *"), new File(["x"], "c.pdf", { type: "application/pdf" }));
    expect(screen.queryByText(/Dividí la carga en grupos más pequeños/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.createWithDocument).toHaveBeenCalledWith(expect.objectContaining({ employeeIds: people(25).map((item) => item.id) }), expect.any(File), null));
  });

  it("sin documentación, 26 personas siguen permitidas (máximo 250)", async () => {
    renderModal([vacaciones], { employees: people(26) });
    await screen.findByLabelText("Observación");
    expect(screen.queryByText(/personas por vez/)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar novedad" }));
    await waitFor(() => expect(noveltyApiService.create).toHaveBeenCalledWith(expect.objectContaining({ employeeIds: people(26).map((item) => item.id) })));
  });
});

// FN6-5 (FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §24.10): el mismo formulario
// corrige una novedad guardada (PATCH, mismas validaciones), sin crear otra.
describe("NoveltyModal — FN6-5: corregir una novedad", () => {
  const conVigencia = buildNoveltyType({ id: "type-vig", name: "Con vigencia", rules: { ...baseRules, finnegansRequiresValidity: true } });
  const source = (overrides: Partial<NoveltyCorrectionSource> = {}): NoveltyCorrectionSource => ({
    id: "nov-9", employeeId: "employee-1", noveltyTypeId: "type-vig", fromDate: "2026-11-16", toDate: null, quantityHours: null, observation: "Certificado", targetHourConceptId: null, ...overrides,
  });
  const updated = { id: "nov-9", employeeId: "employee-1" } as Novelty;

  beforeEach(() => {
    vi.mocked(noveltyApiService.update).mockResolvedValue(updated);
  });

  it("precarga lo guardado, deja fijos persona y tipo, valida igual que el alta y guarda con PATCH sin crear", async () => {
    const { saved } = renderModal([tramite, conVigencia], { correction: source() });
    expect(await screen.findByRole("dialog", { name: "Corregir novedad" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Tipo de novedad" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Tipo de novedad" })).toHaveValue("type-vig");
    expect(screen.getByLabelText("Desde *")).toHaveValue("2026-11-16");
    expect(screen.getByLabelText("Hasta *")).toHaveValue("");
    expect(screen.getByLabelText("Observación")).toHaveValue("Certificado");

    await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
    expect(screen.getByText("Este tipo de novedad exige indicar la fecha hasta.")).toBeInTheDocument();
    expect(noveltyApiService.update).not.toHaveBeenCalled();

    await userEvent.type(screen.getByLabelText("Hasta *"), "2026-11-16");
    await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
    await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledWith("nov-9", expect.objectContaining({ noveltyTypeId: "type-vig", fromDate: "2026-11-16", toDate: "2026-11-16", observation: "Certificado" })));
    expect(noveltyApiService.create).not.toHaveBeenCalled();
    expect(saved).toHaveBeenCalledWith([updated]);
  });

  it("la documentación ya guardada no se vuelve a pedir", async () => {
    const conCertificado = buildNoveltyType({ id: "type-doc", name: "Con certificado", rules: { ...baseRules, requiresDocumentation: true } });
    renderModal([conCertificado], { correction: source({ noveltyTypeId: "type-doc" }) });
    await screen.findByRole("dialog", { name: "Corregir novedad" });
    expect(screen.queryByLabelText("Documentación *")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
    await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledTimes(1));
    expect(noveltyApiService.createWithDocument).not.toHaveBeenCalled();
  });

  it("precarga la duración guardada de un tipo con cantidad manual", async () => {
    renderModal([llegadaTarde], { correction: source({ noveltyTypeId: "type-llegada", quantityHours: 1.5 }) });
    expect(await screen.findByLabelText(/Duración/)).toHaveValue("01:30");
  });

  it("período cerrado: lo informa como corrección y no cierra el formulario", async () => {
    vi.mocked(noveltyApiService.update).mockRejectedValue(new ApiError("closed", "PERIOD_CLOSED", 409));
    const { saved } = renderModal([conVigencia], { correction: source({ toDate: "2026-11-17" }) });
    await userEvent.click(await screen.findByRole("button", { name: "Guardar corrección" }));
    expect(await screen.findByText(/No se puede corregir esta novedad porque el período está cerrado/)).toBeInTheDocument();
    expect(saved).not.toHaveBeenCalled();
  });

  it("tipo que el rol no puede cargar: avisa y no ofrece guardar", async () => {
    authAs("Nivel 3 - Administrativo de Carga Horaria");
    renderModal([conVigencia], { correction: source() });
    expect(await screen.findByText(/no se puede corregir desde acá/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Guardar corrección" })).not.toBeInTheDocument();
  });
  // §24.12 (revisión final): la hora sobre la que aplica nunca cambia sola.
  describe("la hora sobre la que aplica se conserva por id", () => {
    const conHoras = buildNoveltyType({ id: "type-horas", name: "Licencia con horas", rules: { ...baseRules, allowsHours: true } });
    const concept = (id: string, name: string, code: string, status: "ACTIVO" | "INACTIVO" = "ACTIVO", systemRole: "NORMAL_BASE" | null = null) =>
      ({ id, code, name, kind: "OTRO", status, systemRole, createdAt: "", updatedAt: "" }) as HourConcept;
    const normal = concept("hc-normal", "Hora normal", "HN", "ACTIVO", "NORMAL_BASE");
    const extraOld = concept("hc-extra-old", "Hora extra", "HE-OLD", "INACTIVO");
    const extraNew = concept("hc-extra-new", "Hora extra", "HE-NEW");
    const withExtra = [buildEmployee({ enabledHours: ["Hora extra"], enabledHourConcepts: [{ ...extraNew, enabled: true }] })];
    const lastPatch = () => vi.mocked(noveltyApiService.update).mock.lastCall![1];
    const targetSelect = () => screen.findByRole("combobox", { name: "Aplica sobre hora" });

    beforeEach(() => {
      vi.mocked(hourConceptApiService.getAll).mockResolvedValue([normal, extraOld, extraNew]);
    });

    it("guardada inactiva con el nombre repetido: se muestra tal cual y corregir otros datos no la manda (el backend la conserva)", async () => {
      renderModal([conHoras], { employees: withExtra, correction: source({ noveltyTypeId: "type-horas", targetHourConceptId: "hc-extra-old", quantityHours: 2 }) });
      const select = await targetSelect();
      await waitFor(() => expect(select).toHaveValue("hc-extra-old"));
      expect(within(select).getAllByRole("option").map((option) => option.textContent)).toEqual(["Hora extra · HE-OLD (inactivo)", "Hora normal", "Hora extra · HE-NEW"]);
      await userEvent.clear(screen.getByLabelText("Observación"));
      await userEvent.type(screen.getByLabelText("Observación"), "Aclarada");
      await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledTimes(1));
      expect(lastPatch()).toMatchObject({ observation: "Aclarada" });
      expect(lastPatch()).not.toHaveProperty("targetHourConceptId");
      expect(lastPatch()).not.toHaveProperty("quantityHours");
    });

    it("sin hora guardada: queda «Sin hora asignada» y no se asigna la hora normal", async () => {
      renderModal([conHoras], { correction: source({ noveltyTypeId: "type-horas", targetHourConceptId: null }) });
      const select = await targetSelect();
      await waitFor(() => expect(select).toHaveValue(""));
      expect(within(select).getAllByRole("option")[0]).toHaveTextContent("Sin hora asignada");
      await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledTimes(1));
      expect(lastPatch()).not.toHaveProperty("targetHourConceptId");
    });

    it("elegir otra en el selector manda exactamente ese id, aunque el nombre se repita", async () => {
      renderModal([conHoras], { employees: withExtra, correction: source({ noveltyTypeId: "type-horas", targetHourConceptId: "hc-extra-old" }) });
      await userEvent.selectOptions(await targetSelect(), "hc-extra-new");
      await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledTimes(1));
      expect(lastPatch()).toMatchObject({ targetHourConceptId: "hc-extra-new" });
    });
  });

  // §24.12 (revisión final): una corrección por falta de horas tiene que resolverla.
  describe("bloqueada por falta de horas", () => {
    const conHoras = buildNoveltyType({ id: "type-horas", name: "Licencia con horas", rules: { ...baseRules, allowsHours: true } });

    it("la cantidad es obligatoria: sin ella no guarda; con una válida, sí", async () => {
      renderModal([conHoras], { correction: source({ noveltyTypeId: "type-horas" }), correctionReasons: ["MISSING_HOURS_QUANTITY"] });
      await userEvent.click(await screen.findByRole("button", { name: "Guardar corrección" }));
      expect(screen.getByText("Indicá la cantidad en formato HH:MM, entre 00:01 y 744:00.")).toBeInTheDocument();
      expect(noveltyApiService.update).not.toHaveBeenCalled();

      expect(screen.getByText(/la exportación a Finnegans la necesita/)).toBeInTheDocument();
      await userEvent.type(screen.getByLabelText("Cantidad de horas informativa *"), "02:30");
      await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledWith("nov-9", expect.objectContaining({ quantityHours: 2.5 })));
    });

    it("sin ese motivo sigue siendo opcional, como en el alta", async () => {
      renderModal([conHoras], { correction: source({ noveltyTypeId: "type-horas" }), correctionReasons: ["MISSING_VALIDITY_TO_DATE"] });
      expect(await screen.findByLabelText("Cantidad de horas informativa")).toBeInTheDocument();
      await userEvent.click(await screen.findByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledTimes(1));
      // Sin cantidad guardada y sin tocar el campo: no se manda y el backend conserva el null (§24.13).
      expect(vi.mocked(noveltyApiService.update).mock.lastCall![1]).not.toHaveProperty("quantityHours");
    });

    it("si el tipo ya no carga horas, lo explica y no guarda", async () => {
      renderModal([conVigencia], { correction: source({ toDate: "2026-11-17" }), correctionReasons: ["MISSING_HOURS_QUANTITY"] });
      await userEvent.click(await screen.findByRole("button", { name: "Guardar corrección" }));
      expect(screen.getByText(/Este tipo ya no permite cargar horas/)).toBeInTheDocument();
      expect(noveltyApiService.update).not.toHaveBeenCalled();
    });
  });

  describe("la cantidad guardada se conserva si no se toca (§24.13)", () => {
    const conHoras = buildNoveltyType({ id: "type-horas", name: "Licencia con horas", rules: { ...baseRules, allowsHours: true } });
    const lastPatch = () => vi.mocked(noveltyApiService.update).mock.lastCall![1];

    it.each([
      ["informativa", conHoras, "Cantidad de horas informativa", "01:20"],
      ["manual", llegadaTarde, /Duración/, "01:20"],
    ] as const)("cantidad %s que no es de minutos enteros: corregir la observación no la redondea", async (_kind, type, label, shown) => {
      renderModal([type], { correction: source({ noveltyTypeId: type.id, quantityHours: 1.3333 }) });
      expect(await screen.findByLabelText(label)).toHaveValue(shown);
      await userEvent.clear(screen.getByLabelText("Observación"));
      await userEvent.type(screen.getByLabelText("Observación"), "Certificado corregido");
      await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledTimes(1));
      expect(lastPatch()).toMatchObject({ observation: "Certificado corregido" });
      expect(lastPatch()).not.toHaveProperty("quantityHours");
    });

    it("si el usuario cambia la cantidad, se manda la nueva", async () => {
      renderModal([conHoras], { correction: source({ noveltyTypeId: "type-horas", quantityHours: 1.3333 }) });
      const field = await screen.findByLabelText("Cantidad de horas informativa");
      await userEvent.clear(field);
      await userEvent.type(field, "01:30");
      await userEvent.click(screen.getByRole("button", { name: "Guardar corrección" }));
      await waitFor(() => expect(noveltyApiService.update).toHaveBeenCalledWith("nov-9", expect.objectContaining({ quantityHours: 1.5 })));
    });
  });
});
