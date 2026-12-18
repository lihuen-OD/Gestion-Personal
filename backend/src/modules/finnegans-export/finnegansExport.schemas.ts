import { z } from "zod";

// FN3 §17 (Codex Review 3/3): mes 01–12. Antes `2026-00`/`2026-13` pasaban y el
// repositorio los corría de mes con Date.UTC; ahora son 400 antes de consultar
// datos o calcular fechas (preview, exportación e historial).
const periodSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "period must use YYYY-MM format with a month between 01 and 12");
// FN3 (docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md §13): fecha de
// aplicación "YYYY-MM-DD"; el rango (período o mes siguiente, D3) lo valida el servicio.
const applicationDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "applicationDate must use YYYY-MM-DD format");
// FN3, D7 (§15): huella (SHA-256 hex) de lo que RRHH vio y confirmó en la preview
// (`import.confirmationFingerprint`), distinta del hash del contenido exportable.
const confirmationFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/, "confirmationFingerprint must be a SHA-256 hex digest");

// Etapa 15L.3A (docs/decisions/FINNEGANS_EXPORT_NORMALIZED_15L3A.md): `period`
// pasa a ser obligatorio y `from`/`to` se retiran — el gate de cierre mensual
// es intrínsecamente mensual y ningún caller real (sólo
// FinnegansExportPage.tsx) usaba el rango libre. `includePending` también se
// retira: dejaba entrar novedades PENDIENTE/EN_REVISION, lo que contradecía
// la regla de selección de esta etapa (sólo APROBADO exporta, sin
// excepciones).
//
// Etapa 15L.4: este GET queda exclusivamente para preview — la exportación
// definitiva se movió a `POST /novelties/export` (ver
// finnegansExportRequestSchema, más abajo), porque ahora crea un registro
// persistente (batch) y necesita `format`/`reexportReason`/`idempotencyKey`,
// que no tienen sentido como query params de un GET. `preview` se mantiene
// en el contrato por compatibilidad textual con lo ya documentado — el
// controller siempre trata este GET como preview, sin importar su valor.
export const finnegansExportFormatSchema = z.enum(["XLSX", "CSV", "XLS"]);

// FN3: `format=XLS` pide además las filas del formato de importación (nueve
// columnas), sus advertencias (D11) y su hash; sin `format` la preview es la de
// siempre. `applicationDate` sólo aplica al formato de importación.
export const finnegansExportQuerySchema = z
  .object({
    period: periodSchema,
    employeeId: z.string().uuid().optional(),
    preview: z.coerce.boolean().default(true),
    format: finnegansExportFormatSchema.optional(),
    applicationDate: applicationDateSchema.optional(),
  })
  .refine((query) => !query.applicationDate || query.format === "XLS", { message: "applicationDate only applies to format XLS", path: ["applicationDate"] });

export type FinnegansExportQuery = z.infer<typeof finnegansExportQuerySchema>;


// Etapa 15L.4 §10/§22/§23: cuerpo de la exportación definitiva.
// `reexportReason` es opcional acá a nivel de esquema (zod no sabe todavía
// si el período ya tiene un batch anterior) — la obligatoriedad real para
// una reexportación la exige el backend en
// finnegansExport.service.ts::exportDefinitive, no este schema.
// `idempotencyKey` es obligatoria: la genera el frontend una vez por click
// de exportación (crypto.randomUUID()) y protege contra un batch duplicado
// por doble click/retry de red.
//
// FN3: `format: "XLS"` genera el layout FINNEGANS_IMPORT_V1 (nueve columnas,
// D8); `XLSX`/`CSV` conservan el layout histórico sin cambios. Sólo con XLS:
// `applicationDate` (default: último día del período, D3) y `confirmationFingerprint`
// (obligatoria si hay advertencias D11; si viene, el contenido debe seguir siendo
// exactamente el confirmado).
export const finnegansExportRequestSchema = z
  .object({
    period: periodSchema,
    employeeId: z.string().uuid().optional(),
    format: finnegansExportFormatSchema,
    reexportReason: z.string().trim().min(5, "reexportReason must be at least 5 characters").max(500).optional(),
    idempotencyKey: z.string().uuid(),
    applicationDate: applicationDateSchema.optional(),
    confirmationFingerprint: confirmationFingerprintSchema.optional(),
  })
  .refine((body) => body.format === "XLS" || (!body.applicationDate && !body.confirmationFingerprint), {
    message: "applicationDate and confirmationFingerprint only apply to format XLS",
    path: ["format"],
  });

export type FinnegansExportRequest = z.infer<typeof finnegansExportRequestSchema>;

export const finnegansExportHistoryQuerySchema = z.object({
  period: periodSchema,
});

export type FinnegansExportHistoryQuery = z.infer<typeof finnegansExportHistoryQuerySchema>;
