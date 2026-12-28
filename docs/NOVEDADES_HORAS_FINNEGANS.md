# Novedades, Horas Especiales y Exportación Finnegans

## Decisión funcional

La aplicación no liquida sueldos. Registra información operativa de legajos, horas y novedades, y prepara datos exportables para Finnegans.

La separación queda definida así:

- **Horas base** (Hora normal, `NORMAL_BASE`): jornada real registrada por fichada o carga manual; grilla base obligatoria.
- **Conceptos horarios adicionales**: cada uno declara su tratamiento (`docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md`). **Dentro de la jornada** (ej. sereno, guardia): clasifica horas ya incluidas en la base, no suma al total y reduce las Horas normales residuales. **Horas adicionales** (ej. manejo de colectivo, camioneta): tiempo trabajado fuera de la fichada, suma al total trabajado.
- **Total trabajado** = Horas base + horas adicionales. La equivalencia para liquidación multiplica cada componente (Horas normales residuales, conceptos dentro de la jornada, horas adicionales) por su multiplicador de Hora Especial.
- **Novedades**: eventos del legajo o del día, como vacaciones, enfermedad, llegada tarde, suspensión o accidente.
- **Exportación Finnegans**: vista mensual de novedades exportables con códigos Finnegans.

## Novedades

Una novedad se asocia a una o varias personas. Puede ser interna, Finnegans o interna vinculada a Finnegans.

Ejemplos de novedades:

- Vacaciones.
- Enfermedad.
- Llegada tarde.
- Ausente sin aviso.
- Suspensión.
- Accidente laboral.
- Licencia por maternidad.
- Permiso gremial.

No son novedades:

- Sereno.
- Manejo de colectivo.
- Hora extra.
- Nocturna.
- Feriado trabajado.

Esos conceptos pertenecen al catálogo de horas especiales.

## Horas especiales

El módulo antes llamado Conceptos horarios queda funcionalmente como **Horas especiales**.

Cada concepto horario adicional define:

- Código interno.
- Nombre.
- Tipo.
- Modo de carga: manual, automático o manual y automático.
- Para el modo automático: hora desde, hora hasta, cruza medianoche y estado de la regla.
- Estado.

Horas normales está disponible para todos los legajos sin asignación. Cada legajo habilita únicamente sus conceptos adicionales. En carga horaria siempre se muestra Horas normales y solo los conceptos adicionales habilitados para ese legajo.

`priority` y la selección de un único concepto ganador pertenecen al modelo anterior y quedan deprecados. `countsAsWorked` no decide si un concepto suma al total real trabajado: sólo lo decide `HourConcept.workTreatment`. La implementación actual puede no coincidir todavía y será corregida por etapas.

## Carga horaria

La carga horaria se realiza por persona y día. Horas base registra la jornada real; los conceptos dentro de la jornada clasifican parte de ella y las horas adicionales registran tiempo trabajado fuera de la fichada.

Una misma persona puede tener el mismo día:

- 8 horas base (fichada 18:00–02:00).
- 3 horas de sereno dentro de esa jornada (23:00–02:00).
- 1 hora de manejo de colectivo, fuera de la fichada.
- 1 novedad de llegada tarde.

Resultado: Horas normales 5 + Sereno 3 + Colectivo 1 = **9 h trabajadas** (no 8, porque Colectivo suma; no 12, porque Sereno ya está dentro de la base). Si el día es domingo ×2, la equivalencia para liquidación es 10 + 6 + 2 = 18 h. Cada registro se guarda separado y la novedad es un evento administrativo que no modifica horas.

**Etapa 15G.1** (`docs/decisions/NOVELTIES_AS_ADMINISTRATIVE_JUSTIFICATION_15G1.md`, decisión funcional final): el fichador y la carga horaria manual son la única fuente de verdad de horas reales; Novedades es justificación administrativa. Una novedad **nunca** crea ni modifica un `TimeEntry`, en ningún estado (ni `PENDIENTE` ni `APROBADO`) ni para ningún tipo. Si una novedad `APROBADA` bloquea la carga horaria (`NoveltyType.timeEntryBehavior = BLOQUEA_NUEVA_CARGA`, única fuente desde la Etapa 15L.6, `docs/decisions/NOVELTY_TYPE_LEGACY_REMOVAL_15L6.md`), su único efecto es impedir que se cargue manualmente una hora **nueva** ese día — no genera ningún registro de 0 horas por sí misma. La app no calcula descuento ni sueldo.

