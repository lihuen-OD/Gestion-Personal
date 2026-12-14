# Corrección manual de horas y formato HH:MM de duraciones: auditoría y plan (F0)

**Estado:** auditoría de solo lectura, 2026-12-11. No hay cambios de código, commits ni consultas a bases de datos. Archivo local sin versionar.
**Rama propuesta:** `feat/manual-hours-and-duration-input`, en un worktree propio, desde `origin/development` (`b014bc0`). Ver D1.

---

## 0. Estado de Git verificado

| Rama | origin | Notas |
|---|---|---|
| `main` | `dc0e773` (PR #49) | Producción. Contiene `6134667` y `1148137` |
| `development` | `b014bc0` (PR #48) | Contiene los dos fixes. El `development` local está 120 commits atrás de origin; no se usa |
| `pre-development` | `a76f6d4` | Antecesor directo de `development`; `development..pre-development` está vacío |

- El checkout principal está en `pre-development`, con 4 scripts sin seguimiento en `backend/scripts/load-*`. No se tocan.
- Hay 37 worktrees. El trabajo va en uno nuevo, `~/worktrees/Gestion-Personal/manual-hours-duration`, para no recargar los servidores de desarrollo que corren desde el checkout principal.
- `docs/GIT_WORKFLOW.md` indica `feat/* → development`. Los PR #45 y #47 usaron en la práctica `feat → pre-development → development`. Ver D1.

---

## 1. Diagnóstico del comportamiento actual

### 1.1 Dos capas de horas con reglas distintas

| Capa | Tabla | Regla vigente |
|---|---|---|
| Horas base | `TimeEntry` NORMAL_BASE | **Una fila por persona y fecha.** La fichada acumula (MERGE). Una corrección de una persona **reemplaza** el valor y deja `source = ADMIN`. Si hay horas manuales, la fichada posterior queda retenida en revisión (`ShiftAlert ACTIVIDAD_SOBRE_CARGA_MANUAL`, `MANUAL_HOURS_VS_CLOCK_PUNCH.md`). **Esta capa ya tiene prioridad manual.** |
| Conceptos (Sereno, Colectivo, …) | `HourConceptBreakdown` | Una fila MANUAL por persona, fecha y concepto (índice parcial `HourConceptBreakdown_manual_unique`). Las filas AUTOMATIC (Motor B) se regeneran por persona y período, en `BORRADOR`, y **nunca miran las MANUAL**. **No hay ninguna regla de prioridad.** |

### 1.2 Lo que pasó con el legajo 378 (05/12/2026)

1. La fichada nocturna anterior dejó 16 min de Horas base y 16 min AUTOMATIC de Sereno (`BORRADOR`, `WITHIN_BASE`), dentro del intervalo de la regla de Sereno.
2. La corrección de Horas base a 12 h actualizó la única fila de `TimeEntry` (`hours = 12`, `totalMinutes = 720`, `source = ADMIN`). `actualMinutes` quedó en 16, porque `update()` no lo toca (§5).
3. La corrección de Sereno a 9 h creó la fila MANUAL de 540 min **al lado** de la AUTOMATIC de 16 min.
4. Todos los consumidores filtran desgloses con `countedBreakdownStatusWhere = { not: "RECHAZADO" }`, así que el `BORRADOR` automático cuenta. `accountDay` suma por concepto: 16 + 540 = 556 min, es decir **9 h 16 min**.
5. La grilla optimista (`applyBreakdownToRows`) mostró 9:00 al guardar. El refetch trajo 9:16. Eso explica lo que vio el usuario.

---

## 2. Causa raíz

**Causa principal:** la contabilidad no tiene regla de precedencia entre desgloses MANUAL y AUTOMATIC de la misma persona, fecha y concepto. Hay seis lugares que suman las dos filas:

| # | Lugar | Cómo suma |
|---|---|---|
| 1 | `workedTimeAccounting.ts` `accountDay` (`conceptsById`) y `withinBaseCoverageMinutes` | Suma todas las filas recibidas, y las MANUAL se suman como "sin intervalo". De acá leen la grilla de período, el detalle por legajo, "Por persona", el export JSON/CSV, el snapshot de cierre, la cobertura de novedades y Finnegans (solo para el estado de cobertura) |
| 2 | `employees.service.ts:203-209` (`buildEmployeeTimeGrid`) | Arma `rows[].minutesByDay` con una suma propia, fuera de la contabilidad y sin francos |
| 3 | `timeEntries.repository.ts:992` (`summary`) | `aggregate _sum minutes` en SQL, solo ADDITIVE |
| 4 | `dashboard.repository.ts:115` (`sumLoadedHours`) | Igual que el 3 |
| 5 | `employees.repository.ts` `findWithinBaseDayContext` | Al validar una carga WITHIN_BASE, excluye solo la MANUAL del mismo concepto y cuenta la AUTOMATIC del mismo concepto. Valida 9:00 + 0:16 contra la base, así que puede rechazar una corrección válida con `WITHIN_BASE_EXCEEDS_BASE_HOURS` |
| 6 | **Frontend, amplificador** | `EmployeeHoursPage.tsx:573,612` y `MissingExitHoursModal.tsx:113` precargan el editor con `minutesByDay`, que es la suma. Si se guarda sin cambiar el valor, la suma completa queda como MANUAL, y la siguiente lectura da `auto + (manual + auto)` |

**Causas que contribuyen:**
- `PUT …/hour-concept-breakdowns/manual` con `minutes = 0` **borra** la fila MANUAL (`saveManualHourConceptBreakdown`). Por eso "corregir a 0" vuelve en silencio al valor automático, y no hay forma de expresar un cero explícito.
- La auditoría del desglose manual guarda solo `after`, y con `entityId = null` en el borrado: no queda el valor anterior.

---

## 3. Inventario de campos que ingresan duraciones

Clase 1 = duración, 2 = hora del reloj, 3 = cantidad no horaria, 4 = multiplicador, 5 = minutos con significado operativo.

| # | Archivo:línea | Pantalla / campo | Hoy | Unidad API | Clase | Propuesta |
|---|---|---|---|---|---|---|
| 1 | `pages/EmployeeHoursPage.tsx:769-782` | Carga de horas › "Cargar Horas base" | `number step 0.5`, **sin max**, "Formato decimal" | `hours` decimal (`POST/PATCH /time-entries`, máx. 24) | 1 | DurationInput 0:00–24:00 |
| 2 | `pages/EmployeeHoursPage.tsx:675-678` | Carga de horas › "Cargar {concepto}" | `number 0–24 step 0.5`; se precarga con `String(min/60)` (p. ej. `0.26666…`) y con la **suma** | `minutes` int 0–1440 | 1 | DurationInput, precargado con el valor efectivo |
| 3 | `components/attendance/MissingExitHoursModal.tsx:275-286` | Asistencia › Problemas de fichada › "Corregir horas" (base y conceptos × día de inicio y día siguiente) | `number inputMode=decimal step 0.5`; helper local `decimalHours` | base: `hours`; conceptos: `minutes` | 1 | DurationInput |
| 4 | `components/novelties/NoveltyLoadFields.tsx:72-74` | Novedad › "Duración" (MANUAL_MINUTES) | Ya en HH:mm, `inputMode=numeric` | `quantityHours` = min/60 | 1 | Migrar al componente compartido (comportamiento igual) |
| 5 | `components/novelties/NoveltyLoadFields.tsx:77-79` | Novedad › "Cantidad de horas informativa" | `number step 0.25`, decimal, máx. 744 | `quantityHours` decimal | 1 (informativa; también va a Finnegans) | Ver D10 |
| 6 | `components/hours/NoveltyCoverage.tsx:287` | Cobertura › "Horas base (HH:mm)" | **`type="time"` usado como duración**: depende del locale (AM/PM) y no admite 24:00 | `baseMinutes` int 1–1440 | 1 | DurationInput (corrige un defecto) |
| 7 | `components/novelty-types/NoveltyTypeCoverageFields.tsx:31-60` | Tipo de novedad › "Cantidad de horas" (FIXED_MINUTES) | `FixedDurationInput` local en HH:mm | `coverageFixedMinutes` int 1–1440 | 1 | Reemplazar el componente local por el compartido |
| 8 | `pages/WorkRegimesPage.tsx:366-375` | Régimen › "Alerta de jornada extendida" | `number 0–24` en **horas enteras**: 90 min se convierte en 2 h y **pierde datos** (`workRegimeApiService.ts:73-79`) | `extendedShiftAlertMinutes` int 0–1440 | 5 (límite de duración) | DurationInput (corrige la pérdida) |
| 9 | `components/shifts/ShiftTemplateFormFields.tsx:159-162` | Plantilla › mínimo y máximo informativo, alerta de olvido de salida, límite absoluto de jornada abierta | `number` en minutos (0–1440, 0–600, 60–1440) | minutos | 5 | Ver D10. Recomendado: HH:MM para estos cuatro |
| 10 | `components/shifts/ShiftTemplateFormFields.tsx:152-155` | Plantilla › márgenes de entrada y salida | `number` 0–180 min | minutos | 5 | **Se mantienen en minutos** |
| 11 | `ShiftTemplateFormFields.tsx:145-146`, `HourConceptRulesPanel.tsx:206-207`, `AttendancePage.tsx:538` | Entrada y salida esperadas, Hora desde/hasta, Hora de salida | `type="time"` / `datetime-local` | "HH:MM" / ISO | 2 | **No se tocan** |
| 12 | `WorkScheduleSettingsPage.tsx:328` | Multiplicador de Hora Especial | `number 1–5 step 0.01` | decimal | 4 | **No se toca** |
| — | Retención de auditoría, días de alerta de documentos, prioridades y orden, "Carga horaria" del puesto (texto libre) | — | — | — | 3 | **No se tocan** |

**Sin campos de duración:** el fichador, `HoursPage`, francos, rotaciones, reglas de Hora Especial (solo fechas) y convocatorias de feriado (horario de solo lectura). No hay carga masiva de horas.

**Helpers existentes** (`frontend/src/utils/hours.ts`):
- `formatDurationMinutes` (18 importadores), `formatCompactDurationMinutes` (7), `hoursDecimalToMinutes` (2), `formatDecimalHoursDuration` (2).
- `parseDayDurationInput` y `formatDayDurationInput` (3 cada uno). El parser rechaza `0:00`, porque su rango es 1–1440.

**Duplicaciones a absorber:**
- `MissingExitHoursModal.decimalHours`.
- Las conversiones inline de `EmployeeHoursPage`.
- `workRegimeApiService.extendedShiftAlert*`.
- `FixedDurationInput` local.
- `minutesOfDay` / `timeToMinutes`, duplicados. Son de clase 2 y pueden ir a un pendiente aparte.

---

## 4. Mapa de consumidores y fuentes de verdad

Fuente de verdad en todos los casos:
- Horas base: `TimeEntry.hours`, con `round(hours × 60)` en `toAccountingBaseEntry`.
- Conceptos: `HourConceptBreakdown.minutes`.

**Ningún consumidor filtra desgloses por `source`,** salvo los francos, que excluyen AUTOMATIC.

| Consumidor | Filtro de base | Filtro de conceptos | Cálculo | Afectado |
|---|---|---|---|---|
| Detalle por legajo / panel de cierre (`GET /employees/:id/time-grid`) | APROBADO, EN_REVISION | ≠ RECHAZADO | WTA + suma propia de `minutesByDay` | Sí (2 lugares) |
| Grilla de período (`/time-entries/period-employees`) | APROBADO, EN_REVISION | ≠ RECHAZADO | WTA | Sí |
| Bandeja "Por persona" (`?view=byEmployee`) | según la query | ≠ RECHAZADO | WTA | Sí |
| Export JSON/CSV | APROBADO (+EN_REVISION) | ≠ RECHAZADO | WTA | Sí |
| Resumen "Total trabajado" | APROBADO, EN_REVISION | ADDITIVE ≠ RECHAZADO | **SQL `_sum`** | Sí (solo ADDITIVE) |
| Dashboard "Horas cargadas" | ídem | ídem | **SQL `_sum`** | Sí (solo ADDITIVE) |
| Snapshot de cierre (`closureSnapshot.ts`) | APROBADO, EN_REVISION | ≠ RECHAZADO | WTA | Sí, al construir o reconstruir. Un snapshot ya CERRADO no cambia |
| Cobertura de novedades (preview y resolución) | APROBADO, EN_REVISION | ≠ RECHAZADO | WTA (`totalWorkedMinutes`) | Solo vía ADDITIVE |
| Finnegans | — | — | Exporta la cobertura de novedades desde el snapshot; no exporta horas trabajadas | Indirecto (cobertura) |
| Francos (`employeeDayOffAccounting`) | fichador | AUTOMATIC ADDITIVE | `applyDayOffExclusions` | Compatible: lo manual nunca se excluye |
| Validación de carga WITHIN_BASE | ≠ RECHAZADO | WITHIN_BASE, menos la MANUAL propia | `withinBaseCoverageMinutes` | Sí |
| Asistencia (resumen diario) | — | — | `TimeSegment.minutes` | No (es evidencia de fichada) |
| Revisión "fichada sobre carga manual" | cualquiera | — | `round(hours × 60)` | No |
| Reconciliación 15M.4 (solo el script CLI) | `workShiftId ≠ null`, cualquier `source` | — | `totalMinutes` contra Σ tramos | **Riesgo (§5)** |

**Cachés:**
- El PUT del desglose manual limpia la grilla, time-entries y el dashboard (vía auditoría). **No limpia la caché de cierres mensuales;** la resolución de conflictos sí lo hace (`clearWorkedTimeDerivedReadCaches`).
- La revocación y el cero explícito deben usar `clearWorkedTimeDerivedReadCaches`.

---

## 5. `hours`, `totalMinutes` y `actualMinutes`

**Semántica documentada** (`HORAS_ESPECIALES_8F.md:13,44`; `HOURS_GRID_REVIEW_SPECIAL_HOURS_AUDIT_11A.md:41`):
- `hours`, `totalMinutes` y `actualMinutes` son minutos **reales**, nunca multiplicados.
- `actualMinutes` es un **alias exacto** de `totalMinutes`, documentado como deuda.

**El alias se rompe en dos lugares:**
- `create()` manual deja `actualMinutes = null`.
- `update()` (`timeEntries.repository.ts:2771`) cambia `hours` y `totalMinutes`, pasa la fila a `ADMIN` y **deja `actualMinutes` con el valor anterior.** Por eso el caso real muestra 720 / 16.

**Consumidores de `actualMinutes`:**

| Consumidor | Efecto |
|---|---|
| Contabilidad | Nunca lo lee |
| `clockNormalEntryUpdateData` MERGE | Lo usa como base, pero la salida del fichador no hace MERGE sobre filas manuales o ADMIN (queda retenida). **Seguro hoy** |
| **`createFromWorkShift`** (`POST /time-entries/work-shifts`, alta manual de jornada) | **Riesgo preexistente:** hace MERGE desde `actualMinutes ?? totalMinutes` **sin `lockEmployeeDays` y sin la regla de horas manuales.** Sobre la fila del legajo 378 escribiría 16 + tramo y perdería la corrección de 12 h |
| **Reconciliación 15M.4** | **Riesgo preexistente:** marca `actualMinutes ≠ totalMinutes` como `LEGACY_INCONSISTENT` y "repara" toda fila con `workShiftId`, **incluidas las ADMIN**. Sobre el 378 volvería la base a 16 min. Además toma `totalMinutes = 0` como "fila retirada", así que una corrección manual a 0 sería reinterpretada |
| `WorkShiftSegmentsPanel.tsx:79-80` | Muestra "Minutos reales" (`actualMinutes`) frente a "Minutos computados" (`totalMinutes`), con la semántica anterior a 8F |

**La conversión de horas a minutos no pierde precisión:**
- Para m entero entre 0 y 1440 minutos, `round(round2(m/60) × 60) = m`. El error máximo es 0,3 min.
- Escribir 8:17 da 497/60 = 8,28333…; `Decimal(8,2)` guarda 8,28; `round(8,28 × 60) = 497`.
- `totalMinutes` se calcula del valor sin redondear: 497.

Por eso **no hace falta migrar `hours`**. El riesgo de precisión está en el frontend: hoy el campo admite 8.17, que son 490 min.

**Recomendación:**
- Restituir el alias: `update()` y `create()` escriben `actualMinutes = totalMinutes`.
- La evidencia de la fichada ya está en `WorkShift`, `TimeSegment` y `AuditLog.before`; no hace falta una columna.
- Corregir los dos riesgos preexistentes (F4).
- No sincronizar en masa los datos históricos sin autorización (§9).

---

## 6. Alternativas para persistir la prioridad manual

| Alternativa | Pros | Contras | Veredicto |
|---|---|---|---|
| **A. Precedencia al leer:** por cada persona, fecha y concepto, si hay una MANUAL contada, las AUTOMATIC quedan **desplazadas** (se conservan y no computan) | Sin migración. Motor B no cambia: sigue regenerando evidencia. Sin escrituras dobles, así que no hay carreras con el post-proceso del fichador. Idempotente. Una sola función. Rollback = revertir código | Los dos agregados SQL pasan a `groupBy` | **Recomendada** |
| B. Marcar las AUTOMATIC desplazadas (columna o estado nuevo) | Se ve en la base | Motor B borra y recrea por período: habría que recalcular la marca en cada regeneración y en cada guardado manual. Escrituras dobles, migración y riesgo de desincronización | Descartada |
| C. Borrar las AUTOMATIC al guardar la manual | Simple | Motor B las recrea en la siguiente fichada del período. Pierde evidencia | Descartada |
| D. Pasar las AUTOMATIC a `RECHAZADO` | — | Usa un estado con un significado incorrecto (prohibido en el pedido) y Motor B lo pisa | Descartada |
| E. Entidad nueva `ManualOverride` | Explícita | Duplica lo que ya es la fila MANUAL, que tiene índice único por persona, fecha y concepto | Descartada (sobreingeniería) |

**Cero explícito:** se persiste como fila MANUAL con `minutes = 0`.
- No hay CHECK `minutes > 0`, y el índice parcial lo admite.
- **No hace falta una marca de override:** la existencia de la fila MANUAL es la marca.

---

## 7. Solución recomendada

### 7.1 Regla única, en el backend

En `workedTimeAccounting.ts` se agrega:

`resolveEffectiveBreakdowns(rows) → { effective, superseded }`

- La clave es `employeeId | dateKey | hourConceptId`.
- Recibe las filas **ya filtradas por el criterio de estado de cada consumidor**, así se conservan sus diferencias legítimas.
- Si la clave tiene una fila MANUAL, `effective` es esa fila (aunque tenga 0) y las AUTOMATIC van a `superseded`.
- Si no la tiene, `effective` son las AUTOMATIC, que siguen acumulando varias jornadas del día.

Dónde se aplica:
- **Una sola vez,** dentro de `accountEmployeePeriods`, antes de `applyDayOffExclusions`. El orden es indiferente: los francos solo excluyen AUTOMATIC.
- `buildEmployeeTimeGrid`: `minutesByDay` sale de `effective`.
- `findWithinBaseDayContext` / `assertWithinBaseFits`: excluyen todas las filas del concepto que se está guardando.
- `summary` y `dashboard`: `groupBy [employeeId, date, hourConceptId, source]` con `_sum`, y después el mismo helper. Son pocos grupos y no hace falta SQL crudo.

Consecuencias:
- **La contabilidad WITHIN_BASE no cambia de fórmula.** Las AUTOMATIC desplazadas salen de la unión de intervalos, y la MANUAL entra como minutos sin intervalo, como hoy.
- Con base 12:00 y Sereno manual 9:00: residual 3:00, total 12:00.
- Con base 12:00 y Sereno manual 9:16 (automático 3:00): residual 2:44, total 12:00.
- Una ADDITIVE corregida reemplaza su propio valor y sigue sumando al total.

### 7.2 Contrato de corrección y revocación

| Acción | Hoy | Propuesta |
|---|---|---|
| `PUT …/manual` con `minutes > 0` | Upsert MANUAL | Igual. La auditoría agrega `before` |
| `PUT …/manual` con `minutes = 0` | **Borra la MANUAL** | **Persiste el cero explícito** |
| Revocar ("volver al cálculo automático") | No existe | **`DELETE /employees/:id/hour-concept-breakdowns/manual`** con `{ date, hourConceptId, observation? }`. Borra la MANUAL y audita `before`. Mismas reglas de rol, alcance, cierre y lock. Si no hay fila, es idempotente |
| Campo vacío | Se guardaba como 0, que borraba | **No es una carga:** el botón Guardar queda deshabilitado. Revocar es una acción explícita aparte |

Más cambios de contrato:
- `time-grid` suma campos aditivos por fila: `manualByDay` (`Record<day, minutes>`) y `automaticByDay` (`Record<day, minutes>`, la evidencia).
- La UI muestra "Corrección manual · cálculo automático 0:16" y ofrece "Volver al cálculo automático" solo cuando hay manual.
- Concurrencia: el guardado y la revocación toman el lock persona+día (`lockEmployeeDays`) además del `Serializable` actual. Motor B no necesita lock nuevo, porque la precedencia es de lectura.

### 7.3 Horas base, para cerrar los huecos de precedencia que ya existe

- `update()`: `actualMinutes = totalMinutes` y `lockEmployeeDays` (hoy no lo toma). `create()`: `actualMinutes = totalMinutes`.
- `createFromWorkShift`: `lockEmployeeDays` y la regla `manualHoursDateKeys`, con el comportamiento de D7.
- Reconciliación 15M.4: excluir las filas manuales (`!isAutomaticTimeEntrySource(source)`), con el criterio único ya usado por francos y conflictos.

### 7.4 Duraciones

**Utilidades** en `frontend/src/utils/duration.ts`. Se reexportan desde `hours.ts` las existentes para no romper importadores.
- `parseDurationInput(text, { minMinutes, maxMinutes })` devuelve uno de:
  - `{ kind: "empty" }`
  - `{ kind: "value", minutes }`
  - `{ kind: "invalid", message }`
- Acepta `H`, `HH`, `H:MM` y `HH:MM`, con minutos 00–59.
- Rechaza `8.17`, `8,17`, negativos, `8:60` y texto, con un mensaje que sugiere "8:17".
- Admite `24:00` si el límite lo permite. El límite se fija por campo.
- `formatDurationInput(minutes)` devuelve "08:17".
- `parseDayDurationInput` y `formatDayDurationInput` quedan como envoltorios (rango 1–1440), así que su comportamiento no cambia.

**Componente** `components/ui/DurationInput.tsx`:
- Recibe un valor controlado en **minutos | null** (null = vacío) y mantiene un borrador de texto.
- Normaliza al perder el foco: "8" pasa a "08:00".
- El error usa `aria-invalid` y `aria-describedby`, con el mismo estilo de `FormControls`.
- Ayuda: "Formato HH:MM, por ejemplo 8:17".
- Agrega `inputMode` y `enterKeyHint` (ver D9).

**Backend:**
- Agregar `minutes` (int) opcional a `POST/PATCH /time-entries`. `hours` sigue aceptado por compatibilidad, y enviar los dos es un error (D5).
- La validación del servidor no cambia: el límite de 24 h y los demás quedan como están.

---

## 8. Migraciones

**No hacen falta migraciones.**
- La precedencia es de lectura.
- El cero explícito usa la columna existente.
- El índice parcial único ya garantiza una sola MANUAL por clave.
- `Decimal(8,2)` no pierde minutos (§5).
- No se agregan enums ni columnas.

---

## 9. Datos históricos

Nada se ejecuta sin una autorización aparte. Las consultas son de solo lectura y se corren con la base que se autorice.

1. **Dry-run de coexistencias:** claves con MANUAL y AUTOMATIC no RECHAZADO en la misma persona, fecha y concepto, con minutos de cada una, período y estado del cierre. Al desplegar, el valor de esas claves **cambia de la suma a la manual**. Es la corrección buscada, pero pueden existir **compensaciones manuales:** alguien que cargó 8:44 para que la suma diera 9:00, y que después del fix quedaría en 8:44. Hay que revisar la lista con el negocio **antes** de desplegar.
2. **Amplificaciones por precarga:** MANUAL cuyo valor es igual a la suma anterior (manual previa + automática). Se presentan como candidatas, porque no se pueden detectar con certeza.
3. **Períodos CERRADO:** su snapshot no cambia, y no se reconstruyen snapshots protegidos. Corregirlos requiere reabrir el período, que es el flujo vigente.
4. **`TimeEntry` ADMIN o manuales con `actualMinutes ≠ totalMinutes` o nulo:** solo se cuentan. Después de F4 dejan de ser riesgosas. Alinearlas es opcional y requiere respaldo, transacción y auditoría (D6).
5. **Legajo 378:** se resuelve solo al desplegar (Sereno 9:00, residual 3:00, total 12:00) sin tocar datos. La fila AUTOMATIC de 16 min queda como evidencia.

---

## 10. Riesgos

| Riesgo | Mitigación |
|---|---|
| Cambian totales de días abiertos con coexistencia (compensaciones manuales) | Dry-run del §9 y revisión previa al despliegue. Comunicarlo |
| Un consumidor queda fuera del helper | Test de arquitectura: grep de `hourConceptBreakdown.(aggregate\|groupBy)` y de sumas de `minutes`. Tests por consumidor con el mismo fixture |
| Cambia la semántica de `PUT minutes = 0` (contrato público) | El único cliente es el frontend propio. Desplegar primero el backend. Documentarlo en `BACKEND_API_CONTRACTS.md`. Un rollback del backend solo degrada (el 0 vuelve a borrar) |
| Teclado móvil sin ":" con `inputMode="numeric"` en iOS | D9. Validarlo en un iPhone o tablet real. Los campos de Novedades ya en HH:mm podrían tener hoy este mismo problema (sin verificar) |
| `createFromWorkShift` y la reconciliación pueden pisar correcciones manuales (preexistente) | F4, con tests de integración PostgreSQL |
| WITHIN_BASE: MANUAL sin intervalo junto a AUTOMATIC de otro concepto | Limitación ya documentada (§5 del modelo); no empeora |
| Rendimiento de `summary` y dashboard con `groupBy` | Medir con el fixture de presupuesto de `PERFORMANCE_STANDARDS.md` |
| Concurrencia entre el guardado manual y Motor B | La precedencia es de lectura, sin dependencia de orden. Test de intercalado |

---

## 11. Plan por fases y commits

Revisión R0–R3: el cambio toca la contabilidad que alimenta la liquidación y contratos públicos, así que es **R2**. El cupo de Codex es de 3 `/codex:review` por fase; el usuario decide si se corren.

| Fase | Contenido | Commit(s) |
|---|---|---|
| **F0** | Esta auditoría | — |
| **F1** | Especificación: ADR `docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md`. Enmiendas a `WORKED_TIME_ACCOUNTING_MODEL.md` §3/§5/§7/§8, `MANUAL_HOURS_VS_CLOCK_PUNCH.md` §11 y `HORAS_ESPECIALES_8F.md` (alias). Contratos en `BACKEND_API_CONTRACTS.md` | `docs(hours): specify manual breakdown precedence and duration input contract` |
| **F2** | Backend, precedencia: el helper, `accountEmployeePeriods`, la grilla, `summary`, `dashboard` y la validación WITHIN_BASE, con tests | `fix(hours): manual concept corrections replace automatic minutes` |
| **F3** | Backend, cero explícito, revocación y evidencia: PUT 0, DELETE, auditoría con before, lock persona+día, `manualByDay`/`automaticByDay`, cachés | `feat(hours): explicit zero and revocable manual concept corrections` |
| **F4** | Backend, Horas base: alias de `actualMinutes`, lock en `update`, guard en `createFromWorkShift`, exclusión de filas manuales en 15M.4, `minutes` en `/time-entries`, con tests unitarios y de integración PostgreSQL. Recomendar `/codex:review` | `fix(time-entries): keep manual base hours authoritative across merges and repairs` |
| **F5** | Frontend: `duration.ts` y `DurationInput.tsx`, con tests unitarios y de accesibilidad | `feat(frontend): shared HH:MM duration input` |
| **F6** | Frontend, adopción: Carga de horas (base y concepto), Corregir horas, Cobertura, Tipo de novedad, Novedad (duración), Regímenes y lo que se decida en D10. Precarga con el valor efectivo, evidencia automática y "Volver al cálculo automático" | `feat(hours): enter durations as HH:MM across the admin app` y `feat(hours): show automatic evidence and revoke manual corrections` |
| **F7** | Consumidores y regresión transversal: cierre, export, Finnegans (sin cambio esperado), cobertura, francos, feriados, rotaciones y Planta. QA visual con Playwright en 1366, 1440, 1920, tablet y 390, más un dispositivo real. Recomendar `/codex:review` | Correcciones, si aparecen |
| **F8** | Validación completa (typecheck, test, build ×3 y el gate de migraciones del CI sin cambios) y documentación final | `docs(hours): record validation of manual precedence and duration input` |
| **F9** | Integración: push y PR hacia la rama que defina D1. **Requiere autorización** | — |

---

## 12. Matriz de pruebas

**Precedencia (unitarios WTA; servicio de empleados con repositorio mockeado; integración PostgreSQL):**
- Automática 16 + manual 540 → 540. Automática 180 + manual 556 → 556.
- Manual 497 sobre una manual previa → 497 (reemplaza; una sola fila).
- Manual 0 explícita → 0 efectiva y la fila persiste.
- Sin carga → automático. Revocación → automático. Revocación repetida → sin cambios ni auditoría nueva.
- Sereno manual no afecta Guardia ni Transporte; otra fecha no se ve afectada.
- WITHIN_BASE: base 12:00 y Sereno 9:00 → residual 3:00, total 12:00. Con 9:16 → 2:44.
- ADDITIVE: base 8:00, automática 1:00 y manual 2:00 → total 10:00.
- Varias jornadas automáticas el mismo día sin manual → acumulan 4:00 + 5:00 = 9:00.
- Estados: manual RECHAZADA → automático (D2); AUTOMATIC BORRADOR desplazada.
- Validación WITHIN_BASE: 9:00 con automática 0:16 y base 12:00 → aceptada (hoy no hay test de este caso).
- Evidencia: filas AUTOMATIC, `TimeSegment`, `WorkShift`, fichadas y alertas intactas.
- Motor B regenera después de la manual → el efectivo sigue siendo la manual.
- Fichada posterior el mismo día → el automático crece y el efectivo sigue siendo la manual.
- Intercalado de guardado manual y `replaceAutomatic` → mismo resultado en cualquier orden.
- Cruce de medianoche y de mes: claves por `dateKey`; la manual de un día no afecta el siguiente.
- Período protegido → `PERIOD_CLOSED` en PUT y en DELETE.
- Regresión del 378 con datos sintéticos: jornada nocturna de 16 min + segunda jornada vencida + base 12:00 + Sereno 9:00 → efectivo 9:00, una sola fila de base y sin bloqueo de `ensureNoDuplicate`.
- Consistencia entre consumidores: un mismo fixture produce los mismos valores en time-grid, period-employees, byEmployee, export, summary, dashboard y snapshot.

**Horas base:**
- `update` sincroniza `actualMinutes`.
- `createFromWorkShift` sobre una fila ADMIN no pierde la corrección (D7).
- La reconciliación 15M.4 ignora las filas ADMIN y las manuales en 0.
- `minutes` en `/time-entries`: 497 → `hours` 8,28 → lectura de 497.

**Duración (frontend):**
- 8 → 480; 8:17 → 497; 08:17 → 497; 8:30 → 510; 9:16 → 556; 0:15 → 15; 0:00 → 0; 12:00 → 720; 24:00 con máximo 1440 → 1440.
- Vacío → `empty`, distinto de 0.
- 8:60, 8:75, -1, 8.17, 8,17, "abc" y valores por encima del límite → `invalid` con mensaje.
- Normalización al perder el foco; edición de un valor persistido (497 → "08:17").
- Integración con los formularios de cada pantalla, con teclado y lector de pantalla (`aria-invalid`).
- Ida y vuelta sin pérdida: entrada → payload → backend → lectura.

**Regresión:**
- Suites completas de backend, frontend y fichador.
- Integraciones de fichador, conflicto manual, missing-exit, rotaciones, francos y feriados.
- Typecheck, lint y build ×3.
- QA visual.
- Bases desechables solamente (`clock_it_*` / local), nunca compartidas.

### Criterios de aceptación

Los del pedido (§14). Además:
- Un único helper de precedencia, sin fórmulas en los consumidores.
- Cero minutos perdidos en la ida y vuelta.
- Ninguna escritura automática sobre filas manuales.

---

## 13. Archivos por fase

| Fase | Archivos |
|---|---|
| F1 | `docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md` (nuevo), `WORKED_TIME_ACCOUNTING_MODEL.md`, `MANUAL_HOURS_VS_CLOCK_PUNCH.md`, `HORAS_ESPECIALES_8F.md`, `HUMAN_DURATION_FORMAT_15M5.md`, `docs/BACKEND_API_CONTRACTS.md` |
| F2 | `backend/src/modules/time-entries/workedTimeAccounting.ts` (+ `.test.ts`), `employees/employees.service.ts`, `employees/employees.repository.ts`, `time-entries/timeEntries.repository.ts` (`summary`), `dashboard/dashboard.repository.ts`, tests de los servicios correspondientes |
| F3 | `employees/employees.repository.ts`, `employees.service.ts`, `employees.controller.ts`, `employees.routes.ts`, `employees.schemas.ts`, `shared/cache/workedTimeReadCaches.ts` (si hace falta), tests e integración |
| F4 | `time-entries/timeEntries.repository.ts`, `timeEntries.service.ts`, `timeEntries.schemas.ts`, `manualHoursConflict.ts` (reutilizado), `normalHoursReconciliation.ts` / `.repository.ts` / `.service.ts`, tests e integración PostgreSQL |
| F5 | `frontend/src/utils/duration.ts` (nuevo) + test, `utils/hours.ts`, `components/ui/DurationInput.tsx` (nuevo) + test |
| F6 | `pages/EmployeeHoursPage.tsx`, `components/attendance/MissingExitHoursModal.tsx`, `utils/hoursSave.ts`, `utils/employeeHoursGrid.ts`, `services/api/employeeApiService.ts`, `services/api/timeEntryApiService.ts`, `components/hours/NoveltyCoverage.tsx`, `components/novelty-types/NoveltyTypeCoverageFields.tsx`, `components/novelties/NoveltyLoadFields.tsx`, `utils/noveltyLoad.ts`, `pages/WorkRegimesPage.tsx`, `services/api/workRegimeApiService.ts`, `components/employees/EmployeeWorkRegimePanel.tsx`, `components/attendance/WorkShiftSegmentsPanel.tsx` (etiquetas), `components/shifts/ShiftTemplateFormFields.tsx` (según D10), tests |
| F7–F8 | Tests y documentación |

---

## 14. Rollback

- **Sin migraciones,** así que el rollback es de código: revertir el merge del PR (merge commit) en la rama de integración y volver a desplegar.
- **Datos escritos con la versión nueva:**
  - Las MANUAL con 0 minutos suman 0 en el código anterior: son inocuas.
  - Las revocaciones ya borraron la fila, igual que el PUT 0 anterior.
  - `actualMinutes` alineado es compatible con el código anterior.
- **Orden de despliegue:** primero el backend (acepta `minutes`, DELETE y PUT 0), después el frontend. Revertir el backend con el frontend nuevo degrada el cero explícito a borrado y deja el DELETE en 404; el frontend lo muestra como error.
- El dry-run del §9 se guarda antes del despliegue, como evidencia de los valores previos por clave.

---

## 15. Decisiones pendientes

| # | Decisión | Recomendación |
|---|---|---|
| D1 | Rama base y destino del PR | Partir de `origin/development` (`b014bc0`, como indica `GIT_WORKFLOW.md`). Confirmar si el PR va a `development` o a `pre-development` (práctica de PR #45 y #47) |
| D2 | ¿Una MANUAL en estado distinto de APROBADO (legados EN_REVISION/BORRADOR) desplaza a la automática? | Sí, en cada consumidor que la cuenta: la precedencia se aplica después de su filtro de estado. Una RECHAZADA no desplaza |
| D3 | PUT 0 = cero explícito; revocación por DELETE; campo vacío = sin cambio | Sí |
| D4 | Dry-run de coexistencias (y de compensaciones) en producción antes de desplegar | Sí, de solo lectura, con autorización aparte |
| D5 | Agregar `minutes` a `/time-entries` (manteniendo `hours`) | Sí |
| D6 | `actualMinutes` como alias (sincronizar en adelante) y alineación histórica | Sincronizar en adelante. La alineación histórica es opcional y requiere autorización |
| D7 | `createFromWorkShift` sobre una fecha con horas manuales | Mismo criterio que la salida del fichador: registrar la jornada y retenerla en revisión (`ShiftAlert`). Alternativa: 409 |
| D8 | La reconciliación 15M.4 excluye las filas manuales y ADMIN | Sí |
| D9 | Teclado móvil para HH:MM | Un campo de texto con `inputMode="text"`, para tener ":", validado en un dispositivo real. Alternativa: campos separados de h y min |
| D10 | Alcance de la adopción | Sí: Carga de horas, Corregir horas, Cobertura, Tipo de novedad, Novedad (duración) y Regímenes. Plantilla de turno (mín./máx. informativo, alerta de olvido, límite absoluto): recomendado. Márgenes de 0–180 min: no. Horas informativas de novedad (decimal → Finnegans): confirmar formato antes de cambiarlas |
| D11 | Mostrar la evidencia automática en la celda o en el detalle de la grilla | Sí, en el popover y en el modal; no en la celda |
| D12 | Períodos CERRADO | Sin cambios: se corrigen reabriendo. Los snapshots protegidos no se reconstruyen |
| D13 | Comentarios desactualizados (RRHH "con motivo" en el período cerrado; desglose "EN_REVISION") | Alinear los comentarios con el código vigente (simplificación operativa), sin cambiar el comportamiento |

## 16. Ajuste definitivo (2026-12-14): punto de corte y acumulación de jornadas nuevas

Revisión de la auditoría de esta rama: la retención de D7 (`608c1f9`) frenaba una segunda jornada legítima cuando la única razón era una corrección previa, y la precedencia "la manual reemplaza a todo lo automático de la clave" perdía jornadas registradas después de corregir. Regla definitiva del negocio, implementada en esta rama (detalle en [`MANUAL_BREAKDOWN_PRECEDENCE.md`](../decisions/MANUAL_BREAKDOWN_PRECEDENCE.md) §1–§4):

- Jornada del fichador y jornada cargada a mano **acumulan**.
- Una corrección manual del total de una fecha y concepto **fija el valor acumulado hasta ese momento**; las jornadas registradas después se siguen sumando. No bloquea ni alerta por sí sola.
- Se distingue por operación, no por rol ni por `source ADMIN`. Permisos, roles, alcances, aprobaciones y períodos cerrados no cambian.

| Decisión | Resolución |
|---|---|
| D7 (reemplaza la anterior) | Se quita la retención cuando la única razón es una corrección previa. La retención con alerta queda solo para Horas base fijadas por una persona antes de esta regla (sin punto de corte). |
| D14 | Identidad del corte: `WorkShift.id` (no fecha, minutos, `updatedAt` ni `source`). Tablas `ManualHoursCorrection` y `ManualHoursCorrectionShift`, columna `TimeEntry.accumulationTrackedAt`; migración aditiva sin backfill. |
| D15 | Jornada abierta al corregir: queda contemplada (evita duplicar una salida olvidada). Jornada registrada después, aunque sea anterior en el reloj: acumula. |
| D16 | Correcciones de concepto anteriores a la migración: siguen desplazando a todas las automáticas de su clave (conservador). La auditoría de solo lectura lista las ambiguas; repararlas requiere autorización aparte. |
| D17 | 15M.4: esperado = corrección + jornadas no contempladas; omite filas históricas y días corregidos con más de una fila. |
| D13 | Hecho: comentario de `update()` (período protegido) y contrato de desgloses en período cerrado alineados con `explicitCorrection: false`. |

Consecuencia a validar con el negocio: una carga anticipada de Horas base (cargada antes de que la persona fiche ese día) ahora acumula con la fichada posterior; antes la fichada quedaba en revisión.

## 17. Hallazgos pendientes al cierre de la etapa

La última auditoría de Codex revisó el estado hasta `2eecbe7`. Los cinco hallazgos quedan abiertos para una etapa posterior. El CI de integración verifica las suites existentes.

| Prioridad | Hallazgo pendiente | Caso de regresión para la próxima etapa |
|---|---|---|
| P1 | **Una revisión anterior puede volver a sumar una jornada contemplada.** En `manualHoursConflict.service.ts`, el guard de `USE_CLOCK` busca el seguimiento en la fila clasificada como manual. Una fichada posterior puede cambiar su `source` y el guard deja de ver el corte vigente. | Alerta histórica → corregir base → acumular otra fichada del mismo día → intentar «Usar fichada» para la alerta anterior. La jornada contemplada debe seguir computando una sola vez aunque cambie el origen de la fila. |
| P1 | **La primera acumulación puede partir de minutos históricos desactualizados.** «Mantener» registra el corte con `totalMinutes`, pero la acumulación posterior puede partir del `actualMinutes` anterior. | Fila histórica con 420 minutos vigentes y 480 en `actualMinutes` → «Mantener» → jornada de 60 minutos. El total esperado es 480. |
| P1 | **Puede faltar el cálculo automático de una jornada cargada a mano.** En `employees.repository.ts`, la comprobación de Motor B usa jobs `EXIT` del fichador. Un alta manual ya confirmada puede entrar en la revisión de la grilla antes de que se publiquen sus desgloses. | Pausar el alta entre el commit de la jornada y la sincronización del Motor B. Una corrección `BOTH` debe evitar absorber los minutos aún pendientes. |
| P1 | **El modal de falta de salida omite la revisión del concepto.** `MissingExitHoursModal.tsx` guarda sin `expectedMinutes` ni `expectedRevision`. | Abrir con 60 minutos, registrar otra jornada que suma 30 y guardar desde el modal. Debe rechazarse el guardado obsoleto y pedirse una relectura tras el 409. |
| P2 | **Revocar un concepto puede contar desgloses excluidos por franco al validar.** La proyección de `WITHIN_BASE` en `employees.repository.ts` debe aplicar la exclusión de francos que usa la grilla. | En franco, con 120 minutos de base reconocida, corrección a cero y 240 minutos automáticos excluidos, la revocación debe permitirse. |
