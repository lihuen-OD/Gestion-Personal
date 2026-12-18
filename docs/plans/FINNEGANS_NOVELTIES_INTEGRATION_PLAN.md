# Integración de novedades con Finnegans (FN): auditoría y plan (FN1)

**Estado:** FN1 aprobada con ajustes (2026-12-18, §7). FN2 implementada y validada en PostgreSQL local aislado, sin commit (§11). Sin cambios en Neon. FN3 no iniciada.
**Rama:** `feat/finnegans-novelties-integration`, worktree `~/worktrees/Gestion-Personal/finnegans-novelties`, creada desde `origin/pre-development` (`696f61f`, PR #68).
**Nivel de revisión de la fase:** FN1 es R0 (documentación). FN2–FN5 son **R2** (formato contractual con un sistema externo, esquema, snapshot histórico).

---

## 0. Resumen

El módulo `finnegans-export` ya existe y resuelve casi todo lo difícil: candidatas, readiness, gate de cierre `CERRADO`, configuración congelada en el snapshot del cierre, historial versionado, hash, diff, idempotencia, motivo de reexportación y auditoría. **Lo que falta es el formato de salida**, más dos ajustes de configuración:

1. Archivo `.xls` BIFF8 auténtico con 9 columnas (hoy `.xlsx` con 7).
2. Valor 1 fijo en cero (hoy sólo `HOURS` / `DAYS` / `UNIT`).
3. Fecha de aplicación elegible, por defecto el último día del mes (hoy `fromDate` o el inicio de la porción mensual).
4. `DESCRIPCION` y `DATOADICIONAL` (hoy no existen).

No hace falta un módulo nuevo ni una tabla de catálogo nueva. Ver §4.

---

## 1. Diagnóstico del estado actual

### 1.1 Configuración (`NoveltyType`)

| Campo | Uso actual |
|---|---|
| `exportsToFinnegans` | Habilita la exportación. Default `false`. |
| `finnegansCode` / `finnegansName` | Código y nombre Finnegans, columnas planas desde 15L.6 (reemplazaron `FinnegansNoveltyLink`). **Sin índice único**: varios tipos ya pueden compartir código. |
| `finnegansValueUnit` | `HOURS` / `DAYS` / `UNIT` / `null`. Decide Valor 1, sin fallback entre cantidades (15L.3A). |
| `finnegansRequiresValidity` | Si `true`, se informan Fecha desde/hasta; sin `toDate` la fila se bloquea. |

- `noveltyTypes.service.ts::assertFinnegansConfigCoherent` exige código, nombre y unidad cuando `exportsToFinnegans = true`, y prohíbe `allowsHours + DAYS`.
- Alta y edición: `POST`/`PATCH /api/novelty-types`, rol `adminRoles = [NIVEL_1_RRHH]`. Cada cambio queda en `AuditLog` (`entity: NoveltyType`).
- UI: `frontend/src/components/novelty-types/NoveltyTypeIntegrationFields.tsx` (código, nombre, unidad, vigencia).
- **Neon production (consulta de solo lectura hecha por el usuario, 2026-12-18):** 23 tipos activos; 19 con `finnegansName`; ninguno con `finnegansCode` ni `finnegansValueUnit`; todos con `exportsToFinnegans = false` y `finnegansRequiresValidity = false`. Exclusivamente internos (no se exportan): 020 Llegada tarde, 021 Retiro anticipado, 022 Vacaciones agrarios, 023 Vacaciones administrativas. Ninguna configuración se modifica ni se habilita automáticamente.

### 1.2 Novedades, aprobación y cobertura

- Desde la simplificación operativa (`6be86a1`), una novedad queda `APROBADO` al guardarse. El export toma sólo `status = APROBADO`.
- `Novelty.observation` (≤ 800 caracteres) es el único texto libre; sería la fuente de `DESCRIPCION`.
- Motor de cobertura (`NOVELTY_COVERAGE_ENGINE.md` §16): los tipos con `coverageMode ≠ NONE` exportan horas desde `NoveltyDayCoverage`; un día `REVIEW_REQUIRED` bloquea la exportación definitiva.

### 1.3 Cierres mensuales y snapshots

- `shared/monthlyClosure/closureLock.ts`: la exportación definitiva exige cierre `CERRADO` sólo de los legajos con alguna fila candidata.
- `closureSnapshot.ts` congela en cada cierre la configuración Finnegans de cada tipo (`FINNEGANS_CONFIG_V1`: nombre, estado, exporta, código, unidad, vigencia, cobertura). `finnegansExport.service.ts::withPeriodFinnegansConfig` la usa en vez de la vigente. **Consecuencia:** un cambio de configuración no altera un período ya cerrado; para que aplique hay que reabrir y volver a cerrar. Esto protege los cierres históricos y es el mecanismo que hay que respetar.
- La reapertura de un cierre ya consulta los `FinnegansExportBatch` del legajo y pide confirmación (`workforce.service.ts:504` y `:598`).

### 1.4 Generación actual

| Capa | Archivo | Qué hace |
|---|---|---|
| Selección | `finnegansExport.repository.ts::buildWhere` | `APROBADO`, `fromDate` en el mes, o rango iniciado antes que llega al mes (sólo se conserva si el tipo tiene cobertura). |
| Filas | `finnegansExport.rows.ts` | Una fila por novedad y período. Legajo = `legajoFinnegans ?? legajo`. Centro de costo vacío. |
| Readiness | `finnegansExport.readiness.ts` | Motivos de bloqueo y estado por fila. |
| Definitivo | `finnegansExport.service.ts::exportDefinitive` | Idempotencia → motivo de reexportación → dataset → 409 si algo no está listo → batch + items + `AuditLog`. |
| Archivo | `frontend/src/pages/FinnegansExportPage.tsx::exportFinnegansExcel` | **El archivo se arma en el navegador** con SheetJS (`xlsx` 0.18.5), sólo con las filas que devolvió el POST definitivo. Escribe `.xlsx`. |
| CSV | `finnegansExport.service.ts::toCsv` | Existe, pero el frontend sólo pide `XLSX`. |

### 1.5 Historial, versiones y duplicados

- `FinnegansExportBatch` (período, versión correlativa, formato, hash SHA-256 de las 7 columnas, motivo, `idempotencyKey` única, autor) + `FinnegansExportBatchItem` (snapshot de cada fila; sobrevive al borrado de la novedad).
- Reexportar exige motivo (backend). El mismo `idempotencyKey` devuelve el mismo batch. La preview informa si hay cambios respecto del último batch (`sameAsCurrent`).
- **No existe protección contra que Finnegans importe dos veces el mismo archivo.** El sistema registra lo que exportó, no lo que Finnegans importó.

### 1.6 Permisos

Exportar, previsualizar e historial: `NIVEL_1_RRHH`. Configurar tipos: `NIVEL_1_RRHH`. N2/N3 no ven el módulo. No hace falta cambiar permisos.

### 1.7 Novedades que atraviesan meses (comportamiento actual)

| Tipo | Período | Fechas exportadas | Valor 1 |
|---|---|---|---|
| Sin cobertura (`NONE`) | Una sola vez, en el mes de `fromDate` (15L.3B.1) | Rango real completo | Cantidad completa |
| Con cobertura | Una fila por cada mes que toca | Porción del mes (Fecha aplicación = inicio de la porción) | Horas o días de la porción |
| Abierta (`toDate = null`) | Una vez (sin cobertura) o cada mes (con cobertura) | Fecha hasta vacía; bloquea si el tipo exige vigencia | — |

Las dos reglas conviven y son inconsistentes entre sí. Con Valor 1 = 0, la de cobertura produciría varias filas en cero de una misma novedad. Ver D4.

### 1.8 Legajos con ceros iniciales

`Employee.legajo` y `legajoFinnegans` son `String`; el backend nunca los convierte a número. El frontend fuerza la celda A como texto (`t: "s", z: "@"`). Se conserva igual en XLS (verificado, §1.9).

### 1.9 Dependencias para XLS auténtico (verificado)

- Backend: `exceljs` 4.4.0 **no escribe XLS** (sólo XLSX/CSV).
- Frontend: `xlsx` (SheetJS) 0.18.5 **sí escribe BIFF8**. Prueba en el scratchpad con 9 columnas, `bookType: "biff8"`: firma `D0CF11E0A1B11AE1` (contenedor OLE, `file`: *CDFV2 Microsoft Excel*), `00123` releído como texto, `0` como número, `ñ áé` intactos.
- Riesgo conocido: la versión de npm de SheetJS 0.18.5 está congelada y tiene CVE de **lectura** (prototype pollution y ReDoS). El frontend sólo escribe: ningún `XLSX.read` en `frontend/src`. No se propone cambiar la dependencia en FN.

---

## 2. Funcionalidades reutilizables

| Existente | Se reutiliza para |
|---|---|
| Catálogo de Tipos de Novedad + `AuditLog` | Catálogo configurable de códigos (código, nombre, unidad, vigencia). Ya admite código compartido. |
| `withPeriodFinnegansConfig` + snapshot `FINNEGANS_CONFIG_V1` | Que la configuración nueva no altere cierres ya cerrados. |
| Readiness y estados por fila | Bloqueos; sólo se agrega el caso "valor fijo cero, sin cantidad". |
| Gate de cierre `CERRADO` | Sin cambios. |
| Batch, items, hash, diff, idempotencia, motivo | Historial de las exportaciones XLS. Se agregan columnas, no un sistema nuevo. |
| Preview `GET` / definitivo `POST` | Mismos endpoints; parámetros nuevos opcionales. |
| `exportFinnegansExcel` (SheetJS en el navegador) | Generación del XLS, cambiando `bookType`, encabezados y columnas. |
| Modal de reexportación y confirmación al reabrir un cierre | Advertencia de duplicados en Finnegans. |

---

## 3. Diferencias respecto del formato oficial

| Oficial | Actual | Cambio |
|---|---|---|
| `.xls` BIFF8 | `.xlsx` | `bookType: "biff8"`, extensión `.xls` |
| `LEGAJO` | `Legajo` | Encabezado |
| `NOVEDAD` | `Novedad` | Encabezado |
| `CENTROCOSTO` | `Centro de costo` (vacío) | Encabezado |
| `VALOR1` | `Valor 1` (horas/días/1) | Encabezado + modo **cero fijo** |
| `DATOADICIONAL` | — | Columna nueva, vacía |
| `FECHAAPLICACION` | `Fecha Aplicacion` = `fromDate` o inicio de porción | Encabezado + fecha elegida por RRHH (default último día del mes) |
| `FECHADESDE` / `FECHAHASTA` | Sólo si el tipo exige vigencia | Encabezado; ver D5 |
| `DESCRIPCION` | — | Columna nueva: `observation` o vacía (D6) |

Sin confirmar con Finnegans: si las fechas deben ir como texto `dd/mm/aaaa` o como fecha de Excel, si `VALOR1` debe ser número o texto, y largo máximo de `DESCRIPCION`. La hoja es `Sheet0` (plantilla oficial). Ver D2.

---

## 4. Propuesta de arquitectura y configuración

**Principio:** extender el módulo `finnegans-export` y el catálogo de Tipos de Novedad. Sin módulo, endpoint ni pantalla nuevos.

### 4.1 Catálogo de códigos: sin tabla nueva (recomendado)

Las equivalencias viven en `NoveltyType` (código, nombre, unidad, vigencia), editables por RRHH, auditadas y congeladas en los cierres. Ya admiten un código compartido por varios tipos. Una tabla `FinnegansNoveltyCode` volvería a crear el `FinnegansNoveltyLink` que 15L.6 eliminó, con migración de datos y un segundo lugar de edición.

Se agrega sólo una **ayuda de consistencia** en el catálogo: mostrar qué otros tipos usan el mismo código y advertir si el `finnegansName` difiere entre ellos. Alternativa: D1.

### 4.2 Valor 1 fijo en cero

Nuevo valor `FIXED_ZERO` en `FinnegansValueUnit`. `HOURS`, `DAYS` y `UNIT` no cambian.

- Valor 1 = `0`; no exige cantidad ni cobertura calculada.
- Un día de cobertura en revisión sigue bloqueando (integridad, igual que hoy).
- Con cobertura, la fila se emite aunque los minutos sean 0 (hoy `HOURS` con 0 min no genera fila).
- RRHH lo elige por tipo. **Ninguna migración lo asigna.**

### 4.3 Formato del archivo

- Nuevo valor `XLS` en `FinnegansExportFormat`. `XLSX` y `CSV` quedan en el enum para leer el historial existente.
- Nuevo diseño de filas de 9 columnas. El batch guarda `layout` (`LEGACY_V1` para lo existente, `FINNEGANS_IMPORT_V1` para lo nuevo) para que historial, diff y hash sepan qué comparar.
- El hash del layout nuevo incluye las 9 columnas. Los batches viejos conservan su hash; la primera exportación XLS de un período ya exportado en XLSX siempre se verá "con cambios", y el modal lo explicará.
- El archivo se sigue armando en el frontend con SheetJS, sólo con las filas del POST definitivo. Nombre: `finnegans_novedades_AAAA-MM.xls`.

### 4.4 Fecha de aplicación

- `POST .../novelties/export` acepta `applicationDate` (`AAAA-MM-DD`) opcional; si falta, el backend usa el último día del período (`argentinaTime.ts`, no cálculo propio).
- Se guarda en el batch (`applicationDate @db.Date`) y entra en el hash.
- La preview acepta el mismo parámetro para mostrar la fecha efectiva.
- Validación de rango: ver D3.

### 4.5 Descripción y dato adicional

- `DATOADICIONAL` y `CENTROCOSTO`: vacíos.
- `DESCRIPCION`: nuevo `NoveltyType.finnegansIncludeDescription` (default `false`). Si está activo, se exporta `observation` recortada al largo que defina Finnegans. Opt-in porque la observación de Enfermedad o Accidente puede contener datos de salud (ver D6).

### 4.6 Snapshot del cierre

`FrozenFinnegansNoveltyType` incorpora `finnegansIncludeDescription` como opcional. Si el campo falta en un snapshot viejo se lee `false`, y su unidad nunca es `FIXED_ZERO`. Un período ya cerrado se exporta igual que hoy hasta que RRHH lo reabra y lo vuelva a cerrar. No hace falta `FINNEGANS_CONFIG_V2`.

### 4.7 Duplicados en Finnegans

Mientras no se confirme cómo reacciona Finnegans:

- Se mantiene la reexportación completa del período con motivo obligatorio.
- El modal advierte que importar de nuevo puede duplicar novedades en Finnegans y muestra la versión y la fecha de la última exportación.
- La preview marca filas idénticas o superpuestas y la exportación exige confirmación explícita (D7, aprobada).
- No se implementa exportación incremental hasta conocer el comportamiento real.

---

## 5. Cambios necesarios

### 5.1 Base de datos (una migración aditiva, FN2)

| Cambio | Datos existentes |
|---|---|
| `FinnegansValueUnit` + `FIXED_ZERO` | Sin cambios |
| `FinnegansExportFormat` + `XLS` | Sin cambios |
| `NoveltyType.finnegansIncludeDescription Boolean @default(false)` | Todos `false` |
| `FinnegansExportBatch.layout` enum, default `LEGACY_V1` (ver §11.1) | Batches viejos = `LEGACY_V1` |
| `FinnegansExportBatch.applicationDate DateTime? @db.Date` | `NULL` en los viejos |
| `FinnegansExportBatchItem.additionalData`, `.description String @default("")` | `""` en los viejos |

- Sin `UPDATE` de datos, sin tocar `exportsToFinnegans` ni códigos, sin tocar `MonthlyTimeClosure`.
- `ALTER TYPE ... ADD VALUE` no puede usarse en la misma transacción que lo agrega (trampa conocida de enums): la migración no usa los valores nuevos.
- Validación local con el gate de CI (historial completo sobre base limpia, diff vacío). **Aplicar en Neon requiere autorización aparte.**

### 5.2 Backend

- `finnegansExport.rows.ts`: rama `FIXED_ZERO`, fecha de aplicación recibida, `description`/`additionalData`, regla de meses cruzados según D4.
- `finnegansExport.readiness.ts`: `FIXED_ZERO` no exige cantidad.
- `finnegansExport.schemas.ts`: `format` admite `XLS`; `applicationDate` opcional en GET y POST.
- `finnegansExport.service.ts` / `.hash.ts` / `.diff.ts` / `.batch.repository.ts`: layout, fecha y columnas nuevas.
- `noveltyTypes.schemas.ts` / `.service.ts`: `FIXED_ZERO` (sin chocar con `allowsHours`), `finnegansIncludeDescription`.
- `closureSnapshot.ts`: congelar el campo nuevo, lectura tolerante.
- No se tocan `time-entries`, `novelties` (servicio), cobertura, fichadas, asistencia, turnos ni rotaciones.

### 5.3 Frontend

- `NoveltyTypeIntegrationFields.tsx` y labels: opción "Valor fijo 0", casilla "Exportar la observación como descripción", aviso de código compartido.
- `FinnegansExportPage.tsx`: selector de fecha de aplicación (default último día), preview con las 9 columnas, botón "Exportar XLS Finnegans", `bookType: "biff8"`, aviso de duplicados en el modal.
- `finnegansExportApiService.ts`: tipos y parámetros nuevos.
- Seguir `.claude/rules/frontend-ui.md` y el design system.

### 5.4 Documentación

`docs/NOVEDADES_HORAS_FINNEGANS.md` (tabla de columnas; además corrige que el gate exige `CERRADO`, no `APROBADO`), `docs/BACKEND_API_CONTRACTS.md` (contrato del export y de tipos), ADR `docs/decisions/FINNEGANS_NOVELTIES_IMPORT_FORMAT_FN.md` con las decisiones D1–D8.

---

## 6. Riesgos

| Riesgo | Mitigación |
|---|---|
| Finnegans rechaza el archivo por tipo de celda, hoja o encabezados | Plantilla oficial `archivo.xls` (hoja `Sheet0`); importación controlada antes de usarlo en producción (criterio de aceptación). |
| Importación duplicada en Finnegans | §4.7; confirmar comportamiento en un entorno de prueba de Finnegans. |
| Cambio de configuración altera un período cerrado | Ya mitigado por el snapshot; tests de regresión con snapshot V1 sin campos nuevos. |
| Regresión en `HOURS`/`DAYS`/`UNIT` | Ramas separadas; los tests actuales de `rows`, `readiness` y `service` deben pasar sin cambios. |
| Datos de salud en `DESCRIPCION` | Opt-in por tipo (D6). |
| Migración de enum | Aditiva, validada en base limpia; aplicación en Neon con autorización y respaldo. |
| SheetJS 0.18.5 sin mantenimiento en npm | Uso de solo escritura; registrar como deuda. |
| Hash y "con cambios" al pasar de 7 a 9 columnas | `layout` en el batch y mensaje explícito. |
| Doc desactualizada (`APROBADO` vs `CERRADO`) | Se corrige en FN5. |

---

## 7. Decisiones (revisión de FN1, 2026-12-18)

| # | Decisión aprobada |
|---|---|
| D1 | Reutilizar el catálogo de Tipos de Novedad. Sin tabla independiente de códigos. |
| D2 | Plantilla oficial `archivo.xls`, sin filas de ejemplo, hoja **`Sheet0`**. Tipo de celda de fechas y VALOR1, y largo de DESCRIPCION: pendientes de una importación controlada. |
| D3 | Último día del mes por defecto; RRHH puede elegir una fecha del mes seleccionado o del siguiente. |
| D4 | **Sin regla universal.** Los registros reales tienen rangos divididos por mes y rangos completos que cruzan meses. Estrategia configurable por tipo, preservando el comportamiento histórico (§11.3). |
| D5 | Vigencia configurable por tipo (`finnegansRequiresValidity`, existente). |
| D6 | Descripción opcional por tipo, deshabilitada por defecto. |
| D7 | Advertir filas idénticas o superpuestas y exigir confirmación explícita antes de exportar. Nunca eliminar ni fusionar automáticamente. |
| D8 | Exportaciones nuevas en XLS auténtico. Los formatos históricos (XLSX/CSV) se conservan. |

Las 19 equivalencias (código y unidad) las carga y valida RRHH; el sistema no las asigna.

## 8. Plan por etapas

| Etapa | Alcance | Nivel | Cierre |
|---|---|---|---|
| **FN2** Modelo | Migración aditiva §5.1, tipos Prisma, snapshot tolerante, validación de `NoveltyType`. Sin cambio de salida. | R2 | Gate de migraciones local, typecheck, tests de `novelty-types` y `closureSnapshot`. |
| **FN3** Backend export | Filas de 9 columnas, `FIXED_ZERO`, fecha de aplicación, descripción, layout/hash/diff, D4 y D7. | R2 | Tests de `rows`, `readiness`, `hash`, `diff`, `service`; los existentes sin cambios. `/codex:review` recomendado. |
| **FN4** Frontend | Configuración de tipos, página de export, XLS BIFF8, advertencias. | R1 | Tests de página y utilidades, build, QA visual local. |
| **FN5** Validación y docs | Archivo de prueba importado en Finnegans (entorno de prueba), docs y ADR, carga de equivalencias por RRHH. | R2 | Evidencia de importación + checklist §9. |

Neon, commit, push y PR: con autorización explícita en cada etapa. Cupo Codex de la fase: hasta 3 `/codex:review` (sugeridos en FN2 y FN3).

---

## 9. Estrategia de pruebas y criterios de aceptación

### Pruebas automatizadas

- **Filas:** `FIXED_ZERO` sin cobertura → `0`; con cobertura y 0 minutos → fila con `0`; día en revisión → bloquea; cruce de meses según D4; abierta con y sin vigencia exigida.
- **Regresión:** `HOURS`/`DAYS`/`UNIT` producen exactamente las mismas filas que hoy (fixtures actuales).
- **Fecha de aplicación:** default último día (incluye febrero bisiesto); fuera de rango → 400.
- **Snapshot:** cierre V1 sin campos nuevos → mismo resultado que hoy; cambio de configuración posterior al cierre no altera el período.
- **Hash/diff/idempotencia:** layout nuevo incluye las 9 columnas; misma key → mismo batch; reexportación exige motivo.
- **Código compartido:** dos tipos con el mismo código → dos filas + advertencia.
- **Seguridad:** N2/N3 → 403 en export y configuración.
- **Archivo (frontend):** firma OLE `D0CF11E0`, 9 encabezados en orden exacto, legajo `00123` como texto, una sola hoja `Sheet0`, extensión `.xls`.

### Criterios de aceptación

1. El archivo es XLS auténtico, con las 9 columnas en el orden oficial.
2. Los legajos conservan los ceros iniciales.
3. Un tipo `FIXED_ZERO` exporta `0`; los demás tipos no cambian.
4. La fecha de aplicación por defecto es el último día del mes y RRHH puede cambiarla.
5. `CENTROCOSTO` y `DATOADICIONAL` salen vacíos; `DESCRIPCION`, según la configuración del tipo.
6. Ningún tipo queda habilitado para exportar sin acción de RRHH; Llegada tarde, Retiro anticipado y las dos Vacaciones no se exportan si RRHH no los habilita.
7. Los cierres y batches existentes no cambian.
8. Un archivo generado se importa sin errores en un entorno de prueba de Finnegans.

---

## 10. Rollback

- FN2: migración sólo aditiva; revertirla requiere una migración inversa (no se editan migraciones existentes). Mientras ningún tipo use `FIXED_ZERO` ni exista un batch `XLS`, la reversión no pierde datos.
- FN3/FN4: revert de commits; los batches `XLS` ya creados quedan como historial legible.

---

## 11. FN2 — Modelo y migración (implementado, 2026-12-18)

### 11.1 Cambios en el modelo (`backend/prisma/schema.prisma`)

| Elemento | Cambio | Valor en datos existentes |
|---|---|---|
| `FinnegansValueUnit` | + `FIXED_ZERO` | sin uso |
| `FinnegansExportFormat` | + `XLS` | sin uso |
| `FinnegansExportLayout` (nuevo) | `LEGACY_V1` (7 columnas), `FINNEGANS_IMPORT_V1` (9 columnas) | — |
| `FinnegansPeriodStrategy` (nuevo) | `START_MONTH`, `MONTHLY_SPLIT` | — |
| `NoveltyType.finnegansPeriodStrategy` | nullable; `null` = histórico | `NULL` |
| `NoveltyType.finnegansIncludeDescription` | `Boolean @default(false)` | `false` |
| `FinnegansExportBatch.layout` | `@default(LEGACY_V1)` | `LEGACY_V1` |
| `FinnegansExportBatch.applicationDate` | `DateTime? @db.Date` | `NULL` |
| `FinnegansExportBatchItem.additionalData` / `.description` | `String @default("")` | `""` |
| CHECK `FinnegansExportBatch_layout_application_date_check` | `LEGACY_V1` ⇔ sin fecha; `FINNEGANS_IMPORT_V1` ⇔ con fecha | se cumple |

La coherencia `XLS` ⇔ `FINNEGANS_IMPORT_V1` queda en la aplicación (FN3): un valor recién agregado a un enum no puede usarse en la misma transacción que lo crea.

### 11.2 Migración y rollback

- `backend/prisma/migrations/20261218120000_finnegans_import_format/migration.sql`: sólo `CREATE TYPE`, `ADD VALUE`, `ADD COLUMN` y un `CHECK`. Sin `UPDATE`, sin backfill.
- `backend/prisma/rollbacks/20261218120000_finnegans_import_format.down.sql`: una transacción con lock; **aborta** si algún tipo usa `FIXED_ZERO`, estrategia o descripción, si hay un batch `XLS` / `FINNEGANS_IMPORT_V1` / con fecha, o filas con dato adicional o descripción. Recrea los enums sin los valores nuevos (patrón de `20261124120000`).
- Inventario de conservación: `FINNEGANS_IMPORT_FORMAT_CONFIG` (`--config=fn2` en `scripts/db/migration-inventory.ts`). Se agregó `newColumnDefaults` a `InventoryConfig`: una columna nueva NOT NULL con default se valida contando filas distintas del default (antes sólo se admitían columnas nuevas nulas).

### 11.3 D4 — estrategia configurable entre períodos (evaluación)

`NoveltyType.finnegansPeriodStrategy`:

| Valor | Filas | Fechas desde/hasta | Fecha de aplicación |
|---|---|---|---|
| `null` (todos los tipos hoy) | Histórico: sin cobertura → `START_MONTH`; con cobertura → `MONTHLY_SPLIT` | Igual que hoy | Igual que hoy en `LEGACY_V1`; la elegida en `FINNEGANS_IMPORT_V1` |
| `START_MONTH` | Una, en el mes de `fromDate` | Rango real completo | La elegida (D3) |
| `MONTHLY_SPLIT` | Una por cada mes que toca | Porción del mes | La elegida (D3) |

- El repositorio ya trae ambos casos (`buildWhere`); en FN3 sólo cambia el filtro del servicio (`startsBeforePeriod && coverageMode === "NONE"`) por la estrategia efectiva `finnegansPeriodStrategy ?? (coverageMode === "NONE" ? START_MONTH : MONTHLY_SPLIT)`.
- Combinaciones a validar en el catálogo (FN3, propuesta D9): `MONTHLY_SPLIT` + `HOURS` sin cobertura no tiene fuente de horas por mes → rechazar. `START_MONTH` + cobertura + `HOURS`/`DAYS` necesitaría cobertura de meses posiblemente no cerrados → rechazar. Con `FIXED_ZERO` o `UNIT` todas las combinaciones son válidas.
- Gate de cierre: con `MONTHLY_SPLIT` cada fila exige el cierre de su mes (como hoy); con `START_MONTH`, sólo el del mes de `fromDate` (como hoy para tipos sin cobertura).
- Novedad abierta (`toDate = null`): es de un único día (§12.9 del motor de cobertura); no cruza meses con ninguna estrategia.

### 11.4 Compatibilidad con snapshots, cierres y exportaciones históricas

- `closureSnapshot.ts`: el modelo `FINNEGANS_CONFIG_V1` congela además `finnegansPeriodStrategy` y `finnegansIncludeDescription` en los cierres nuevos. `rebuildClosureSnapshots` ya conserva la configuración congelada, así que un recálculo no altera cierres viejos.
- `frozenFinnegansExtrasOf`: un tipo congelado antes de FN2 (sin esos campos) se lee como `null` / `false`; `finnegansExport.service.ts::withPeriodFinnegansConfig` lo aplica, de modo que un período cerrado nunca toma la configuración vigente del tipo.
- Batches existentes: `LEGACY_V1`, hash, diff e historial sin cambios. La API no produce `XLS` ni acepta `FIXED_ZERO`/los campos nuevos hasta FN3/FN4 (test en `noveltyTypes.schemas.test.ts`); `GET /api/novelty-types` los devuelve como lectura.
- Tipos que admiten `FinnegansValueUnit`: `format` del batch pasó de `"XLSX" | "CSV"` al enum de Prisma (sólo tipos, sin cambio de salida).

### 11.5 Validación

| Verificación | Resultado |
|---|---|
| `npm run typecheck` (backend) | Sin errores |
| `npx vitest run` (backend completo, placeholders de CI) | 272 archivos / 4886 tests verdes; 27 suites de integración omitidas por falta de base |
| Historial completo sobre base limpia (`scripts/ci/migrate-clean-database.ts`, PostgreSQL 18.4 local en cluster temporal propio) | Aplica; `migrate diff` contra `schema.prisma`: "No difference detected" |
| `finnegansImportFormat.migration.integration.test.ts` (nuevo, agregado al CI) | 3/3: conservación por inventario (hash por tabla idéntico, defaults en todas las filas, configuración sin cambios), CHECK y valores nuevos usables, rollback que se niega con datos nuevos y revierte sin ellos |
| Integración de cobertura, recálculo de novedades y francos (usan snapshots de cierre) | 3 archivos / 50 tests verdes |
| Estado final de la base de prueba tras rollback + deploy | Sin deriva, "Database schema is up to date" |

El cluster temporal se detuvo y se eliminó. No se usó Neon.

### 11.6 Documentación corregida

- `docs/NOVEDADES_HORAS_FINNEGANS.md`: el gate exige cierre `CERRADO` (no `APROBADO`); nota sobre el nombre del código de error.
- `docs/BACKEND_API_CONTRACTS.md`: mismo ajuste en la exportación definitiva; campos FN2 de sólo lectura en Tipos de Novedad.
- `backend/src/shared/monthlyClosure/closureLock.ts`: comentario.

### 11.7 Codex Review 1/3 (2026-12-18) — hallazgos corregidos

| Hallazgo | Corrección |
|---|---|
| **P1** El `afterAll` ejecutaba `prisma migrate deploy` aunque `beforeAll` hubiera rechazado la base (Vitest corre `afterAll` igual). | `backend/src/shared/migrationInventory/migrationTestHarness.ts`: todo comando de Prisma CLI de la suite pasa por el harness, que exige las dos verificaciones (URL `localhost`/`clock_it*` y `current_database()` real). La restauración sólo corre si la base se validó **y** el rollback llegó a iniciarse. |
| **P2** El `catch` vacío del `afterAll` ocultaba un error de restauración. | `restore()` propaga el error (la suite falla) y desconecta en `finally`. |

Validación: `migrationTestHarness.test.ts` (15 casos, sin base: URL remota, local de otra base, ausente o conectada a otra base → ningún comando de migración y desconexión igual; error de restauración propagado con desconexión; rollback fallido cuenta como iniciado). Typecheck sin errores. En un cluster PostgreSQL 18 temporal propio: la suite de la migración pasa 3/3 y la base queda "up to date"; apuntada a una base local vacía con otro nombre, falla en la validación y esa base sigue con 0 tablas. Cluster eliminado; sin Neon.

### 11.8 Codex Review 2/3 (2026-12-18) — hallazgos corregidos

| Hallazgo | Corrección |
|---|---|
| **P1** La guarda validaba `hostname`, pero un parámetro como `host=` redirige la conexión de PostgreSQL a otro servidor. | `migrationTestHarness.ts` acepta sólo `postgresql:`/`postgres:`, host loopback (`localhost`, `127.0.0.1`, `[::1]`), base `clock_it*` sin subrutas ni fragmento, y **sólo** parámetros de una lista explícita (`schema`, `connection_limit`, `connect_timeout`, `pool_timeout`); todo otro parámetro (`host`, `hostaddr`, `port`, `dbname`, `service`, `options`, `sslmode`, …) se rechaza antes de abrir ninguna conexión. Además, el servidor conectado debe confirmar la base y una dirección loopback (`inet_server_addr()`; `NULL` = socket local). La conexión de verificación y cada comando de Prisma reciben la misma URL ya validada desde el harness. |
| **P2** El caso de rechazo del rollback dependía de los datos del caso anterior. | El caso prepara y limpia por sí mismo cada dato que debe bloquear la reversión (tipo con `FIXED_ZERO`, con estrategia, con descripción; exportación XLS; fila con descripción) y verifica el rechazo para cada uno. |

Validación: typecheck sin errores; `migrationTestHarness.test.ts` 38 casos (incluye hostname local con `host=`, `hostaddr=`, `port=`, `dbname=`, `service=`, `options=`, `sslmode=`, mayúsculas y combinaciones; servidor no local o sin dirección; URL rechazada sin abrir la conexión; misma URL en conexión y comandos). En un cluster PostgreSQL 18 temporal propio: suite completa 3/3 y base "up to date"; el caso de rechazo del rollback solo (`-t "el rollback se niega"`) en una base nueva, 1/1 y base "up to date"; una URL `localhost/clock_it*?host=db.invalid` falla en la validación y la base apuntada sigue con 0 tablas. Cluster eliminado; sin Neon.

### 11.9 Codex Review 3/3 (2026-12-18) — hallazgo corregido

| Hallazgo | Corrección |
|---|---|
| **P2** La guarda aceptaba cualquier `schema`, pero la suite trunca e inventaría `public`: con `?schema=otro` Prisma operaría en otro esquema. | `isLocalIntegrationDatabaseUrl` sólo acepta `schema` ausente o exactamente `public`, una sola vez; cualquier otro valor (`otro`, vacío, `PUBLIC`, lista) o un `schema` repetido, aunque ambos sean `public`, se rechaza antes de abrir la conexión. |

Validación: typecheck sin errores; `migrationTestHarness.test.ts` 49 casos (incluye los esquemas anteriores y que una URL rechazada no abre conexión ni ejecuta migraciones). En un cluster PostgreSQL 18 temporal propio: suite de la migración con `?schema=public` 3/3 y base "up to date"; `?schema=otro` y `?schema=public&schema=public` fallan en la validación y la base apuntada sigue con 0 tablas en todos sus esquemas. Comprobación puntual sin nueva revisión de Codex (cupo agotado): una clave codificada (`sch%65ma=otro`) se decodifica como `schema` y cae en la misma regla. Cluster eliminado; sin Neon.

### 11.10 Resumen de las revisiones de Codex de FN2 (cupo 3/3 agotado)

| Revisión | Hallazgos | Estado |
|---|---|---|
| 1/3 | P1 `afterAll` migraba aunque la base se rechazara; P2 error de restauración silenciado | Corregidos (§11.7) |
| 2/3 | P1 `host=` y otros parámetros podían redirigir la conexión; P2 caso de rollback dependiente de otro | Corregidos (§11.8) |
| 3/3 | P2 esquema distinto de `public` | Corregido (§11.9), verificado sin cuarta revisión |

Los tres ciclos encontraron problemas sólo en la suite de prueba de la migración (aislamiento de la base de prueba), no en el esquema, la migración, el rollback ni la compatibilidad de snapshots y exportaciones históricas.

## 12. Decisiones de la revisión de FN2 (2026-12-18) y pendientes

| # | Tema | Decisión aprobada |
|---|---|---|
| D9 | Combinaciones estrategia × unidad × cobertura | Las de §11.3: rechazar `MONTHLY_SPLIT` + `HOURS` sin cobertura y `START_MONTH` + cobertura + `HOURS`/`DAYS`. Con `FIXED_ZERO` o `UNIT`, todas válidas. |
| D10 | Registro de la confirmación (D7) | `AuditLog` del export con la cantidad confirmada por categoría; sin columna nueva. |
| D11 | Categorías de advertencia | Tres, por legajo y código Finnegans, de la más leve a la más fuerte: **rango superpuesto** (los rangos se intersecan con fechas distintas), **mismas fechas** (fecha desde y hasta coinciden, con valor o descripción distintos) y **fila idéntica** (todas las columnas exportadas iguales, incluidos valor y descripción). Cada fila se informa en una sola categoría, la más fuerte. Cualquiera exige confirmación explícita antes de exportar; nunca se elimina ni se fusiona nada. |

Pendientes:

| Tema | Propuesta |
|---|---|
| Formato de celdas, `Sheet0`, largo de DESCRIPCION | Importación controlada con un archivo de prueba (FN5). |
| — | Aplicar la migración en Neon development | Autorización aparte, con respaldo e inventario `--config=fn2` antes y después. |