> **Reemplazado parcialmente (2026-11-13) por [`decisions/NOVELTY_COVERAGE_ENGINE.md`](decisions/NOVELTY_COVERAGE_ENGINE.md).** Un Tipo de Novedad puede configurar cobertura horaria (por ejemplo, Trámite bancario 4 h, Vacaciones la jornada que tenía que cumplir × el multiplicador del día, Llegada tarde 1 h informativa que no suma). La cobertura se registra aparte del trabajo real y nunca escribe un `TimeEntry`. Desde la etapa 4 del motor, la cobertura APROBADA que suma entra al total computable y a la equivalencia para liquidación de las grillas, el resumen, el export de horas y el cierre. El "Total trabajado" sigue siendo sólo trabajo real. Desde la etapa 9, Finnegans exporta los tipos con cobertura desde la cobertura diaria (ver más abajo).

## Exportación Finnegans

> Reconfirmado el 2026-10-02 (`docs/decisions/WORKED_TIME_ACCOUNTING_MODEL.md` §11): `finnegans-export` lee sólo `Novelty`, el cierre mensual y su historial de lotes — no consume `TimeEntry` ni `HourConceptBreakdown`, así que el modelo de tiempo trabajado no lo modificó. El export de horas para liquidación es `GET /api/time-entries/export`.
>
> Confirmado en el diagnóstico de la Etapa 15E.2 (`docs/decisions/TIME_EXPORT_CLOSURE_GATE_15E2.md`): el módulo `finnegans-export` (`GET /api/finnegans-export/novelties[.csv]`) exporta exclusivamente novedades, tal como ya documentaba esta sección — nunca horas/liquidación. Por eso el requisito de cierre mensual `APROBADO` de 15E.2 se aplicó a `GET /api/time-entries/export(.csv)`; este módulo tiene, desde la Etapa 15L.3A (`docs/decisions/FINNEGANS_EXPORT_NORMALIZED_15L3A.md`), su **propio** gate de cierre mensual, independiente del de horas (ver más abajo).
>
> Desde la simplificación operativa (2026-11-27) el cierre mensual sólo tiene los estados `ABIERTO` y `CERRADO`: donde esta sección o las decisiones 15E.2/15L.3A dicen "cierre `APROBADO`", el estado exigido hoy es `CERRADO` (`backend/src/shared/monthlyClosure/closureLock.ts`). El código de error `FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED` conserva su nombre por compatibilidad.
>
> **FN6 (2026-12-23, `docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §24, D15/D16):** la exportación de novedades ya no depende del cierre mensual; ese gate y el error `FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED` se retiraron. El cierre `CERRADO` sólo decide la configuración de Finnegans del período (la congelada en su snapshot); un período abierto usa la vigente. La exportación de horas para liquidación no cambia.

Exportación Finnegans reemplaza el enfoque de liquidación dentro de la app.

Se exportan:

- Novedades Finnegans.
- Novedades internas vinculadas a Finnegans.

No se exportan:

- Novedades internas sin código Finnegans.
- Horas especiales.
- Observaciones internas (salvo como DESCRIPCION en el formato de importación, sólo si el tipo lo tiene activado; ver abajo).
- Alertas.
- Información sin código exportable.

Columnas de exportación (CSV/XLSX, sin cambios desde la Etapa 15L.3A):

| Campo | Regla |
| --- | --- |
| Legajo | Texto. Conserva ceros adelante. |
| Novedad | Código Finnegans, no nombre interno. |
| Centro de costo | Opcional. Si queda vacío, Finnegans toma el del legajo. |
| Valor 1 | Depende de `NoveltyType.finnegansValueUnit` (horas/días/unidad) — sin ningún fallback entre cantidades. En un tipo con cobertura horaria, las horas salen de la cobertura diaria (base, sin multiplicador) y no de `quantityHours`; ver abajo. |
| Fecha Aplicación | Fecha de aplicación de la transacción (`fromDate`). |
| Fecha desde | Vacía salvo que el tipo exija vigencia (`finnegansRequiresValidity`). |
| Fecha hasta | Vacía salvo que el tipo exija vigencia; si falta, la fila queda bloqueada en vez de exportarse con la celda vacía. Un tipo sin rango (`allowsDateRange = false`) se carga siempre para un solo día: su Fecha hasta es la Fecha desde (FN6-5, `docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §24.10). En un tipo con rango no se completa: se corrige la novedad. |

**Tipos con cobertura horaria** (Etapa 9 del motor de cobertura,
`docs/decisions/NOVELTY_COVERAGE_ENGINE.md` §16): la novedad se exporta por
mes, con los días de su rango que caen en cada mes. En horas, Valor 1 es la
base cubierta (lo que la novedad representa, con resoluciones manuales),
**sin** el multiplicador de domingos/feriados: el multiplicador lo aplica
Finnegans con su concepto. En días, los días corridos de la porción del mes.
Un día de cobertura en revisión bloquea la exportación definitiva. Los tipos
sin cobertura siguen igual que antes.

**`quantityDays`/`quantityHours`** (Etapa 15L.5,
`docs/decisions/NOVELTY_QUANTITY_SEMANTICS_15L5.md`): el backend es la
única autoridad de ambos valores, calculados/validados al crear la
novedad — el cliente ya no puede fijarlos. `quantityHours` sigue siendo
100% manual (aplica si `NoveltyType.allowsHours = true`).
`quantityDays` (aplica si `allowsHours = false`) es la cantidad de días
calendario **inclusive** del rango real completo `[fromDate, toDate]`, sin
recortar al mes al que pertenece la novedad para Finnegans (ese período lo
sigue decidiendo sólo `fromDate`, Etapa 15L.3B.1): una novedad
`30/07/2026 → 02/08/2026` tiene `quantityDays = 4`, y se exporta en julio
con ese mismo valor completo — nunca `2` (los días de julio solamente).

> **FN6 (2026-12-23, rama `feat/finnegans-selective-export`, sin integrar):** los tres
> párrafos siguientes describen el comportamiento anterior a FN6. En FN6 el cierre mensual
> ya no bloquea (D15) y se exporta una selección de novedades revisada antes
> (`POST .../novelties/export/review`). La confirmación y el motivo se exigen sólo si la
> selección incluye novedades ya incluidas en archivos del período. Vigente:
> `docs/BACKEND_API_CONTRACTS.md` y `docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md`
> §24. La reescritura de esta sección queda para FN6-5.

**Preview vs. exportación definitiva** (Etapa 15L.3A, contrato de endpoint
actualizado en la Etapa 15L.4): `GET .../novelties?period=YYYY-MM&preview=true`
sólo informa — muestra todas las novedades candidatas del período,
incluidas las que todavía no están completamente configuradas (marcadas
con un estado de "readiness"), y nunca exige cierre mensual cerrado ni
queda registrada como una exportación realizada. `POST .../novelties/export`
(`{ period, format: "XLSX"|"CSV", reexportReason?, idempotencyKey }`) es la
exportación **definitiva**: revalida todo, bloquea con `409` si alguna
novedad no está lista (código Finnegans configurado, unidad de Valor 1,
cantidad, vigencia) o si el cierre mensual de algún empleado incluido no
está `CERRADO`, y sólo entonces genera el archivo — nunca una exportación
parcial. El GET sin `preview` y `.novelties.csv` se retiraron (sin ningún
caller real) a favor de este único endpoint POST.

**Gate de cierre mensual propio de este módulo**: sólo se exige el cierre
`CERRADO` de los empleados que tienen alguna novedad candidata en el
período — un legajo sin ninguna novedad exportable nunca bloquea la
exportación de los demás.

**Historial, versionado e idempotencia** (Etapa 15L.4,
`docs/decisions/FINNEGANS_EXPORT_HISTORY_IDEMPOTENCY_15L4.md`): cada
exportación definitiva exitosa deja un `FinnegansExportBatch` persistente
(período, versión correlativa, formato, hash del contenido, motivo,
quién y cuándo) con sus filas exportadas en snapshot
(`FinnegansExportBatchItem`, sobrevive aunque la `Novelty` original se
borre después). Reexportar un período ya exportado es posible sin límite,
pero siempre explícito: exige un motivo (mínimo 5 caracteres, exigido por
el backend, no sólo por el frontend). Un mismo intento de exportación
(mismo `idempotencyKey`, generado por el frontend por click) nunca crea
una versión duplicada aunque la request se reintente; una reexportación
voluntaria nueva sí crea una versión nueva, siempre con motivo. `GET
.../history?period=YYYY-MM` lista las versiones de un período (con el
resumen de qué cambió respecto de la anterior); `GET
.../history/:batchId` muestra el detalle de una versión puntual.

**Pertenencia mensual única** (Etapa 15L.3B.1,
`docs/decisions/FINNEGANS_EXPORT_MONTHLY_OWNERSHIP_15L3B.md`): el período de
exportación de una novedad se determina por su Fecha desde (`fromDate`). Una
novedad se exporta en un único período, aunque su Fecha hasta pertenezca a
otro mes. Una novedad `30/07/2026 → 02/08/2026` se exporta únicamente en
julio, con el rango real completo (`Fecha desde=30/07/2026`,
`Fecha hasta=02/08/2026`, sin recortar); una novedad abierta
(`toDate = null`) se exporta una única vez, en el mes de su `fromDate`, sin
repetirse en los meses siguientes. `toDate` no decide en qué mes se exporta
— sólo sigue siendo la vigencia real exportada y lo que usa la grilla
horaria para mostrar la novedad en pantalla.

**Formato de importación Finnegans (FN3,
`docs/plans/FINNEGANS_NOVELTIES_INTEGRATION_PLAN.md` §13):** con
`format: "XLS"` la exportación genera las nueve columnas oficiales, en este
orden: LEGAJO (texto, con ceros), NOVEDAD, CENTROCOSTO (vacío), VALOR1,
DATOADICIONAL (vacío), FECHAAPLICACION, FECHADESDE, FECHAHASTA y DESCRIPCION.
CSV y XLSX conservan el formato histórico de arriba sin cambios.

- **Fecha de aplicación:** una para todo el lote; por defecto el último día del
  período, editable por RRHH entre el día 1 del período y el último día del mes
  siguiente. Queda guardada en el lote.
- **Valor 1 = 0 (`FIXED_ZERO`):** el tipo exporta `0` sin dejar de registrar
  horas, días ni unidades en el sistema.
- **Estrategia de período por tipo** (`finnegansPeriodStrategy`): `START_MONTH`
  (una fila, en el mes de inicio, con el rango completo) o `MONTHLY_SPLIT` (una
  fila por mes, con la porción del mes). Sin configurar, el comportamiento
  histórico (sin cobertura, mes de inicio; con cobertura, por mes). Las
  combinaciones sin cantidad posible para Valor 1 se rechazan al configurar el
  tipo (D9).
- **Descripción:** sólo si el tipo tiene `finnegansIncludeDescription`; es la
  observación de la novedad en una línea. Si no, vacía.
- **Advertencias:** filas del mismo legajo y código con rangos superpuestos,
  mismas fechas o idénticas se marcan (sólo la categoría más fuerte) y exigen
  que RRHH confirme el contenido exacto que vio; si cambió entre la vista previa
  y la exportación, hay que volver a confirmar. Nunca se elimina ni se fusiona
  una fila. La confirmación queda en la auditoría.
- **Períodos cerrados:** la estrategia, la unidad y la descripción son las
  congeladas en el cierre; un cierre anterior a esta configuración usa el
  comportamiento histórico. Los lotes ya generados no cambian.
- Ningún tipo de novedad queda habilitado ni modificado por esta etapa.

## Criterios de aceptación

- Sereno, guardia y manejo de colectivo no aparecen como novedades.
- Sereno, guardia y manejo de colectivo aparecen como horas especiales.
- La carga horaria permite varias líneas por día.
- Horas normales siempre aparece y determina por sí sola el total trabajado.
- Las horas especiales son desgloses aditivos y no se suman al total trabajado.
- Las novedades se registran separadas de las horas.
- Suspensión y vacaciones pueden bloquear la carga de horas nuevas del día (`timeEntryBehavior`); el tiempo que cubre una novedad lo define la configuración de cobertura de su tipo (`decisions/NOVELTY_COVERAGE_ENGINE.md`), nunca un registro de 0 horas.
- Exportación Finnegans no calcula sueldos.
- La exportación **definitiva** de Finnegans sólo contiene registros con código exportable y configuración completa; la **preview** puede mostrar además novedades candidatas que todavía no están completamente configuradas, señalándolas como tales.
