# Integración de novedades con Finnegans (FN): auditoría y plan (FN1)

**Estado (actualizado 2026-12-23):** FN1–FN4 integradas en `pre-development` (PR #71, más el ajuste de tipos de celda del PR #75) y presentes en `main` desde el merge `078fed4` (PR #78, 2026-12-21). FN5: migraciones aplicadas en Neon Development y primera importación real (§23). Production: estado de las migraciones **no verificado** (§23.3). FN6 en curso (§24): FN6-0 y FN6-1 en el commit local `64c6133`; FN6-2 (migración `selectionHash`) validada en PostgreSQL local, commit local; nada aplicado en Neon.
**Rama:** FN1–FN5 en `feat/finnegans-novelties-integration` (worktree `~/worktrees/Gestion-Personal/finnegans-novelties`, desde `origin/pre-development` `696f61f`, PR #68). FN6 en `feat/finnegans-selective-export` (worktree `~/worktrees/Gestion-Personal/finnegans-selective-export`, desde `origin/pre-development` `0d6fa0a`).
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

- `closureSnapshot.ts`: el modelo `FINNEGANS_CONFIG_V1` congela además `finnegansPeriodStrategy` y `finnegansIncludeDescription` en los cierres nuevos. `rebuildClosureSnapshots` ya conserva la configuración congelada, así que un recálculo no altera cierres viejos. FN6-5 agrega `allowsDateRange` con el mismo criterio (§24.12).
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

## 13. FN3 — Motor de exportación backend (implementado, 2026-12-18)

Sin commit, sin push. Sin Neon. Ningún tipo de novedad habilitado ni modificado;
sin cambios en horas, coberturas, fichadas, turnos, rotaciones, el
funcionamiento interno de novedades ni en cierres históricos.

### 13.1 Cambios

| Archivo (`backend/src/modules/…`) | Cambio |
|---|---|
| `novelty-types/noveltyTypes.schemas.ts` | `FIXED_ZERO`, `finnegansPeriodStrategy` (nullable) y `finnegansIncludeDescription` (default `false` sólo en el alta) editables. |
| `novelty-types/noveltyTypes.service.ts` | D9 sobre el estado resultante (alta y PATCH, también si el PATCH cambia la cobertura): `400 NOVELTY_TYPE_FINNEGANS_PERIOD_STRATEGY_CONFLICT`. |
| `finnegans-export/finnegansExport.rows.ts` | `effectivePeriodStrategy` (explícita o histórica), `descriptionOf` (observación en una línea, sólo si el tipo lo activa) y `strategyRow` para `FIXED_ZERO` o una estrategia explícita distinta de la histórica. Con estrategia `null` y unidad ≠ `FIXED_ZERO`, las filas son exactamente las de antes. |
| `finnegans-export/finnegansExport.import.ts` (nuevo) | Nueve columnas oficiales, fecha de aplicación (D3), advertencias D11. |
| `finnegans-export/finnegansExport.hash.ts` | `computeImportHash` (nueve columnas, prefijo de layout); `computeExportHash` sin cambios. |
| `finnegans-export/finnegansExport.diff.ts`, `.batch.repository.ts` | `additionalData`/`description` en diff e items; `layout`/`applicationDate` en el lote. |
| `finnegans-export/finnegansExport.schemas.ts` | `format: "XLS"`; `applicationDate` y `confirmedHash` (renombrado `confirmationFingerprint` en §15) sólo con XLS (preview: `format`, `applicationDate`). |
| `finnegans-export/finnegansExport.service.ts` | Con XLS: layout `FINNEGANS_IMPORT_V1`, bloque `import` en preview/POST/historial, confirmación atada al hash, auditoría con `layout`/`applicationDate`/`confirmedWarnings`. XLSX/CSV sin cambios de layout. |
| `.github/workflows/ci.yml` | Clon `clock_it_ci_finnegans_export`, `FINNEGANS_EXPORT_IT_DATABASE_URL` y la suite nueva. |

Contrato y documentación funcional: `docs/BACKEND_API_CONTRACTS.md` (tipos de
novedad y "formato de importación (FN3)") y `docs/NOVEDADES_HORAS_FINNEGANS.md`.

### 13.2 Reglas implementadas

- **Valor 1:** `FIXED_ZERO` → `0` (las cantidades del sistema no cambian);
  `UNIT` → `1` sólo en el mes de inicio; `DAYS` dividido sin cobertura → días
  corridos de la porción; `HOURS`/`DAYS` con cobertura → los de la cobertura
  (sin cambios). Una combinación sin cantidad posible (D9) que llegue por un
  snapshot congelado queda en `FALTA_CANTIDAD`, nunca se exporta vacía.
- **Pertenencia mensual:** `START_MONTH` → fila sólo en el mes de inicio, con el
  rango completo; `MONTHLY_SPLIT` → una fila por mes con la porción del mes.
- **Fecha de aplicación (D3):** default último día del período; admitida del día
  1 del período al último del mes siguiente; fuera de rango `400` antes de
  consultar nada. Columna en `dd/mm/aaaa`; lote en `applicationDate` (`date`).
- **Descripción (D6):** con la configuración congelada del cierre; un snapshot
  anterior a FN2 → vacía.
- **Advertencias (D7/D10/D11):** por LEGAJO+NOVEDAD, la categoría más fuerte por
  fila. Exportar con advertencias exige `confirmedHash` igual al hash del
  contenido actual (que incluye la fecha de aplicación y la descripción); un
  hash distinto siempre es `409 FINNEGANS_EXPORT_CONTENT_CHANGED`, con o sin
  advertencias. Se audita lo confirmado por categoría.
- **Compatibilidad:** los lotes existentes son `LEGACY_V1` y se leen igual; el
  historial reconstruye el bloque `import` sólo de lotes `FINNEGANS_IMPORT_V1`
  (con `aviso: null`, no se recalcula). `sameAsCurrent` exige el mismo layout.
- **Permisos, idempotencia, versiones:** sin cambios (sólo RRHH; atajo por
  `idempotencyKey` antes de toda validación; reintento ante colisión de versión).

### 13.3 Pruebas y resultados

Unitarias (con las variables JWT de CI de placeholder):

| Suite | Cobertura | Resultado |
|---|---|---|
| `finnegansExport.rows.test.ts` | `FIXED_ZERO` con/sin cobertura, revisión, estrategias explícitas, D9 en snapshot, descripción, regresión HOURS/DAYS/UNIT | 31/31 |
| `finnegansExport.import.test.ts` (nueva) | Fecha por defecto (incl. febrero bisiesto, diciembre→enero), límites, fechas inválidas, orden de columnas, ceros, D11 y precedencia | 20/20 |
| `finnegansExport.service.test.ts` | +17: preview XLS, fecha editable/400 sin efectos, persistencia, descripción, `FIXED_ZERO`, confirmación (falta/otro contenido/otra fecha/correcta + auditoría), idempotencia, historial V1 y LEGACY, `sameAsCurrent` entre layouts, XLSX sin cambios, snapshots pre-FN2 y FN3 | 58/58 |
| `finnegansExport.hash/diff/schemas` | Hash de importación (orden, cambios, filas repetidas); diff de descripción/dato adicional; esquemas XLS-only y formato de hash | 27/27 |
| `finnegansExport.routing.test.ts` (nueva) | Router real: RRHH 200; Supervisión y Carga horaria 403 (preview y POST); 400 de validación sin llamar al servicio | 10/10 |
| `noveltyTypes.schemas/service` | Campos editables, PATCH sin defaults, D9 en alta y PATCH (incl. cambio de cobertura), combinaciones válidas | 105/105 en el módulo |

Integración en PostgreSQL 18 local aislado (clúster temporal, bases `clock_it_fn3_*`,
eliminado al terminar):

| Suite | Resultado |
|---|---|
| `finnegansExport.integration.test.ts` (nueva): XLS de punta a punta, legajos `00123`/`00456`, `FIXED_ZERO` y descripción vigentes vs. snapshot pre-FN2, lote `LEGACY_V1` byte a byte intacto, `applicationDate` en base, auditoría, confirmación de advertencias sin lotes parciales, 400 sin lote, 3 POST paralelos con la misma key → 1 lote, 3 con keys distintas → versiones consecutivas sin huecos | 5/5 |
| `finnegansImportFormat.migration.integration.test.ts` (FN2) | 3/3 |
| `noveltyCoverage` y `noveltyCoverageRecalculation` (usan el servicio de tipos) | 40/40 |

Además: directorios relacionados (`finnegans-export`, `novelty-types`,
`novelties`, `workforce-management`, `migrationInventory`) 927 pasados; suite
backend completa 273 archivos / 4967 tests pasados (las integraciones sin URL
quedan omitidas); `tsc --noEmit` limpio.

### 13.4 Decisiones pendientes

| # | Tema | Propuesta |
|---|---|---|
| D12 | ¿El POST sigue aceptando `XLSX`/`CSV` después de FN4? | **Aprobada (2026-12-18):** el backend conserva `XLSX`/`CSV`; en FN4 la interfaz ofrece sólo XLS para exportaciones nuevas. El historial se preserva. |
| D13 | `FIXED_ZERO` en XLSX/CSV | **Aprobada (2026-12-18):** `FIXED_ZERO` exporta `0` en cualquier formato (comportamiento ya implementado). |
| D14 | Alcance (`employeeId`) en la idempotencia | **Aprobada (2026-12-18), opción A de §17.4:** columna nullable `FinnegansExportBatch.scopeEmployeeId` en una migración aditiva nueva; implementada en §18. |
| — | Formato de celdas, `Sheet0`, largo máximo de DESCRIPCION | Importación controlada (FN5); hoy la descripción no se trunca. |
| — | Escritura del archivo `.xls` | FN4 (frontend, SheetJS BIFF8), con las columnas de `import.rows`. |
| — | Migración en Neon | Autorización aparte, como en §12. |

Observaciones preexistentes (15L.4), **corregidas en §14** a pedido de la revisión funcional:
POST concurrentes con la misma key crean un solo lote pero auditan una vez cada
uno (verificado en la integración local: 3 POST → 1 lote, 3 `AuditLog`); por
lectura de código, dos primeras exportaciones concurrentes de un período pueden
crear v1 y v2 sin motivo en la v2, y la confirmación (como la readiness) se
evalúa antes de la transacción del lote, no dentro de ella.

**Estado:** ver §14.

## 14. FN3 — Correcciones de concurrencia (2026-12-18, previas a Codex Review 1/3)

Revisión funcional de FN3: D12 y D13 aprobadas (§13.4). Se corrigieron los tres
problemas de concurrencia de §13.4 reutilizando los mecanismos existentes, sin
tocar cobertura, fichadas, turnos ni novedades internas. Sin commit, sin push, sin Neon.

### 14.1 Diseño

La validación previa (sin bloqueos, para fallar rápido y con los mismos errores)
se conserva. La creación del lote pasa a una única transacción por intento
(`finnegansExportBatchRepository.createBatchWithItems` con ganchos
`revalidate`/`afterCreate`), en este orden:

1. **Permiso:** `SELECT role, status FROM "User" … FOR SHARE` (el módulo de
   usuarios cambia rol/estado con `FOR UPDATE`): sigue siendo RRHH y activo, si no
   `403 FORBIDDEN`.
2. **Cierres:** advisory lock **compartido** de cada par legajo+período incluido
   (`lockClosurePeriods`, protocolo de `closurePeriodGuard.ts`; es el último eslabón
   del orden día → cobertura global → cobertura por legajo → cierres, y la
   exportación no toma ninguno anterior). Cerrar o reabrir toma el exclusivo y espera
   al commit; un escritor de novedades ve el cierre `CERRADO` y responde `PERIOD_CLOSED`.
3. **Relectura** del dataset con la transacción (`buildDataset(…, tx)`; los métodos
   del repositorio aceptan `db`): misma readiness (un cierre reabierto da `409
   FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED`) y mismo hash que lo validado y confirmado;
   si no, `409 FINNEGANS_EXPORT_CONTENT_CHANGED`.
4. **Versión** leída dentro de la transacción; si es > 1 y no hay motivo, `400
   FINNEGANS_EXPORT_REASON_REQUIRED` (dos "primeras" exportaciones simultáneas: la
   que pierde la carrera por la v1 reintenta como v2 y se rechaza).
5. **Lote, items y `AuditLog`** (`auditService.registerWithin`) en la misma
   transacción. Si otro pedido con la misma key ganó, se devuelve su lote como en el
   atajo de idempotencia, sin auditar; los cachés de auditoría se limpian tras el commit.

Costo: el dataset se lee dos veces por exportación definitiva (validación y
relectura bajo bloqueo); la transacción contiene sólo la relectura, la inserción y
la auditoría (timeout 30 s, `maxWait` 10 s, como el módulo de usuarios). Riesgo
residual: un cierre sin configuración Finnegans congelada (anterior a §16.2) lee el
tipo vigente, y un cambio del tipo no toma bloqueos de cierre; el lote queda igual
al contenido leído bajo bloqueo.

### 14.2 Pruebas de regresión

| Suite | Casos | Resultado |
|---|---|---|
| `finnegansExport.batch.repository.test.ts` | Orden revalidate → versión → afterCreate en una transacción; errores de ganchos revierten sin reintentar; reintento por versión revalida; colisión de key sin afterCreate | 12/12 |
| `finnegansExport.service.test.ts` | Bloqueos y relectura con la transacción; key ganada por otro pedido sin auditoría; v2 sin motivo; contenido cambiado (legacy y XLS confirmado); cierre reabierto; usuario sin rol, inactivo o inexistente | 67/67 |
| `finnegansExport.integration.test.ts` (PostgreSQL 18 local) | +5 con concurrencia real: otra transacción toma el lock exclusivo del cierre (o `FOR UPDATE` del usuario), la exportación queda esperando (verificado en `pg_stat_activity`) y mientras tanto se reabre el cierre (409), se reabre/edita/recierra (409), se quita el rol (403, sin auditoría) o no cambia nada (exporta); 3 primeras exportaciones simultáneas → una v1 y dos 400 de motivo; misma key en paralelo → 1 lote y 1 auditoría | 10/10 |

Contraprueba: con `revalidate` y la regla de versión desactivados, fallan los 5
casos de concurrencia (los cuatro de bloqueo y la carrera por el motivo). Con el
código anterior la integración había registrado 3 auditorías para un mismo lote (§13.4).

Además: `tsc --noEmit` limpio; directorios relacionados (`finnegans-export`,
`novelty-types`, `novelties`, `workforce-management`, `audit`,
`migrationInventory`, `monthlyClosure`) 1024 pasados, con las integraciones de
exportación, migración FN2, cobertura y recálculo sobre la base local; suite
backend completa 273 archivos / 4979 tests. Clúster temporal eliminado.

**Estado:** ver §15.

## 15. FN3 — Correcciones de Codex Review 1/3 (2026-12-18)

Codex Review 1/3 de FN3 (estática): dos P1 y un P2, todos corregidos. Sin commit,
sin push, sin Neon; sin cambios en cálculos horarios ni en el orden de bloqueos de §14.

### 15.1 P1 — Confirmación de advertencias

El hash del contenido exportable (`computeExportHash`, `computeImportHash`) no
cambia: sigue siendo el del lote, el de `sameAsCurrent` y el del historial (valores
fijados en `finnegansExport.hash.test.ts`, el legacy calculado con el código de
b096029). Nueva huella `computeConfirmationFingerprint` (prefijo
`FINNEGANS_CONFIRMATION_V1`, filas ordenadas por su forma canónica): por fila,
`noveltyId`, `employeeId`, rango real (`rangeFromKey`/`rangeToKey`), las nueve
columnas (o las del layout histórico) y `aviso`; por lote, layout, fecha de
aplicación y resumen de advertencias. La preview XLS la devuelve en
`import.confirmationFingerprint`; el POST la recibe como `confirmationFingerprint`
(reemplaza a `confirmedHash`; sin consumidores, FN4 no empezó). Se compara en la
validación y otra vez bajo bloqueo; cualquier diferencia es `409
FINNEGANS_EXPORT_CONTENT_CHANGED` y exige nueva preview y confirmación.

### 15.2 P1 — Identidad de las novedades

La relectura bajo bloqueo exige la misma huella que la validación en todos los
layouts (en XLSX/CSV es interna), así que un reemplazo de una novedad por otra con
las mismas columnas da 409. El gancho `revalidate` devuelve las filas releídas y el
repositorio persiste esas (respuesta, auditoría y diff también salen de ellas). El
diff entre versiones conserva su regla de 15L.4 (id y, si no coincide, legajo +
código + fecha): una exportación posterior al reemplazo queda asociada a la novedad
vigente y el diff la ve sin cambios.

### 15.3 P2 — Idempotencia

La fecha de aplicación se resuelve primero (es parte del pedido). El atajo de
idempotencia va antes del motivo y, si falta motivo y el período ya tiene lotes, se
vuelve a buscar la key antes de responder 400: un pedido simultáneo con la misma key
recibe el lote ganador. En la transacción, la colisión de key devuelve el ganador sin
auditar (§14). En los tres caminos, el lote de la key tiene que ser del mismo
pedido (período, formato, fecha de aplicación, motivo); si no, `409
FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT`. `employeeId` no se guarda en el lote:
no se compara. Permisos (middleware + revalidación §14) y auditoría única sin cambios.

### 15.4 Riesgo residual de cierres sin configuración congelada

Un cierre anterior a §16.2 lee el tipo vigente, y cambiar un tipo no toma bloqueos
de cierre. No afecta las garantías de §15: el lote se arma con la relectura bajo
bloqueo y sólo se crea si su huella es igual a la validada (y a la confirmada). Un
cambio del tipo posterior a esa relectura queda fuera del lote y aparece en la
próxima preview como diferencia con la última exportación. Las lecturas de novedad
y tipo son sentencias separadas (READ COMMITTED); una lectura mezclada sólo pasaría
si su huella coincidiera exactamente con la validada.

### 15.5 Pruebas

| Suite | Casos nuevos | Resultado |
|---|---|---|
| `finnegansExport.hash.test.ts` | Hashes fijos (legacy de b096029 e importación); huella determinista y sensible a identidad, rango, aviso, resumen, fecha, layout y columnas | 20/20 |
| `finnegansExport.service.test.ts` | Rangos separados → superpuestos con las mismas nueve columnas y el mismo hash; cambio de categoría (mismas fechas → superpuesto); reemplazo de novedad bajo bloqueo (XLS y XLSX); se persisten las filas releídas; misma key sin motivo devuelve el ganador; key distinta sin motivo 400; key reutilizada con otro período, formato, fecha o motivo 409; también en la carrera transaccional | 79/79 |
| `finnegansExport.integration.test.ts` (PostgreSQL 18 local) | Reemplazo real (reapertura, rechazo, alta idéntica, recierre) mientras la exportación espera el bloqueo → 409, hash de contenido igual, y la exportación siguiente queda asociada a la novedad nueva; 4 pedidos simultáneos con la misma key y sin motivo en un período nuevo → mismo lote, 1 auditoría, y la key reutilizada en XLSX → 409 | 12/12 |

Contrapruebas: con la huella reemplazada por el hash de contenido y sin persistir
las filas releídas (comportamiento anterior) fallan los 6 casos de P1 (5 unitarios
y el de integración). Sin la búsqueda de la key antes del motivo y sin la
comparación del pedido fallan los 8 de P2. En la integración, lo que falla es la
aserción de key incompatible: la ventana exacta de la carrera no se reproduce de
forma determinista en la base real, y la cubre la prueba unitaria.

Además: `tsc --noEmit` limpio; directorios relacionados 1049 pasados (integraciones
de exportación, migración FN2, cobertura y recálculo en la base local); suite backend
completa 273 archivos / 5002 tests. Clúster temporal eliminado.

**Estado:** ver §16.

## 16. FN3 — Correcciones de Codex Review 2/3 (2026-12-18)

Codex Review 2/3 de FN3 (estática): dos P2, ambos corregidos. Sin commit, sin push,
sin Neon; sin cambios en reglas funcionales, en la huella de confirmación ni en
las garantías transaccionales de §14–§15.

### 16.1 P2 — Consistencia de fechas

La respuesta del POST que crea el lote ahora sale de las filas persistidas (las
releídas bajo bloqueo, §15.2), con el mismo constructor que el reintento
idempotente y el historial (`toExportRowFromSnapshot`, `importRowFromSnapshot`).
En XLS, `rows[].Fecha Aplicación` e `import.rows[].FECHAAPLICACION` muestran la
fecha elegida en los tres caminos; antes, la creación devolvía en `rows` la fecha
de inicio de la novedad. XLSX/CSV no cambian de contenido (su snapshot ya guarda la
fecha de inicio); el reintento y el historial suman `sourceId`/`employeeId`, que la
creación ya devolvía (cambio aditivo). En la creación, `import.rows` conserva los
avisos D11 y la huella; en lotes guardados el aviso sigue siendo `null`.

### 16.2 P2 — Detección de duplicados sin comparaciones cuadráticas

`markDuplicateWarnings` pasa de comparar todos los pares de cada grupo
(legajo + código) a O(n log n) por grupo: claves de columnas y de rango calculadas
una vez por fila; mapas de conteo para FILA_IDENTICA (otra fila con las nueve
columnas iguales) y MISMAS_FECHAS (otra fila con el mismo rango, que entonces
difiere en columnas); para el resto, filas ordenadas por inicio, búsqueda binaria
del prefijo que empieza a tiempo y los dos fines más tardíos de ese prefijo (para
excluir la propia fila) → RANGO_SUPERPUESTO. Misma precedencia D11, mismo orden y
contenido de filas; la huella de confirmación no cambia porque los avisos son los
mismos. También se eliminó la copia de arreglo por fila al agrupar.

Tiempos medidos fuera de CI (tsx, mismo equipo, un único grupo, las tres
categorías presentes, resultados idénticos fila por fila):

| Filas | Versión anterior (de a pares) | Nueva |
|---|---|---|
| 1.000 | 131 ms | 1,4 ms |
| 10.000 | 12,5 s | 10,5 ms |

### 16.3 Pruebas

| Suite | Casos nuevos | Resultado |
|---|---|---|
| `finnegansExport.import.test.ts` | Equivalencia exacta (filas y resumen) con la implementación de a pares, copiada como referencia: rangos contenidos, consecutivos, que se tocan en un día, en cadena, idénticos y de un día; coincidencias múltiples con las tres categorías y grupos de otro legajo y código; 20 semillas aleatorias deterministas (300 filas); volumen de 1.000 y 10.000 filas en un mismo grupo con las tres categorías, sin umbrales de tiempo | 49/49 |
| `finnegansExport.service.test.ts` | XLS con fecha de aplicación distinta del inicio: creación, reintento con la misma key e historial devuelven las mismas `rows` e `import.rows`; XLSX igual en los tres caminos, con la fecha de inicio | 81/81 |
| `finnegansExport.integration.test.ts` (PostgreSQL 18 local) | Lo mismo con lotes reales, fecha `2026-10-15` | 13/13 |

Contraprueba: con la respuesta de creación armada desde las filas en vivo
(comportamiento anterior) fallan las dos pruebas de fechas (unitaria e
integración). Además: `tsc --noEmit` limpio; directorios relacionados 1081
pasados (integraciones de exportación, migración FN2, cobertura y recálculo en la
base local); suite backend completa 273 archivos / 5033 tests. Clúster temporal
eliminado.

**Estado:** ver §17.

## 17. FN3 — Correcciones de Codex Review 3/3 y cierre (2026-12-18)

Codex Review 3/3 de FN3 (`/codex:review --wait --scope working-tree`) informó un
P1 y un P2. El cupo de FN3 quedó agotado; no se pide una cuarta revisión.

### 17.1 P1 — Seguridad de las pruebas de integración

La suite `finnegansExport.integration.test.ts` truncaba tablas con una validación
propia y nombres sin esquema. Ahora reutiliza la guarda de FN2, extraída sin
duplicarla en `shared/migrationInventory/migrationTestHarness.ts`:

- `validateLocalIntegrationDatabase(envName, url, connect)`: las mismas
  comprobaciones de URL de FN2 (localhost, base `clock_it*`, parámetros
  permitidos, `schema` sólo `public` y una vez). Después se conecta y exige que
  `current_database()` sea **exactamente** la base de la URL (antes, en FN2,
  bastaba el prefijo) y que el servidor sea local.
  `createMigrationTestHarness().validate()` delega en ella.
- `resetLocalIntegrationDatabase(envName, url, deps)`: valida primero. Recién
  entonces lista las tablas de `public` (sin `_prisma_migrations`) y ejecuta
  `TRUNCATE TABLE "public"."X", …`, con comillas escapadas.
- El cliente de la suite se crea con la URL validada.

### 17.2 P2 — Validación del período

`periodSchema` (compartido por preview, POST e historial) exige
`^\d{4}-(0[1-9]|1[0-2])$`. `2026-00` y `2026-13` responden 400 antes de llegar
al servicio, es decir, antes de cualquier consulta o cálculo de fechas.

### 17.3 Pruebas

| Suite | Casos nuevos | Resultado |
|---|---|---|
| `migrationTestHarness.test.ts` | `resetLocalIntegrationDatabase`: 9 rechazos (sin URL, otro esquema, esquema repetido, host remoto, `host=`, base no `clock_it`, conectada a otra base `clock_it`, conectada a una base con el prefijo pedido, servidor no local), en ninguno se lista ni se trunca nada; URL inválida sin conectarse; caso aceptado con `TRUNCATE` calificado y comillas escapadas | 60/60 |
| `finnegansExport.schemas.test.ts` | Meses 01 y 12 válidos; 00, 13, 1 y 99 inválidos, en query y en request | ok |
| `finnegansExport.routing.test.ts` | 01 y 12 llegan al servicio; 00 y 13 dan 400 en preview (con y sin XLS) y en POST (XLS y XLSX) sin llamar al servicio | ok |
| Integración negativa (manual, PostgreSQL local) | Suite de exportación apuntada a `app_real` y a `clock_it_fn3_export?host=app_real`: se rechaza en `beforeAll`, 13 omitidas, y la tabla testigo de `app_real` conserva su fila | ok |

Contraprueba: con el regex anterior (`\d{2}`) y la comparación por prefijo
fallan 7 pruebas nuevas. Integraciones en PostgreSQL 18 local aislado
(exportación, migración FN2, cobertura y recálculo): 56/56, sin omitidas. Además:
`tsc --noEmit` limpio; suite backend completa 273 archivos / 5054 tests. Los
hashes históricos fijados (`LEGACY_V1` y de importación) no cambian. Clúster
temporal eliminado.

### 17.4 Limitación de idempotencia con `employeeId` (propuesta; aprobada como D14, ver §18)

El lote no guarda `employeeId`. Por eso una misma `idempotencyKey` enviada con
otro `employeeId` (o sin él) devuelve el lote original en vez de `409`. Hoy
ningún cliente envía `employeeId` al POST: `finnegansExportApiService.ts` no lo
manda. Una solución confiable exige guardar el alcance, así que requiere
aprobación (esquema o contrato):

- **A (recomendada):** agregar una columna nullable
  `FinnegansExportBatch.scopeEmployeeId`, con migración aditiva y rollback
  (`DROP COLUMN`). Los lotes nuevos guardan `input.employeeId ?? null` y el
  reintento lo compara (`409 FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT` si
  difiere). En los lotes históricos queda `null` ("todo el período o
  desconocido"); como ningún cliente envió `employeeId`, es el valor real.
- **B (sin migración, no recomendada):** comparar contra el `after` del
  `AuditLog` de creación. Acopla la lógica a la auditoría.
- **C:** quitar `employeeId` del POST, ya que no tiene usos. Es un cambio de
  contrato.

Inferir el alcance desde las filas del lote da sólo garantías parciales.
Observación preexistente: una exportación por legajo crea una versión de todo
el período.

### 17.5 Resumen de las revisiones de Codex de FN3 (cupo 3/3 agotado)

| Revisión | Hallazgos | Corrección |
|---|---|---|
| 1/3 | P1 huella de confirmación incompleta; P1 identidad de novedades no comparada; P2 idempotencia después del motivo | §15: `confirmationFingerprint` separada del hash; filas releídas bajo bloqueo y persistidas; idempotencia antes del motivo con `409 …IDEMPOTENCY_KEY_CONFLICT` |
| 2/3 | P2 fechas distintas entre creación y reintento o historial; P2 detección de duplicados cuadrática | §16: respuestas desde las filas persistidas; `markDuplicateWarnings` O(n log n), equivalente a la versión de a pares |
| 3/3 | P1 `TRUNCATE` sin guarda estricta ni esquema; P2 mes del período sin validar | §17: guarda de FN2 compartida con base exacta y `public` calificado; mes 01–12 |

**Estado:** ver §18.

## 18. FN3 — D14: alcance de la exportación en la idempotencia (2026-12-18)

D14 aprobada: opción A de §17.4. No se pidió una cuarta revisión general de
Codex.

### 18.1 Cambios

- Migración aditiva nueva `20261218150000_finnegans_export_batch_scope`. La
  migración de FN2 no se modifica. Agrega `"FinnegansExportBatch"."scopeEmployeeId" TEXT`
  nullable, sin default ni backfill: es solo metadato en PostgreSQL y no
  reescribe la tabla. No lleva FK, porque es un dato del pedido que no debe
  anularse ni cambiar. `prisma migrate diff` contra el modelo: sin diferencias.
- Rollback `prisma/rollbacks/20261218150000_finnegans_export_batch_scope.down.sql`:
  - corre en una sola transacción, con la tabla bloqueada;
  - aborta si algún lote guarda un alcance (quitar la columna lo convertiría en
    "todo el período");
  - borra la fila de `_prisma_migrations`.

  Revertirla antes que la de FN2.
- Inventario de conservación `FINNEGANS_EXPORT_SCOPE_CONFIG` (`--config=fn3`):
  preserva las mismas tablas que FN2 y exige `scopeEmployeeId` en NULL en todas
  las filas previas.
- El servicio guarda `input.employeeId ?? null`. `assertSameIdempotentRequest`
  suma el alcance a período, formato, fecha de aplicación y motivo, en los dos
  caminos: el atajo previo y el lote ganador de la carrera transaccional (P2002).
  Si difiere, responde `409 FINNEGANS_EXPORT_IDEMPOTENCY_KEY_CONFLICT`. La
  auditoría y el orden de bloqueos no cambian.

### 18.2 Verificación de los lotes históricos (NULL = todo el período)

- **Código.** Los lotes existen desde eaf04a8 (2026-09-16). En todas las versiones
  desde entonces, el único cliente (`finnegansExportApiService.exportDefinitive`)
  tipa el cuerpo como `{ period, format, reexportReason?, idempotencyKey }` y
  nunca envió `employeeId`. La auditoría tampoco lo registró nunca.
- **Datos.** Antes de aplicar la migración en cualquier base real, correr
  `scripts/db/finnegans-export-scope-verify.sql`. Es de solo lectura
  (`BEGIN READ ONLY … ROLLBACK`), no usa la columna nueva y devuelve solo ids,
  períodos y conteos. Clasifica cada lote:
  - `SIN_FILTRO_POR_DATOS`: filas de 2 o más legajos; un filtro solo exporta
    un legajo.
  - `SIN_FILTRO_POR_CLIENTE`: 0 o 1 legajo, creado desde un navegador.
  - `REVISAR`: decidir antes de aplicar.

  Probada en local con los tres casos, y por `psql` sobre una base con lotes
  filtrados (los marca `REVISAR`). **No se corrió sobre Neon:** queda como
  requisito de la autorización de la migración allí.
- **Impacto si un lote histórico hubiera sido filtrado.** Solo un reintento con
  su key original y ese mismo legajo recibiría `409` en vez del lote. Las keys
  son UUID de un intento ya terminado.

### 18.3 Pruebas

| Suite | Casos | Resultado |
|---|---|---|
| `finnegansExport.service.test.ts` | Persiste el legajo o `null`. Misma key y mismo legajo: lote sin revalidar ni auditar. Otro legajo, legajo → todo el período y todo el período → legajo: 409 sin crear. Lote histórico (`null`) sin filtro: se devuelve. Carrera transaccional con otro alcance: 409 sin auditar | ok (88) |
| `finnegansExport.batch.repository.test.ts` | Guarda el alcance o `null` | ok (13) |
| `migrationInventory.test.ts` | Configuración `fn3` | ok |
| `finnegansExport.integration.test.ts` (PostgreSQL local) | Lote histórico (la key sin filtro lo devuelve; con legajo, 409). Lote filtrado: guarda el legajo y solo sus filas; mismo legajo, mismo lote; otro legajo o todo el período, 409; todo el período → legajo, 409; dos auditorías. Concurrencia: 3 pedidos con la misma key y el mismo legajo → 1 lote, 1 auditoría. 3 pedidos simultáneos con la misma key y alcances distintos → 1 lote con el alcance del ganador, 1 auditoría, los otros 409 | 17/17 |
| `finnegansExportScope.migration.integration.test.ts` (nueva, en CI) | Verificación previa con las tres clasificaciones. Rollback y nueva aplicación: inventario `ok`, solo la migración nueva, tablas idénticas, 3 lotes y 3 filas, todos en NULL. El rollback se niega con un lote filtrado (columna y dato intactos); sin él, revierte y conserva los lotes | 2/2 |

Contrapruebas:
- Sin la comparación del alcance fallan 7 pruebas (4 unitarias y 3 de integración).
- Con la guarda del rollback anulada falla la prueba de rollback.

Integraciones relacionadas (exportación, migraciones de FN2 y D14, cobertura y
recálculo): 62/62. Además, `tsc --noEmit` limpio y suite backend completa
273 archivos / 5063 tests. Clúster temporal eliminado.

### 18.4 Revisión puntual de la implementación y la migración

Hecha por Claude; no se usó Codex.

- **Migración.** `ADD COLUMN` nullable sin default: bloqueo breve, sin
  reescritura. Rollback atómico y con guarda. Orden respecto de FN2 documentado.
- **Idempotencia.**
  - Ambos caminos comparan el alcance.
  - `undefined` y `null` se normalizan.
  - El perdedor de la carrera no audita.
  - El filtro se sigue aplicando igual que antes al dataset y a los bloqueos.
- **Observaciones preexistentes, no cambiadas:**
  - Una exportación por legajo crea una versión del período completo.
  - `lastExport.sameAsCurrent` y el diff comparan contra la versión anterior
    sin mirar el alcance.
  - El historial no muestra el alcance (`batch` no lo expone).

  Se proponen para FN4 si la interfaz llega a ofrecer el filtro. Hoy no lo
  ofrece.

### 18.5 Ajuste adicional (§17, P1)

La suite de migración de FN2 (`finnegansImportFormat.migration.integration.test.ts`)
también vaciaba tablas sin calificar. Ahora usa `resetLocalIntegrationDatabase`
(3/3). Las suites de inventario R4.9 y R8 (`migrationInventory*.integration.test.ts`,
anteriores a FN) mantienen ese patrón; queda como pendiente fuera de alcance.

**Estado:** FN3 aprobada y cerrada para desarrollo local (2026-12-18), commit
local **a9da3b8**, sin push. Sin más revisiones de Codex en FN3. Ver §19.

## 19. FN4 — Configuración y pantallas frontend (2026-12-18)

Riesgo R1: solo frontend, sin backend, esquema ni cálculos. Se reutilizan las
pantallas existentes. No se creó ninguna pantalla nueva.

### 19.1 Configuración de tipos de novedad (sección «Integración y otras opciones»)

- **Unidad de Valor 1:** suma «Cero fijo» (`FIXED_ZERO`).
- **«Novedades que abarcan más de un mes»** (D4):
  - Automático (`null`, el comportamiento histórico): la opción muestra qué
    significa para el tiempo cubierto del tipo;
  - una fila en el mes de inicio;
  - una fila por mes.

  La ayuda aclara que solo cambia el archivo y no el tiempo cubierto ni las
  horas. Así queda separada de la cobertura interna (sección «Tiempo que cubre»).
- **«Enviar la observación de la novedad como Descripción»** (D6): desactivada
  por defecto. Al activarla, advierte que puede contener datos sensibles.
- **D9 en el frontend** (`finnegansPeriodStrategyIssue`): las mismas dos
  combinaciones que rechaza el backend. Bloquea el guardado con un mensaje
  claro. El código `NOVELTY_TYPE_FINNEGANS_PERIOD_STRATEGY_CONFLICT` tiene su
  texto en `apiClient`.
- **Sin cambios automáticos:** los tipos existentes se leen con
  `finnegansPeriodStrategy` en `null` y `finnegansIncludeDescription` en `false`
  si faltan, y nada se habilita solo. Un tipo nuevo nace sin exportar. No hay
  equivalencias de RRHH en el código.

### 19.2 Exportación (`/configuracion/liquidacion`)

- **Preview y exportación:** la preview y la exportación usan siempre
  `format: "XLS"` (D12). La pantalla no ofrece XLSX ni CSV para exportaciones
  nuevas.
- **Período y fecha de aplicación:**
  - el período tiene un selector;
  - la fecha de aplicación es editable y por defecto toma la del backend (D3);
  - fuera de rango, o con un período incompleto, avisa y no consulta.
- **Tabla:** muestra Persona, las nueve columnas oficiales en orden, Estado y
  Aviso (D11). Sobre la tabla, el banner de readiness (pendientes y bloqueos) y
  cuatro indicadores: registros, legajos, con advertencia y pendientes.
- **Descripciones:** quedan ocultas («Oculta») hasta que se pulsa «Mostrar
  descripciones». La búsqueda no las incluye.
- **Advertencias:**
  - un banner con la cantidad por categoría y la casilla «Revisé las
    advertencias…»;
  - la confirmación guarda la `confirmationFingerprint` de la preview vista y
    solo vale para esa huella: si cambian el contenido o la fecha, la preview
    nueva trae otra huella y la casilla se desmarca;
  - también se desmarca después de cada exportación;
  - el POST envía siempre la huella de la preview mostrada. Un
    `409 FINNEGANS_EXPORT_CONTENT_CHANGED` avisa y recarga la preview, sin
    generar el archivo.
- **Reexportación:** pide motivo, como antes (15L.4).
- **Archivo** (`utils/finnegansExportFile.ts`):
  - SheetJS 0.18.5, `bookType: "biff8"`, `.xls`, una sola hoja `Sheet0` y los
    encabezados oficiales;
  - todas las celdas son texto, como el archivo anterior: LEGAJO conserva sus
    ceros y las fechas quedan en dd/mm/aaaa;
  - se arma con `import.rows` del POST, que son las filas persistidas.
- **Historial:** se conserva. Cada versión indica su formato (XLS con su fecha
  de aplicación, o «XLSX/CSV (formato anterior)») y tiene el botón
  «Descargar», que rearma el archivo en su formato original desde el lote
  guardado.
- **Sin filtro por empleado** (decisión de FN4).

### 19.3 Pruebas y verificación

| Verificación | Resultado |
|---|---|
| `tsc -b` y `vite build` | limpios |
| `FinnegansExportPage.test.tsx`: 35 adaptadas y 6 nuevas (nueve columnas; confirmación invalidada al cambiar la huella; fecha fuera de rango; 409 de contenido cambiado; descripción oculta; descarga histórica XLS y XLSX) | 41/41 |
| `finnegansExportFile.test.ts`, con SheetJS real: firma OLE2 `D0 CF 11 E0 A1 B1 1A E1` (no ZIP), relectura, `Sheet0`, encabezados, rango `A1:I4`, legajos `00123`/`0042` como texto, fechas y valores exactos | 3/3 |
| `noveltyTypeCoverage.test.ts`: combinaciones D9 y defaults de un tipo nuevo | ok |
| Suite frontend completa | 166 archivos / 2070 tests |
| Integración backend `finnegansExport.integration.test.ts` (PostgreSQL local) | 17/17 |

**Recorrido de punta a punta en local**, con PostgreSQL aislado, backend en
4012, frontend en 5184, Playwright y datos ficticios:
- login de RRHH;
- preview con advertencia FILA_IDENTICA: exportar queda deshabilitado hasta
  confirmar;
- descripciones ocultas y luego visibles;
- reexportación con motivo (el período ya tenía una versión XLSX anterior);
- descarga del `.xls` real y del `.xlsx` histórico.

Archivo descargado:
- firma `d0cf11e0a1b11ae1`, hoja `["Sheet0"]`, rango `A1:I4`;
- encabezados oficiales;
- `00123` con ceros iniciales como texto, ENF con Valor 1 en `0` (cero fijo) y
  VAC en `1`, fecha de aplicación `31/12/2026` y la descripción.

El histórico se descargó como XLSX (firma `PK`).

**Comprobación visual:** pantalla de exportación antes y después de exportar,
modal de reexportación y configuración del tipo con la combinación D9 inválida
(mensaje visible, guardado bloqueado, base sin cambios).

Ajustes hechos tras la revisión visual:
- los campos nuevos usan las clases de la unidad de Valor 1 (no la tarjeta de
  `.form-wide`);
- la confirmación se reinicia después de exportar.

El clúster, los servidores y los datos temporales fueron eliminados.

### 19.4 Pendiente para FN5 (validación real en Finnegans)

- Tipos de celda: hoy todo es texto. Falta definir si VALOR1 y las fechas deben
  ser numéricas o de fecha.
- Representación de fechas y separador decimal de VALOR1.
- Longitud máxima de DESCRIPCION (hoy no se trunca).

Deuda técnica separada, fuera de FN:
`docs/decisions/TECH_DEBT_INTEGRATION_SUITES_UNQUALIFIED_TRUNCATE.md` (suites de
inventario R4.9 y R8).

**Estado:** ver §20.

## 20. FN4 — Correcciones de Codex Review 1/3 (2026-12-18)

### 20.1 P1 — Límite de filas de BIFF8

Una hoja BIFF8 admite 65.536 filas, cabecera incluida, así que el máximo es
65.535 filas de datos. Nunca se trunca, divide ni agrega otra hoja.

- **Backend.** `assertXlsRowLimit` (`finnegansExport.import.ts`) responde
  `422 FINNEGANS_EXPORT_XLS_ROW_LIMIT_EXCEEDED` con
  `details: { rowCount, maxRows }` y un mensaje en español. Se aplica:
  - antes de la transacción, sobre el contenido validado;
  - dentro de `revalidate`, sobre las filas definitivas, antes de crear el lote
    y de auditar.

  Solo afecta a XLS: XLSX y CSV no cambian.
- **Frontend, página.** Si la preview supera el límite, muestra el error y
  deshabilita la exportación antes del POST. El 422 del backend se muestra tal
  cual.
- **Frontend, generador y descarga.** `buildFinnegansImportWorkbook` lanza
  `FinnegansXlsRowLimitError`. La descarga desde el historial muestra ese mismo
  mensaje.

### 20.2 P2 — Privacidad de las descripciones

Cambiar o borrar el período vuelve a ocultar las descripciones. Para verlas hay
que pulsar «Mostrar descripciones» de nuevo.

### 20.3 P2 — Período vacío o inválido

Al borrar el período (o dejarlo incompleto):
- se limpian la preview, los indicadores, las advertencias y la confirmación;
- no se consultan la preview ni el historial (el historial muestra «Elegí un
  período para ver el historial.»);
- la exportación queda deshabilitada.

La limpieza del efecto descarta las respuestas pendientes del período anterior.

### 20.4 Pruebas

| Suite | Casos | Resultado |
|---|---|---|
| `finnegansExport.import.test.ts` | `assertXlsRowLimit` con 65.534, 65.535 y 65.536 | ok |
| `finnegansExport.service.test.ts` | Pedido XLS: 65.534 y 65.535 pasan el límite; 65.536 da 422 sin crear lote ni auditar. XLSX con 65.536 no se ve afectado | ok |
| Backend `finnegans-export` | — | 271 + integración 17/17 |
| `finnegansExportFile.test.ts` (SheetJS real) | 65.534 se arma completo. 65.535 se escribe en BIFF8 y al releerlo conserva la última fila (`A1:I65536`). 65.536 da `FinnegansXlsRowLimitError` sin libro | ok |
| `FinnegansExportPage.test.tsx` | Preview sobre el límite (con límite reducido en la prueba); 422 del backend; error en la descarga histórica; descripciones ocultas al cambiar de período; período borrado (vista limpia, sin consultas, exportación deshabilitada, respuesta pendiente descartada) | 46/46 |
| Suite frontend completa, `tsc -b` y `vite build` | — | 2078 tests, limpios |

La prueba 9G («no blanquea al cambiar de período») ahora cambia de un período
válido a otro directamente, porque borrar el período ahora limpia la vista a
propósito.

**Comprobación visual** (PostgreSQL local, 4012/5184, datos ficticios):
- descripciones de diciembre visibles → cambio a noviembre → «Oculta»;
- período vacío → vista en cero, «Elegí un período válido.», historial sin
  consultar y exportación deshabilitada.

El entorno temporal fue eliminado.

## 21. FN4 — Correcciones de Codex Review 2/3

**P1 — Integridad de las descripciones XLS.**
- Medido con SheetJS 0.18.5: sin `bookSST`, BIFF8 trunca cada texto a 255 caracteres.
- `FINNEGANS_XLS_WRITE_OPTIONS = { bookType: "biff8", bookSST: true }` se usa en las exportaciones nuevas y en las descargas históricas XLS. XLSX y CSV históricos no cambian.
- Límite real del escritor: SheetJS no divide un texto entre registros BIFF. Una celda de más de **4.110 unidades UTF-16** agota la memoria o cuelga el escritor; exactamente 4.110 funciona, tanto con caracteres latinos como anchos. Muchos textos que juntos superan un registro sí funcionan (probado con 3.000 × 800).
- Backend: `assertXlsCellLengths` responde `422 FINNEGANS_EXPORT_XLS_CELL_TOO_LONG` (`details: { row, column, length, maxLength }`, sin el texto) antes de crear el lote o auditar. Se aplica tanto antes de la transacción como en la revalidación.
- Frontend: el mismo límite se verifica en el generador (`FinnegansXlsCellTooLongError`), en la vista, que muestra el error y bloquea la exportación, y en la descarga histórica. Nunca se trunca.
- El límite de descripción propio de Finnegans sigue pendiente para FN5.

**P2 — Privacidad durante la carga.** La visibilidad de las descripciones queda vinculada al objeto de vista previa vigente (`descriptionsRevealedFor`). Durante la recarga se ocultan y el botón queda deshabilitado. Una respuesta nueva, aunque sea del mismo período, no restaura el permiso anterior.

**P2 — Validación invisible.** Si la exportación está desactivada, el conflicto de estrategia (D9, que el backend valida igual) se muestra con instrucciones para corregirlo: activar la exportación, corregir y, si se quiere, volver a desactivarla. No se modifica ninguna configuración automáticamente.

**Pruebas.**
- Ida y vuelta real del XLS con 255, 256, 800 y 4.110 caracteres, con tildes y caracteres especiales. Se verifican la firma OLE2, Sheet0, las nueve cabeceras y los ceros iniciales. Con 4.111 se lanza el error.
- Backend: límites de 255 a 4.110 aceptados; con 4.111, 422 sin crear el lote ni auditar; XLSX no se ve afectado.
- Vista: respuesta demorada que reproduce el hallazgo de privacidad, y celda demasiado larga.
- `NoveltyTypeIntegrationFields.test.tsx`: error de estrategia con la exportación desactivada.

**Resultados.**
- Backend: tsc limpio; módulo finnegans-export 277 pruebas pasadas.
- Frontend: tsc limpio; 2087 pruebas pasadas (167 archivos); build OK.
- Comprobación visual en 4012/5184 con datos ficticios:
  - con respuestas demoradas a 2026-11 y 2026-12, el botón queda deshabilitado y el texto oculto durante la carga, y sigue «Oculta» al terminar;
  - el error de estrategia es visible con la exportación desactivada.
- El entorno temporal fue eliminado.

**Estado al cierre de §21:** quedaba pendiente Codex Review 3/3 de FN4.

## 22. FN4 — Correcciones de Codex Review 3/3 y cierre

**P2 — Separar exportación y descarga.** Después de un POST exitoso, el lote ya está creado y auditado. La página actualiza el estado antes de generar el archivo:
- invalida la confirmación;
- cierra el modal y limpia el motivo;
- recarga la vista previa y el historial.

Si después falla la carga de `xlsx` o la escritura del archivo, el mensaje es: «La versión N quedó registrada, pero no se pudo descargar el archivo… Descargala desde el historial; no hace falta exportar de nuevo.» Nunca se crea otro lote.

**P2 — Exportación pendiente.** Mientras se procesa el POST, los campos Periodo y Fecha de aplicación están deshabilitados. Así, el aviso, el error, el modal de motivo y la confirmación corresponden siempre al período y la fecha del intento. Los controles se restauran al terminar, con éxito o con error.

**P2 — Fecha inválida durante una recarga.** Con una fecha fuera de rango, el efecto descarta la vista previa, que ya no corresponde a período + fecha. También:
- cierra `refreshing`;
- limpia la confirmación y la visibilidad de las descripciones, y con ellas indicadores y advertencias;
- deja la exportación deshabilitada.

Una respuesta tardía del período anterior se descarta.

**Pruebas.**
- `FinnegansExportPage.test.tsx` (§22):
  - POST exitoso con descarga fallida;
  - exportación demorada con éxito y con error `REASON_REQUIRED`;
  - el escenario exacto de Codex: A → B cargando → fecha fuera de rango → respuesta tardía de B → fecha válida.
- Las cuatro fallan si se revierten las correcciones.
- `finnegansExport.integration.test.ts` (§21, contra PostgreSQL real):
  - una descripción de 800 caracteres con tildes y caracteres especiales se persiste completa;
  - una de 4.111 responde 422 `FINNEGANS_EXPORT_XLS_CELL_TOO_LONG` sin crear el lote ni auditar.
- Sin cambios en la lógica del backend.

**Resultados.**
- Frontend: tsc limpio; 2091 pruebas pasadas (167 archivos); build OK.
- Backend:
  - tsc limpio;
  - módulo finnegans-export con las tres integraciones activas en un PostgreSQL local aislado (`clock_it_fn3_export`, `clock_it_fn3_scope`, `clock_it_fn2_import`): 300 pruebas pasadas, 0 omitidas, incluidos los límites XLS de filas y de celda.
- Comprobación visual en 4012/5184 con datos ficticios:
  - con el POST demorado, período y fecha quedan deshabilitados;
  - con el chunk de `xlsx` bloqueado, aparece el aviso de versión registrada, el historial muestra la versión 2, la confirmación se reinicia y los controles se rehabilitan;
  - con 2026-11 cargando y la fecha 15/01/2027, desaparecen las filas anteriores, se ve el error de fecha y la exportación queda deshabilitada; la respuesta tardía no se aplica.
- El entorno temporal fue eliminado.

### Resumen de las revisiones de Codex de FN4 (cupo 3/3 agotado)

| Revisión | Hallazgos | Corrección |
|---|---|---|
| 1/3 | P1 límite de 65.535 filas BIFF8; P2 descripciones visibles al cambiar de período; P2 vista previa obsoleta con período inválido | §20 |
| 2/3 | P1 BIFF8 truncaba descripciones a 255 caracteres (sin `bookSST`); P2 revelado durante la carga; P2 error de estrategia invisible con la exportación desactivada | §21 (incluye el límite medido de 4.110 caracteres por celda) |
| 3/3 | P2 descarga fallida después del POST; P2 exportación pendiente con cambio de período; P2 fecha inválida durante una recarga | §22 |

**Pendientes para FN5:** tipos de celda; formato de fechas y decimales; largo de DESCRIPCION admitido por Finnegans.

**Estado:** FN4 aprobada y cerrada (2026-12-18).

**Verificación previa al commit:**
- 29 archivos revisados.
- Sin secretos, código de depuración ni rutas locales.
- Sin cambios en `prisma/`, en migraciones ni en scripts.
- Las migraciones de FN2 (`20261218120000_finnegans_import_format`) y FN3 (`20261218150000_finnegans_export_batch_scope`) siguen intactas.

Commit local sobre a9da3b8, sin push. Siguiente fase: FN5, pendiente de autorización.

## 23. FN5 — Neon Development y pruebas funcionales

El alcance se simplificó por decisión del usuario (2026-12-18). Neon Development es un entorno de pruebas y está autorizado modificar sus datos para validar. Se omiten el respaldo doble y el ensayo previo en una copia local. Production está fuera de alcance.

| Etapa | Contenido | Estado |
|---|---|---|
| FN5-A | Identidad, estado y checksums, inventarios previos, `migrate deploy` en Development, verificación posterior | Hecha (2026-12-18) |
| FN5-B | Pruebas funcionales locales (4012/5184) contra Development: configuración manual de algunos tipos, vista previa, exportación XLS, historial | Hecha (2026-12-18) |
| FN5-C | Verificación con RRHH: códigos, unidades y estrategias por tipo, uso de la descripción, fecha de aplicación | Pendiente |
| FN5-D | Importación de prueba en Finnegans: tipos de celda, fechas y decimales, largo de DESCRIPCION, duplicados | Primera importación exitosa (2026-12-18); variantes pendientes en §23.2 |
| FN5-E | Production: `checksums` y explicación de diferencias (B1), respaldo, inventarios, deploy y PR | Estado no verificado; ver §23.3 |

### 23.1 FN5-A — Resultados

- **Identidad.** Proyecto `solitary-scene-44555429`, rama `development` (`br-dark-resonance-aib3a9t0`), endpoint `ep-gentle-resonance-aiftcbel`, base `neondb`. No es la rama por defecto, que es `production`. Cada comando fija el host exacto, el pooler para lecturas y el directo para `migrate`; con otro host no se ejecuta nada.
- **Antes de migrar:**
  - 93 de las 95 migraciones aplicadas;
  - pendientes solo `20261218120000_finnegans_import_format` y `20261218150000_finnegans_export_batch_scope`;
  - `checksums`: dos diferencias, que son el caso conocido B1 (`20260826120000…`, `20261002120000…`; ver `DATABASE_STANDARDS.md`); ninguna aplicada sin archivo;
  - verificación de lotes históricos: 0 lotes Finnegans, ningún `REVISAR`;
  - 23 tipos de novedad, ninguno exporta.
- **`migrate deploy`:** aplicó las dos migraciones; `migrate status` informa «up to date».
- **Conservación:**
  - inventarios fn2 y fn3 antes y después;
  - `compare` con la unión fn2 + fn3: 0 tablas preexistentes con datos cambiados;
  - las columnas nuevas no tienen valores (sin backfill);
  - integridad en 0 y ninguna migración previa alterada;
  - `checksums` posterior: sin pendientes y solo B1.
- **Hallazgo de herramienta.** Cada configuración de inventario modela una sola migración. Al aplicar las dos en un mismo deploy, `compare --config=fn2` marca la columna de FN3 y `--config=fn3` las de FN2. La comparación correcta usa la unión de ambas. El único resto es el conteo de columnas de `FinnegansExportBatch` (+1 por `scopeEmployeeId`), en una tabla con 0 filas y hashes idénticos. `compare` sin `--config` usa `r49`.
- **Evidencia.** Los archivos están fuera del repositorio, en `backups/fn5/`, con permisos 600 y solo agregados: checksums, inventarios, comparaciones y log del deploy.
- **Rollback.** Los scripts de `prisma/rollbacks/` se aplican en orden inverso: primero FN3, después FN2. Hoy no hay datos que los bloqueen.

### 23.2 FN5-B y FN5-D — Primera importación real

- **Resultado.** La primera importación real en Finnegans fue exitosa (2026-12-18). Se usó un XLS generado por la pantalla de exportación contra Neon Development, con un empleado cuyo legajo está asociado a la empresa de prueba de Finnegans.
- **Problema inicial del legajo.** El primer intento rechazó el legajo. La causa no estaba en el archivo ni en el sistema: el empleado no tenía relación laboral en la empresa de prueba de Finnegans. Al usar un legajo con esa relación, la importación pasó sin cambios en el código. Antes de producción, cada legajo exportado debe tener relación laboral vigente en la empresa destino.
- **Empleados sin legajo Finnegans (verificado).** Si `legajoFinnegans` está vacío, la columna LEGAJO usa `Employee.legajo`, el legajo interno, sin aviso ni bloqueo (`finnegansExport.rows.ts`; test `finnegansExport.service.test.ts`). Es el comportamiento previsto en el plan (`legajoFinnegans ?? legajo`), pero si el legajo interno no coincide con el de Finnegans, la fila falla al importar o se asigna a otra persona. RRHH debe completar `legajoFinnegans` donde difiera (FN5-C).
- **Filas vacías (verificado).** Al releer el XLS BIFF8, el rango es exactamente encabezado + filas (`A1:I4` para 3 filas) y las filas leídas coinciden con las escritas, sin filas vacías adicionales (`finnegansExportFile.test.ts`, 11/11).
- **Variantes de importación pendientes de validar en Finnegans:**
  - unidades `DAYS`, `UNIT` y `FIXED_ZERO` (VALOR1 = 0), además de la probada;
  - valores decimales en VALOR1;
  - estrategia `MONTHLY_SPLIT` con una novedad que cruza meses, frente a `START_MONTH`;
  - tipos con vigencia (FECHADESDE y FECHAHASTA completas);
  - DESCRIPCION activada: textos largos, acentos, ñ y saltos de línea;
  - legajos con ceros iniciales y `legajoFinnegans` distinto del interno;
  - varias filas del mismo legajo y código en un período;
  - reexportación (nueva versión) del mismo período: comportamiento de Finnegans ante duplicados o reemplazo;
  - exportación filtrada por empleado (D14);
  - un archivo con varios empleados y tipos.

### 23.3 Estado de las migraciones en Production (corrección del 2026-12-23)

- **Dato desactualizado.** La lectura de solo lectura del 2026-12-18 (93 de 95 migraciones aplicadas, pendientes solo las dos de FN, 0 lotes Finnegans) describía Production **antes** de que FN llegara a `main`. No debe usarse como estado actual, ni para planificar FN6-2.
- **Qué cambió desde entonces (verificado en Git).** El código de FN (PR #71 y #75) está en `main` desde el merge `078fed4` (PR #78, 2026-12-21). Según `docs/GIT_WORKFLOW.md`, el deploy de Production es manual y su pre-deploy ejecuta `prisma migrate deploy`.
- **Qué no está verificado.** Si ese deploy se hizo, si las migraciones `20261218120000_finnegans_import_format` y `20261218150000_finnegans_export_batch_scope` están aplicadas en Production, sus checksums y si ya existen lotes Finnegans allí.
- **Pendiente.** Verificación efectiva de solo lectura (`_prisma_migrations`, checksums y conteo de lotes), con autorización aparte. Es requisito antes de aplicar en Production cualquier migración de FN6 (FN6-2).

## 24. FN6 — Exportación independiente y selectiva de novedades (2026-12-23)

**Rama:** `feat/finnegans-selective-export` (worktree aislado, desde `origin/pre-development` `0d6fa0a`). **Nivel:** R2 (contrato con un sistema externo, contrato de API, concurrencia, una migración aditiva en FN6-2). **Cupo Codex:** hasta 3 `/codex:review` en la fase; recomendados al cerrar FN6-3 y FN6-4.

### 24.1 Diagnóstico (FN6-0)

| # | Situación anterior | Dónde |
|---|---|---|
| H1 | El cierre `CERRADO` era un bloqueo por fila (`CLOSURE_NOT_APPROVED`) y la exportación era todo o nada (`FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED`, o `FINNEGANS_EXPORT_NOT_READY` con una sola fila incompleta). | `finnegansExport.readiness.ts`, `finnegansExport.service.ts::assertDatasetReady` |
| H2 | La unidad de exportación era el período completo (o un legajo, D14); hash, huella y diff, sobre el conjunto. | `exportDefinitive` |
| H3 | Motivo por lote: cualquier lote previo del período lo exigía, aunque la selección fuera nueva. | `hasAnyBatch`, `afterCreate` |
| H4 | Sin estado por novedad: `lastExport.sameAsCurrent` y el diff comparan lotes completos; con lotes parciales pierden sentido. | `getPreview`, `finnegansExport.diff.ts` |
| H5 | La configuración congelada se usaba aunque el cierre estuviera `ABIERTO` (la reapertura conserva el snapshot). | `withPeriodFinnegansConfig` |
| H6 | La concurrencia descansaba en que todo estuviera `CERRADO`: el lock compartido del exportador no excluye a otros escritores. | `exportDefinitive` (transacción) |
| H7 | Se leía el `snapshot` completo del cierre para usar sólo `snapshot.finnegans`. | `findClosuresForExport` |
| H8 | `take: 10000` recortaba en silencio las candidatas. | `findExportableNovelties` |

### 24.2 Decisiones aprobadas (2026-12-23)

| # | Decisión |
|---|---|
| D15 | El cierre mensual deja de ser un bloqueo. Los demás bloqueos (configuración, cantidad, revisión pendiente) aplican por fila: una fila bloqueada no impide exportar las demás. Se retiran `CLOSURE_NOT_APPROVED`, el estado `CIERRE_PENDIENTE` y el error `FINNEGANS_MONTHLY_CLOSURE_NOT_APPROVED`. |
| D16 | La configuración congelada vale sólo con cierre `CERRADO`; `ABIERTO` o sin cierre usan la vigente (la que congelará el próximo cierre). |
| D17 | Las novedades con rango en curso o futuro se pueden exportar, con aviso (`rangeInProgress`: la fila termina hoy o después, fecha de Argentina). |
| D18 | Exportación por selección: `noveltyIds` obligatorio y endpoint de revisión `POST /novelties/export/review` (solo lectura) que devuelve advertencias, desglose y huella de la selección (FN6-3). |
| D19 | El historial reemplaza el diff entre lotes por la composición de cada lote: nuevas, reexportadas sin cambios, reexportadas con cambios (FN6-3). |
| D20 | Columna nullable `FinnegansExportBatch.selectionHash` (migración aditiva, sin backfill) para la identidad idempotente de la selección (FN6-2). |

Requisitos adicionales del mismo día:

- **Terminología.** "Exportada" significa incluida en un archivo generado; nunca que Finnegans la importó. El backend no registra importaciones efectivas y ningún dato ni texto lo sugiere.
- **Historial conservado.** Las novedades rechazadas o eliminadas después de exportarlas siguen visibles (`retired`); las filas de los lotes no se modifican ni se borran (la eliminada queda con `noveltyId = null`, como ya establecía 15L.4).
- **Sin recorte silencioso.** Más de 10.000 candidatas → `422 FINNEGANS_EXPORT_TOO_MANY_CANDIDATES`.
- **Rendimiento y Network Transfer.** Sin N+1, lecturas mínimas, estado por novedad en una consulta agregada.
- **Fuera de alcance.** Cierre mensual, fichadas, rotaciones y cálculos de horas no se modifican.

### 24.3 Etapas

| Etapa | Contenido | Estado |
|---|---|---|
| FN6-0 | Diagnóstico y decisiones (§24.1–§24.2); corrección de Production (§23.3) | Hecha (2026-12-23) |
| FN6-1 | Backend de lectura: D15, D16, lectura parcial del snapshot, estado por novedad, historial de retiradas, D17, sin recorte silencioso | Hecha (2026-12-23), commit local `64c6133`; §24.4 |
| FN6-2 | Migración `selectionHash` (D20) con `.down.sql`, inventario `--config=fn6` e integración de migración | Hecha (2026-12-23), commit local `38024b9`, solo PostgreSQL local; §24.6 |
| FN6-3 | Exportación selectiva: `noveltyIds`, `/review`, motivo sólo si la selección incluye ya exportadas, confirmación `acknowledgePreviouslyExported`, huella con el estado de exportación, lock por período + `Novelty FOR SHARE`, idempotencia con `selectionHash`, auditoría y composición del historial (D19) | Hecha (2026-12-23), commit local `c16d0dc`, con las correcciones de la primera `/codex:review`; §24.7 |
| FN6-4 | Frontend: selección (por defecto, exportables nuevas), filtros (todas, sin exportar, exportadas, modificadas), aviso de rango en curso, retiradas, modal de confirmación, historial | Hecha (2026-12-23), con las correcciones de la segunda `/codex:review` (2/3), commit local `7acf893`; §24.8 |
| FN6-5 | Documentación final, Neon Development e importación real parcial y de reexportación en Finnegans | Migración aplicada en Development (2026-12-28); mejoras de las pruebas funcionales (corrección desde la fila, vigencia de un día, códigos) implementadas sin commit; cierre (vuelta con la selección, cobertura, integraciones reales) en §24.11; hallazgos de la revisión final de Codex corregidos en §24.12; cantidad exacta al corregir en §24.13; aprobación funcional en §24.14; importación en Finnegans pendiente; §24.9–§24.14 |

### 24.4 FN6-1 — Registro

**Cambios (backend, módulo `finnegans-export`):**

- `finnegansExport.readiness.ts`: sin `closureApproved`, `CLOSURE_NOT_APPROVED` ni `CIERRE_PENDIENTE` (D15). `readiness.ready` sigue siendo "todas las filas listas".
- `finnegansExport.rows.ts`: los constructores de filas ya no reciben el estado del cierre; se retira `hasNonClosureBlocker`.
- `finnegansExport.service.ts`:
  - `withPeriodFinnegansConfig` usa la configuración congelada sólo con cierre `CERRADO` (D16, con `isMonthlyClosureApproved`, sin cambios en el módulo de cierres).
  - `assertDatasetReady` ya no emite el error de cierre.
  - `buildDataset` rechaza más candidatas que el límite (`422`).
  - `getPreview` suma por fila `exportable`, `reasonCodes`, `rangeInProgress` y `exportState`, y en la respuesta `exportBatches` y `retired`. El estado se consulta en paralelo con el dataset.
- `finnegansExport.repository.ts`: `FINNEGANS_EXPORT_CANDIDATE_LIMIT` (10.000; se pide uno más); `findClosuresForExport` en SQL que devuelve `{ finnegans }` sólo para cierres `CERRADO` (el resto del snapshot no viaja); `findNoveltyStatuses` para las retiradas.
- `finnegansExport.batch.repository.ts`: `findLatestExportsByNovelty`, una consulta con `DISTINCT ON` que devuelve por novedad la última fila del período, la cantidad de archivos distintos y la fecha y el usuario del lote. El período sale del lote, así que otros meses no cuentan (MONTHLY_SPLIT incluido). Las filas de novedades eliminadas se agrupan por legajo interno, código, detalle, vigencia y valor.
- `finnegansExport.exportState.ts` (nuevo, puro): `NEW` / `EXPORTED` / `MODIFIED` comparando las columnas del formato de importación salvo `FECHAAPLICACION` (contra `LEGACY_V1`, sólo las comunes); motivos de retiro `REJECTED`, `DELETED`, `NOT_APPROVED`, `NO_LONGER_EXPORTED`; lotes referenciados una vez.

**Contrato:** cambios aditivos en la vista previa y retiro de un error (`docs/BACKEND_API_CONTRACTS.md`). El frontend no cambia en esta etapa; sigue funcionando y deja de recibir `CIERRE_PENDIENTE`.

**Consultas de la vista previa:** novedades, cierres y cobertura (como antes), último lote y estado por novedad en paralelo, y una consulta de estados sólo si hay retiradas. Ninguna por fila.

**Pruebas:**

- Unitarias nuevas: `finnegansExport.exportState.test.ts` (estados, layouts, retiradas, lotes referenciados).
- Unitarias actualizadas o agregadas: readiness, filas, repositorio (SQL de cierres y límite) y servicio (D15 en vista previa y exportación, D16 con cierre reabierto, reapertura concurrente, límite con y sin exceso, estado por novedad, filas bloqueadas, D17 con reloj simulado, retiradas).
- Integración (PostgreSQL 18 local, base limpia con el historial completo de migraciones, como en CI):
  - `finnegansExport.integration.test.ts`: reapertura concurrente sin configuración congelada (exporta) y con ella (`409 CONTENT_CHANGED`, sin lote).
  - Bloque FN6: sin cierre, cuenta por novedad y período con MONTHLY_SPLIT, modificada y reexportada, rechazada y eliminada con el historial intacto, y SQL de cierres.
  - `noveltyCoverage.integration.test.ts`: expectativas del estado de fila sin cierre.

**Verificación:** `tsc` limpio; módulo 295 unitarias; integraciones 53/53 (`finnegansExport` + `noveltyCoverage`); suite completa del backend 5.211 OK (608 omitidas por falta de base); `build` OK. El clúster temporal se eliminó.

**Limitaciones vigentes hasta FN6-3 (la rama no se integra antes):**

- La exportación definitiva sigue siendo de todo el período (o un legajo) y el motivo, por lote.
- Con períodos abiertos, la relectura bajo bloqueo detecta cambios previos, pero no impide que una novedad cambie entre la relectura y el commit (H6). Lo resuelven el lock por período y `Novelty FOR SHARE` de FN6-3.
- `rangeInProgress` sólo se informa; el aviso visible llega en FN6-4.

### 24.5 Migraciones

- FN6-1 no necesita migración: el estado por novedad, la fecha, el usuario y la detección de cambios salen de `FinnegansExportBatchItem` (`noveltyId`, columnas) y `FinnegansExportBatch` (`period`, `createdAt`, `createdByUserId`), con los índices existentes (`item(noveltyId)`, `item(batchId)`, `batch(period, version)`).
- FN6-2 (D20): `selectionHash TEXT NULL`, aditiva, sin backfill (§24.6). Antes de aplicarla en Production hay que cumplir §23.3.

### 24.6 FN6-2 — Migración `selectionHash` (D20)

**Migración** `20261223120000_finnegans_export_batch_selection`:

- `ALTER TABLE "FinnegansExportBatch" ADD COLUMN "selectionHash" TEXT`: nullable, sin default ni backfill. Los lotes existentes (todo el período o un legajo, D14) quedan en NULL y no cambian; sus filas, que regeneran cada archivo, tampoco.
- `FinnegansExportBatch_selection_hash_format_check`: NULL o SHA-256 hex en minúsculas (`^[0-9a-f]{64}$`).
- Sin índice: la idempotencia busca por `idempotencyKey` (único); nadie consulta por `selectionHash`.
- **Decisión de diseño.** Se descartó un CHECK que impidiera guardar a la vez `scopeEmployeeId` y `selectionHash`: al revertir D14 (`DROP COLUMN "scopeEmployeeId"`), PostgreSQL lo borraría en silencio y la migración seguiría figurando como aplicada. Esa exclusividad la valida el servicio en FN6-3. Así, la restricción de FN6 mira sólo su propia columna y es independiente del orden en que se reviertan FN2 y D14.
- `schema.prisma`: `FinnegansExportBatch.selectionHash String?`.

**Rollback** `prisma/rollbacks/20261223120000_finnegans_export_batch_selection.down.sql`:

- Corre en una sola transacción, con `LOCK TABLE … ACCESS EXCLUSIVE`.
- Aborta sin cambios si algún lote guarda una selección: perderla convertiría ese lote en «todo el período» y rompería la idempotencia.
- Si no hay selecciones, quita la columna (el CHECK cae con ella) y la fila de `_prisma_migrations`.
- Orden recomendado: inverso al de aplicación.

**Inventario de conservación:** `--config=fn6` (`FINNEGANS_EXPORT_SELECTION_CONFIG`). Preserva las mismas tablas que FN3 y declara sólo la columna nueva, que debe quedar sin valores.

**Pruebas:**

- Unitarias del inventario: la configuración `fn6` y su registro.
- `finnegansExport.service.test.ts`: el lote de ejemplo incluye `selectionHash: null`.
- Integración nueva `finnegansExportSelection.migration.integration.test.ts` (variable `FINNEGANS_EXPORT_SELECTION_IT_DATABASE_URL`, agregada a CI con su base clonada). Parte de lotes históricos ficticios: uno `LEGACY_V1`, uno en formato de importación con fecha y descripción, uno filtrado por legajo (D14) y uno vacío, con auditoría. Verifica:
  - rollback, inventario previo, deploy e inventario posterior: `compare` ok, solo la migración nueva, 0 tablas cambiadas y la columna nueva sin valores;
  - las filas de cada lote (las que leen el historial y la descarga del archivo original) idénticas antes y después;
  - los lotes previos en NULL y el lote D14 con su alcance intacto;
  - el CHECK rechaza mayúsculas, longitudes 63 y 65 y caracteres no hex, y acepta un hash válido;
  - el rollback aborta mientras haya una selección y, sin selecciones, revierte conservando los lotes y quita la fila de migración y la restricción.

**Validación (PostgreSQL 18 local descartable):**

- `migrate-clean-database.ts`: historial completo (96 migraciones) sobre una base vacía, `migrate status` al día y `migrate diff` vacío contra `schema.prisma`.
- Integraciones 61/61: selección (nueva), alcance D14, formato FN2, exportación FN3/FN6 y cobertura de novedades. Las suites de rollback de FN2 y D14 pasan con FN6 aplicada.
- Después de la restauración, la base queda al día, con 96 migraciones y los dos CHECK de `FinnegansExportBatch`.
- `tsc` limpio, suite completa del backend 5.212 OK, `build` OK. El clúster se eliminó al terminar.

**Neon:** no se aplicó. Development y Production requieren autorización aparte, con inventario `--config=fn6` antes y después. En Production, además, hay que verificar antes su estado de migraciones (§23.3).


### 24.7 FN6-3 — Exportación selectiva (backend)

**Contrato** (detalle en `docs/BACKEND_API_CONTRACTS.md`, "Finnegans novedades"):

- `POST /novelties/export/review` (nuevo, solo lectura, RRHH): recibe `{ period, format, applicationDate?, noveltyIds }` y devuelve `selectionHash`, `confirmationFingerprint`, `composition`, `rangeInProgressCount`, `requiresReexportConfirmation` y las filas exactas que se guardarán (`rows`; en XLS, `import` con avisos y advertencias).
- `POST /novelties/export`:
  - Exige `noveltyIds` (1 a 10.000 UUID, sin repetidos) y la huella de la revisión en todos los formatos.
  - Suma `acknowledgePreviouslyExported`.
  - Rechaza `employeeId` (`400 FINNEGANS_EXPORT_SCOPE_WITH_SELECTION`, D20).
- Confirmación y motivo sólo cuando la selección incluye novedades ya incluidas en archivos del período: `409 FINNEGANS_EXPORT_REEXPORT_CONFIRMATION_REQUIRED` (`details.composition`) y `400 FINNEGANS_EXPORT_REASON_REQUIRED`. Que el período ya tenga lotes no basta (H3).
- Errores nuevos:
  - `409 FINNEGANS_EXPORT_SELECTION_NOT_EXPORTABLE` (`details.noveltyIds`);
  - `details.noveltyIds` en `FINNEGANS_EXPORT_NOT_READY`.
- Errores retirados: `FINNEGANS_EXPORT_WARNINGS_CONFIRMATION_REQUIRED` (inalcanzable: la huella es obligatoria y cubre las advertencias).
- La preview ya no devuelve `import.confirmationFingerprint`.
- `composition` en el POST, el listado y el detalle del historial (D19). `isReexport` sigue siendo `version > 1`.

**Huella V2** (`FINNEGANS_CONFIRMATION_V2`): suma `selectionHash` y, por fila, `fileCount`, `lastBatchId`, nombre y detalle. Una exportación concurrente que incluye la misma novedad cambia la huella de la otra.

`computeSelectionHash`: SHA-256 de `FINNEGANS_SELECTION_V1` y los ids únicos ordenados.

**Transacción de exportación**, en este orden:

1. `User FOR SHARE`.
2. Lock de asesoría por período (`finnegans-export:<período>`).
3. Locks compartidos de los cierres de la selección.
4. `Novelty` y luego `NoveltyType` de la selección, `FOR SHARE` y en orden por id.
5. Relectura de la selección y comparación de la huella.
6. Límites XLS y regla de reexportación.
7. Escritura de las filas releídas.

Por qué no hay interbloqueo con los escritores de novedades:

- Los escritores (`guardNoveltyMutation`) toman cobertura, después cierre compartido y después `UPDATE Novelty`, y la exportación no pide nada que ellos tengan.
- El cambio de tipo con recálculo bloquea `NoveltyType` y escribe sólo `NoveltyDayCoverage` y `MonthlyTimeClosure`, con locks de cierre compartidos.

Se mantiene READ COMMITTED.

**Consultas** (sin N+1, ninguna por fila):

- Revisión y relectura: dataset filtrado por ids y última exportación por novedad, en paralelo (`= ANY(ids)`).
- Historial: composición en memoria con los lotes que ya lee.
- Detalle o reintento: una consulta agregada con `beforeVersion`.

**Riesgos residuales:**

- Los datos del legajo y la cobertura diaria no se bloquean: un cambio entre la relectura y el commit se ve como `MODIFIED` en la próxima exportación.
- `lastExport.sameAsCurrent` de la preview queda heredado (compara lotes completos).
- El frontend vigente deja de poder exportar (400 sin `noveltyIds` ni huella) hasta FN6-4: la rama no se integra antes.

**Pruebas:**

- Unitarias:
  - hash (V2 y selección);
  - estado y composición (`exportState`);
  - repositorios (filtros SQL y locks);
  - schemas;
  - routing: revisión 200/400/403, 10.000 ids aceptados y 10.001 rechazados con el límite de 1 MiB, huella obligatoria;
  - servicio: reglas de reexportación, orden de locks, cambios bajo lock, ganador idempotente, D20 y revisión.
- Integración `finnegansExport.integration.test.ts`, reescrita al flujo de selección:
  - misma selección con keys distintas;
  - misma novedad en paralelo (una v1 y `CONTENT_CHANGED`);
  - edición, rechazo, eliminación y cambio de tipo durante la exportación;
  - prueba de que la exportación retiene `FOR SHARE` (escrituras con `lock_timeout` fallan hasta el rollback);
  - identidad D20 (key heredada, lote D14, selecciones distintas con la misma key);
  - selecciones disjuntas en paralelo (v1 y v2 sin motivo);
  - composición en el historial.
- `noveltyCoverage.integration.test.ts`: exporta con revisión previa; la revisión pendiente responde `COVERAGE_REVIEW_PENDING` en la revisión y en el POST.

**Verificación (PostgreSQL 18 local descartable, historial completo de migraciones):**

- `tsc` limpio y `build` OK.
- Módulo: 342 unitarias.
- Suite completa del backend: 5.259 OK, 615 omitidas por falta de base.
- Integraciones 65/65:
  - exportación 28/28, en tres corridas seguidas;
  - cobertura 29/29;
  - migraciones de selección, alcance D14 y formato FN2, 8/8.
- Sin cambios de esquema ni migraciones. Neon no se tocó.

**Correcciones de la primera `/codex:review` (1/3 de la fase):**

- **P1. La confirmación no mostraba lo que se exporta.**
  - Antes: `/review` devolvía sólo el desglose y las advertencias. Si una novedad cambiaba entre la vista previa y la revisión, el POST aceptaba la huella y exportaba valores que RRHH no había visto.
  - Ahora: `/review` devuelve `rows` (y en XLS `import`), armadas con los mismos snapshots que cubre la huella y con las mismas funciones que la respuesta del POST, el reintento y el historial (`toExportRowFromSnapshot`, `importFromSnapshots`).
  - La huella suma nombre y detalle, así que cubre cada campo que se guarda por fila. Si el POST acepta la huella, guarda y responde exactamente lo revisado. Un cambio después de la revisión, aunque sea sólo de un dato visible, da `409 CONTENT_CHANGED`.
  - Se retiran `warnings` y `rowWarnings` de la revisión: quedan en `import`.
  - El consumo previsto en FN6-4 está en `docs/BACKEND_API_CONTRACTS.md` (revisión de la selección).
- **P2. La recuperación por key ocultaba un 403.**
  - Antes: la recuperación del lote ganador se hacía ante cualquier `AppError`, incluido el 403 de la revalidación.
  - Ahora: sólo se recupera ante `409 CONTENT_CHANGED`, el único rechazo que puede causar un pedido simultáneo con la misma key. Su lote incluye las mismas novedades y cambia `fileCount`/`lastBatchId` en la huella, en la validación previa o bajo el bloqueo.
  - Toda respuesta con un lote ya guardado (atajo, ganador, carrera por la key) vuelve a leer rol y estado del usuario: `findUserAccess`, sin lock; dentro de la transacción, `FOR SHARE`. Así también se cubre el caso en que el `CONTENT_CHANGED` ocurre antes de la transacción y la revalidación de permiso nunca llega a correr.
  - La consulta del usuario pasó al repositorio.
- **Pruebas agregadas:**
  - Huella: cada campo de la fila la cambia.
  - Repositorio: `findUserAccess` con y sin lock.
  - Servicio:
    - la revisión devuelve las filas que se guardan y responden (XLS, XLSX y CSV);
    - vista previa → cambio → revisión → exportación;
    - revisión → cambio de columna o de nombre → 409, y la revisión nueva exporta exactamente lo revisado;
    - 403 bajo el bloqueo con un lote ganador (sin buscarlo);
    - `CONTENT_CHANGED` previo con ganador, con y sin permiso;
    - atajo con usuario revocado, inactivo o inexistente;
    - errores propios no recuperados.
  - Integración (PostgreSQL):
    - vista previa → cambio → revisión → exportación, con creación, respuesta e historial idénticos a la revisión;
    - revisión → cambio → 409 y nueva revisión;
    - cambio de nombre → 409;
    - dos pedidos con la misma key: el permiso de uno se revoca, sin confirmar, mientras espera su fila; el otro crea el lote; al confirmarse la revocación, el primero recibe 403. Su reintento con la key recibe 403 y el usuario con permiso recibe el mismo lote. Se usan dos usuarios porque, con uno solo, el lock de la fila no separa los dos pedidos; ese camino lo cubren las unitarias.
  - Mutaciones manuales: con la recuperación anterior, o sin nombre ni detalle en la huella, las pruebas nuevas de integración fallan.
- **Verificación:**
  - `tsc` limpio y `build` OK.
  - Módulo: 366 unitarias.
  - Suite completa del backend: 5.285 OK, 619 omitidas por falta de base.
  - Integración en PostgreSQL 18 local descartable, con el historial completo: exportación 32/32 en tres corridas seguidas; cobertura 29/29.
  - Las suites de migración no se repitieron: no hay cambios de esquema.

### 24.8 FN6-4 — Interfaz de exportación selectiva

Sin cambios de backend, contrato ni esquema. Neon no se tocó.

**Pantalla (`FinnegansExportPage`):**

- Indicadores: sin exportar, modificadas, exportadas y no exportables.
- Pestañas Sin exportar (inicial), Modificadas, Exportadas y Todas, con sus conteos; búsqueda por legajo, persona, código o detalle.
- Selección individual, de las visibles (casilla general con estado intermedio), «Elegir sin exportar», «Elegir todas» y «Limpiar». Por defecto quedan elegidas las exportables sin exportar; vuelve a ese estado con otro período y después de generar un archivo. Al actualizar la vista previa se conserva lo elegido que sigue siendo exportable. Se informa cuántas elegidas no se ven con el filtro.
- Cada fila muestra en cuántos archivos salió, la última versión, su fecha y quién la generó. Una novedad no exportable tiene la casilla deshabilitada y el motivo en texto (sin códigos).
- Avisos: rango en curso (D17), elegidas ya exportadas (anticipa la confirmación) y límites del XLS sobre lo elegido.
- «Exportadas que ya no corresponden»: las retiradas, con la aclaración de que generar el archivo no las quita de Finnegans.
- Historial: la etiqueta y el resumen salen de la composición (D19); el diff contra la versión anterior ya no se muestra porque compara selecciones distintas.
- Texto de la pantalla: «Exportada» significa incluida en un archivo generado acá; la importación en Finnegans es aparte y la app no la registra.

**Revisión y archivo (`FinnegansReviewModal`):**

- «Revisar y generar» llama a `/review` y el modal muestra `review.import.rows` con las nueve columnas, nunca la vista previa. Marca «Cambió» en las filas que difieren de lo que se veía al elegir.
- La confirmación de reexportación y el motivo aparecen sólo si `requiresReexportConfirmation`. La confirmación vale para la huella de esa revisión; las descripciones vuelven a ocultarse con cada revisión.
- Cada revisión crea su `idempotencyKey`. Doble clic: una sola llamada. Sin respuesta o con 5xx, el modal queda abierto con «Reintentar», que reenvía el mismo pedido con la misma key; el motivo y la confirmación quedan fijos.
- `CONTENT_CHANGED` o `IDEMPOTENCY_KEY_CONFLICT`: se descartan las filas revisadas y se pide «Revisar de nuevo» (revisión y key nuevas). `SELECTION_NOT_EXPORTABLE` o `NOT_READY`: se cierra la revisión, se actualiza la vista previa y la selección se poda con ella (no depende de `details`, que en producción no viaja).
- El archivo sale de `import.rows` de la respuesta del POST. Si la descarga falla, se informa que la versión quedó registrada y se descarga desde el historial.

**Verificación:**

- Frontend: `tsc -b` limpio, 169 archivos y 2.109 pruebas OK (con las correcciones de abajo), `build` OK. Pruebas nuevas: página (selección, filtros, revisión, reexportación, doble clic, reintento con la misma key, `CONTENT_CHANGED`, poda, errores sin códigos, historial, período, fecha y privacidad), reglas puras (`finnegansSelection.test.ts`) y servicio.
- El presupuesto del bundle inicial (`performance:check`, 400.000 B) ya fallaba antes de FN6-4: 476.616 B en `c16d0dc`; con FN6-4, 477.359 B (+743 B de CSS). La pantalla sigue en su chunk diferido y `xlsx` sigue fuera del bundle inicial.
- Backend sin cambios: suite completa 5.346 OK, con integración de exportación (32) y cobertura (29) en PostgreSQL 18 local descartable.
- QA visual con Playwright contra instancias propias (backend, frontend y base local con datos sintéticos): 1366×768, 1440×900, 1920×1080, tablet y mobile sin desborde horizontal ni errores de consola. A 1366 las tablas de la pantalla entran sin desplazamiento; el modal desplaza la tabla de nueve columnas dentro de su contenedor. Primera exportación y reexportación con motivo de punta a punta; el doble clic generó un solo POST.

**Correcciones de la segunda `/codex:review` (2/3 de la fase):**

- **P2-1. Cambios concurrentes que no tocan el archivo.** «Cambió» comparaba sólo las nueve columnas: una exportación de otra persona o un cambio de nombre o detalle pasaban sin marca y, al cancelar, la tabla seguía mostrando el estado viejo. Ahora compara todo lo visible (columnas, persona, detalle, aviso, rango en curso y estado de exportación) y, si hubo diferencias, cancelar actualiza la vista previa.
- **P2-2. Cobertura en revisión.** `COVERAGE_REVIEW_PENDING` (que el backend valida antes que la huella) se trataba como bloqueo y dejaba la fila elegida y la revisión vigente. Ahora descarta la revisión, actualiza la vista previa (la fila pasa a no exportable y sale de la selección) y muestra el mensaje del servidor.
- **P2-3. Selección manual.** Una fecha fuera de rango o un error al cargar la vista previa vaciaban la selección. Ahora se conserva y se poda recién con la próxima vista previa válida.
- **P2-4. Actualización del período.** Mientras llega la vista previa nueva, la tabla anterior sigue visible pero la selección queda bloqueada (casillas y acciones). Un aviso debajo de los filtros indica la actualización y la tabla queda atenuada (`aria-busy`).
- **Pruebas:** 14 nuevas (página y reglas puras), entre ellas exportación concurrente con cambio de nombre, cobertura al revisar y al generar (con revisión y key nuevas después), fecha inválida, error y reintento, y bloqueo durante la actualización. Con el comportamiento anterior, las 14 fallan.
- **Playwright** (instancias propias, base local): actualización lenta del período (aviso y bloqueo), fecha inválida y error de carga con reintento (la selección manual se conserva), exportación real desde otra pestaña más cambio de nombre en la base antes de revisar (el modal marca las dos filas y cancelar actualiza la tabla). La cobertura en revisión se simuló con un 409 del backend interceptado (armar días en revisión reales excede este QA). Sin errores de consola fuera de los provocados.

### 24.9 FN6-5 — Neon Development (2026-12-28)

Autorizado por el usuario sólo para Development; Production fuera de alcance. Sin exportaciones de prueba automáticas y sin borrar registros.

- **Identidad.** Proyecto `solitary-scene-44555429`, rama `development` (`br-dark-resonance-aib3a9t0`, no es la rama por defecto), endpoint `ep-gentle-resonance-aiftcbel`, base `neondb`. Se revalidó con la API de Neon justo antes de migrar. Las lecturas usan el pooler y `migrate` el host directo; un lanzador en memoria verifica el host del pooler, lo cambia por el directo y no imprime credenciales.
- **Antes de migrar:**
  - 95 de las 96 migraciones aplicadas; pendiente sólo `20261223120000_finnegans_export_batch_selection`, sin migraciones aplicadas que falten en el repositorio;
  - `checksums`: sólo las dos diferencias conocidas de B1 (§23.1);
  - 3 lotes Finnegans (los de FN5), `selectionHash` ausente;
  - inventario `--config=fn6`: 45 tablas, integridad en 0.
- **Compatibilidad con lo desplegado.** El SHA de Render staging sólo se ve en su panel. El compute de Development estaba inactivo desde el 2026-12-23, así que no había backend conectado. El backend de `origin/development` (igual a `0d6fa0a`) no tiene SQL crudo sobre `FinnegansExportBatch` y Prisma lista las columnas: la columna nueva admite NULL, sin default, y su CHECK acepta NULL, así que un backend anterior sigue funcionando. Matiz semántico: un backend sin FN6 vería los lotes selectivos como versiones de todo el período (diff y «igual a la anterior»).
- **`migrate deploy`:** aplicó sólo la migración de FN6; `migrate status` informa «up to date» con 96.
- **Después de migrar:**
  - `compare --config=fn6`: `ok`, 0 tablas preexistentes con cambios, sólo la migración nueva, ninguna migración previa alterada, la columna nueva sin valores e integridad en 0;
  - `checksums`: sin pendientes y sólo B1, que no se modificó;
  - `selectionHash` `text` NULL y `FinnegansExportBatch_selection_hash_format_check` validado; 3 lotes, ninguno con selección.
- **Rollback.** `prisma/rollbacks/20261223120000_finnegans_export_batch_selection.down.sql`. Aborta en cuanto exista un lote selectivo (§24.6): las pruebas funcionales lo dejan bloqueado salvo que se borren esos lotes, lo que requiere decisión aparte.
- **Pruebas funcionales.** Backend local en 4064 (`tsx --env-file`, `AUTOMATIC_JOBS_ENABLED=false` y `CLOCK_POSTPROCESS_WORKER_ENABLED=false`, `CORS_ORIGIN=http://localhost:5194`) y frontend en 5194 (`VITE_API_URL=http://localhost:4064/api`). Salud con la base OK y preflight de CORS aceptado sólo para 5194. No puede correr a la vez otro backend con jobs contra Development (`PUBLIC_STAGING_PLAN.md`).
- **Evidencia.** Fuera del repositorio, en `backups/fn6/`, con permisos 600: checksums, inventarios, comparación y logs de `migrate status` y `deploy`.
- **Pendiente.** Pruebas del usuario (selección, reexportación con motivo, historial), importación real parcial y de reexportación en Finnegans, y Production: verificación de §23.3 antes de cualquier migración de FN6.

### 24.10 FN6-5 — Mejoras de las pruebas funcionales (2026-12-28)

Pedidas durante las pruebas en Development: las filas no exportables mostraban el motivo sin una acción para resolverlo, algunas novedades de un día quedaban sin fecha hasta y los códigos Finnegans se cortaban en dos líneas. Sin migración ni cambios de datos.

**Corregir desde la fila (frontend + lectura nueva):**

- Cada fila de la vista previa trae `fixes` (`NOVELTY`, `NOVELTY_TYPE`), calculado en el backend con `blockFixes` (`finnegansExport.readiness.ts`) a partir de los motivos y del tipo:
  - código o unidad faltantes → configuración del tipo;
  - cantidad faltante → la novedad si el tipo la carga (horas en tipos con horas; días, que el backend calcula con las fechas, en el resto); si no, es una unidad mal configurada en el tipo;
  - fecha hasta faltante → la novedad (tipo con rango);
  - motivos de cobertura → sin acción (se resuelven en Gestión horaria o con el recálculo). Superado en §24.11: `COVERAGE`, con acceso a Gestión horaria.
- «Corregir novedad» abre el **mismo formulario de carga** (`NoveltyModal`) en modo corrección. No existía un formulario de edición: el backend ya tenía `PATCH /api/novelties/:id` («Corregir», mismas validaciones que el alta, recálculo de cobertura, auditoría y `PERIOD_CLOSED`), pero ninguna pantalla lo usaba. En este modo:
  - persona y tipo quedan fijos;
  - los campos se precargan con lo guardado (`toDate` nulo = vacío);
  - la documentación ya guardada no se vuelve a pedir;
  - la hora sobre la que aplica se conserva aunque el legajo ya no la tenga habilitada;
  - si el rol no puede cargar el tipo, avisa y no ofrece guardar.
- `GET /api/novelties/:id` (nuevo, sólo lectura, mismo alcance que `PATCH`) trae la novedad para precargarla; la persona sale de `GET /api/employees/:id`.
- Después de guardar se actualiza la vista previa y se conserva la selección manual (`selectionAfterCorrection`, hoy `selectionAfterFix`, §24.11). La novedad corregida se elige sola sólo si quedó exportable y nunca salió en un archivo: una ya exportada no se elige sola.
- «Configurar tipo» abre `/configuracion/tipos-novedades/:id` en la **misma pestaña**. La sesión vive en `sessionStorage` (por pestaña), así que una pestaña nueva pedía iniciar sesión de nuevo; al volver, la vista previa se recargaba con la selección por defecto (corregido en §24.11).
- Las acciones usan el patrón `.table-link` de las tablas (con `.button` la columna «Estado» desbordaba la tabla a 1366 px).

**Novedades de un día sin fecha hasta (investigación):**

- `toDate` nulo significa siempre un solo día. Lo dicen la carga (`noveltyLoad.ts`: «vacío = un solo día; nunca un rango abierto») y todo el sistema (motor de cobertura §12.9).
- Llega a la exportación por dos caminos:
  1. un tipo **sin rango** (`allowsDateRange = false`), cuyo alta guarda siempre `toDate = null` (`normalizeCreateInput`);
  2. un tipo **con rango** cargado con «Hasta» vacío cuando todavía no exigía vigencia.
- El caso de Development es el 2. Los 15 casos están en tipos con rango y se cargaron antes de que su tipo pasara a exigir vigencia.
- **Normalización (sólo lectura, al exportar):** en un tipo sin rango, la vigencia conocida es `fromDate` (`knownValidityTo` en `finnegansExport.rows.ts`), así que Fecha hasta = Fecha desde y la fila deja de bloquearse. Antes, esas novedades nunca podían exportarse si el tipo exigía vigencia, y corregirlas no servía porque el alta vuelve a guardar `null`.
- **En un tipo con rango no se completa** (Etapa 15L.3A §11/§12): puede ser un dato anterior a §12.9, cuando un `toDate` nulo podía leerse como rango abierto. Se corrige la novedad con «Corregir novedad», que exige «Hasta» si el tipo exige vigencia.
- Sin efecto sobre lo ya exportado: las filas afectadas estaban bloqueadas (nunca salieron en un archivo) y los hashes y la huella usan columnas explícitas.

**Códigos Finnegans en una línea:** `.table-shell` fuerza `white-space: normal` y `overflow-wrap: anywhere` con `!important` en cada celda, así que `.finnegans-nowrap` no tenía efecto en las `td` y códigos como `FINN_LCT_7072` se partían. Las celdas de código, legajo y las columnas del modal de revisión pasan a la utilidad existente `cell-nowrap`; `.finnegans-nowrap` queda para los `span`.

**Verificación:**

- **Backend:**
  - pruebas nuevas de `blockFixes`, de la vigencia de un día (tipo sin rango listo, con rango bloqueado, estrategia explícita, sin vigencia sin fechas) y de `noveltiesService.get`;
  - suite completa 5.296 OK y `tsc` limpio.
  - Las integraciones no se corrieron: ninguna usa tipos con vigencia y los campos nuevos no entran en lo persistido. Se agregaron y corrieron en §24.11 (una aserción de cobertura que comparaba filas exactas de la vista previa tuvo que ignorar los campos nuevos).
- **Frontend:**
  - pruebas nuevas de la página (corregir, conservar la selección, no elegir una ya exportada, cancelar, 404, enlace al tipo, código en una línea), del modo corrección de `NoveltyModal`, de `selectionAfterCorrection`, de `correctionLoadValues` y del servicio;
  - suite completa 2.127 OK, `tsc -b` y `build` OK.
- **QA visual con Playwright** contra instancias propias (base local con datos sintéticos, códigos con el formato real):
  - corrección de punta a punta, con «Hasta» obligatoria y la selección manual conservada;
  - enlace al tipo en la misma pestaña con la sesión activa;
  - códigos en una línea (estilo computado y cajas de línea);
  - sin desborde horizontal a 1366, 1440, tablet y mobile, y sin errores de consola. La base de QA se eliminó. (La medición a 1366 se tomó sin filas con «Corregir novedad»; con ellas la tabla desbordaba 6 px: corregido en §24.11.)

**Pendiente:** commit (sin autorizar todavía). Una revisión Codex de FN6 queda en el cupo (1/3).

### 24.11 FN6-5 — Cierre: volver con la selección, cobertura e integraciones (2026-12-28)

Pedido antes de cerrar FN6. Sin migración ni cambios de datos; Neon no se tocó.

**Volver de «Configurar tipo» o de Gestión horaria con la misma vista:**

- Al seguir un enlace de corrección, la página guarda en `sessionStorage` (`utils/finnegansExportReturn.ts`, clave `finnegans-export:return`):
  - usuario, período, fecha de aplicación, pestaña y selección;
  - las novedades bloqueadas que resuelve esa corrección (`blockedByTheSameFix`): las del mismo tipo o las de la misma persona.
- Al volver (Atrás o el menú) se restaura **una sola vez** y siempre **con su propio período**: la selección nunca se aplica a otro período ni a otro usuario. Lo inválido se descarta entero. Sólo guarda identificadores y filtros (sin búsqueda ni datos personales); se borra al leerlo.
- La primera vista previa poda la selección como siempre y suma las novedades que se fueron a corregir sólo si quedaron exportables y **sin exportar** (`selectionAfterFix`, la misma regla que «Corregir novedad»).

**Bloqueos de cobertura:** `blockFixes` devuelve `COVERAGE` para `COVERAGE_REVIEW_PENDING` y `COVERAGE_MISSING`. La fila ofrece «Revisar cobertura», que abre `/horas/:employeeId?period=YYYY-MM` (Gestión horaria de la persona, con la cobertura por revisar) en la misma pestaña.

**Diseño:** los enlaces de corrección pueden partirse en dos líneas sólo si falta lugar, con el ícono alineado a la primera. Con una fila «Corregir novedad» la tabla desbordaba 6 px a 1366 px. Ahora no desborda a 1366, 1440, 1920, tablet ni mobile; a 1440 o más quedan en una línea.

**Corrección: permisos, cierres y documentación (verificado en el código y en PostgreSQL):**

- **Alcance:** fuera de `employeeAccessWhere`, `GET` y `PATCH` responden el mismo `404 NOVELTY_NOT_FOUND` y no cambian nada.
- **Roles de carga:** un rol que no puede cargar el tipo recibe `403 NOVELTY_LOAD_FORBIDDEN`; el formulario ya avisaba antes de guardar.
- **Validaciones:** son las del alta. Un tipo con rango que exige vigencia rechaza el `PATCH` sin «Hasta» (`400 NOVELTY_VALIDITY_REQUIRED`): nunca se completa la fecha.
- **Período cerrado:** un tipo que registra tiempo responde `409 PERIOD_CLOSED`, tanto en el período anterior como al mover la novedad a uno cerrado, sin cambios ni auditoría. Un tipo sin tiempo (`coverageMode NONE`) no cuenta para el cierre (regla vigente del motor de cobertura §6.3): se corrige y el snapshot del cierre queda igual. Lo exportado de ese mes la muestra «Modificada».
- **Documentación:** el `PATCH` no la pide ni la toca, así que el `EmployeeDocument` vinculado queda igual.
- **Contrato:** el `PATCH` decía «`CERRADO` → `PERIOD_CLOSED` para todos los roles» sin la excepción de los tipos sin tiempo; se precisó.

**Integraciones reales en PostgreSQL:** nuevo bloque «FN6-5» en `finnegansExport.integration.test.ts` con el servicio real de novedades.

- `GET`: lo guardado, y el 404 fuera del alcance o si no existe.
- Un tipo sin rango exporta «Fecha hasta = Fecha desde» sin escribir la fecha en la novedad.
- Un tipo con rango sin «Hasta» queda bloqueado (`fixes: ["NOVELTY"]`) y el `PATCH` sin la fecha se rechaza.
- El `PATCH` con la fecha desbloquea la fila. La exportación posterior lleva las fechas corregidas y la auditoría y la documentación quedan.
- Corregir una ya exportada la deja «Modificada» y no cambia los lotes con sus filas, la descarga, el historial ni los cierres con su snapshot, incluido un CERRADO del mes.
- `PERIOD_CLOSED` (período anterior y nuevo) y la excepción de los tipos sin tiempo.

**Verificación:**

- **Integraciones** (PostgreSQL 18 local, bases `clock_it_fn65*` eliminadas al terminar):
  - exportación Finnegans: 39 de 39, 7 nuevas;
  - cobertura de novedades: 29 de 29. Su comparación exacta de filas de la vista previa ahora ignora `fixes` y `noveltyTypeId`, como ya hacía con los demás campos de la vista previa; las filas exportadas y el detalle no los llevan;
  - recálculo de cobertura: OK.
- **Backend:** suite completa 5.296 OK y `tsc` limpio.
- **Frontend:**
  - pruebas nuevas de `finnegansExportReturn`, de `selectionAfterFix` y `blockedByTheSameFix`, y de la página (vuelta con período, fecha, pestaña y selección; una sola vez; otro usuario; enlace de cobertura);
  - suite completa 2.136 OK, `tsc -b` y `build` OK.
- **QA con Playwright** contra instancias propias (base local sintética, eliminada al terminar):
  - enlace de cobertura a la persona y período correctos;
  - la selección manual se conserva al volver con Atrás desde Gestión horaria y al volver por el menú desde el tipo;
  - al volver con el tipo ya corregido, la fila destrabada queda elegida;
  - una visita posterior arranca con la vista por defecto;
  - sin errores de consola.

**Pendiente:** revisión final de Codex (1 de 3 en el cupo de FN6) y commit, ambos sin autorizar todavía. Importación real en Finnegans. (La revisión se hizo: §24.12.)

### 24.12 FN6-5 — Hallazgos de la revisión final de Codex (2026-12-28)

La revisión `/codex:review` (la tercera y última del cupo de FN6) marcó dos P1 y un P2; los tres se corrigieron. Sin migración, Neon sin tocar y sin cambiar snapshots existentes.

**P1 — Vigencia con la configuración del cierre.** La normalización de §24.10 («tipo sin rango: Fecha hasta = Fecha desde») leía `allowsDateRange` del tipo vigente aun en un período con cierre `CERRADO` (D16). Si el tipo cambiaba después del cierre, una novedad del período pasaba de exportable a bloqueada, o al revés, sin reabrirlo.

- `FINNEGANS_CONFIG_V1` congela además `allowsDateRange` en los cierres nuevos (`buildClosureSnapshots`). Es opcional, con el mismo criterio que FN2 (§11.4): no hace falta un V2.
- **Snapshots anteriores** (sin el campo): `frozenAllowsDateRangeOf` devuelve null (desconocido).
  - Nunca se completa con el tipo vigente, porque pudo cambiar después del cierre.
  - Una novedad sin fecha hasta no se da por de un día: el período se exporta como entonces (bloqueada) hasta que RRHH lo reabra y lo vuelva a cerrar.
  - `rebuildClosureSnapshots` ya conserva la configuración congelada, así que tampoco le agrega el campo.
- **Correcciones ofrecidas con configuración congelada:** nunca «Configurar tipo», porque cambiar el tipo no cambia ese período. Si no se sabe si el tipo admitía rango, la falta de fecha hasta no tiene acción.
- Sin cierre o con el cierre reabierto (D16), manda el tipo vigente, como antes.

**P1 — Hora sobre la que aplica.** El formulario de corrección volvía a resolver la hora por nombre entre los conceptos activos. Uno inactivo se mandaba como `null`, uno nulo pasaba a «Hora normal» y con nombres repetidos podía tomar otro. Ahora:

- El selector de la corrección trabaja por id (`correctionTargetHourOptions`). Muestra primero la guardada tal cual: inactiva, inexistente o «Sin hora asignada». Después vienen las alternativas activas (la `NORMAL_BASE` y las habilitadas del legajo), con el código cuando el nombre se repite.
- Mientras no se elija otra, el `PATCH` no manda `targetHourConceptId` y el backend conserva la guardada. Elegir otra manda exactamente ese id.
- El alta general no cambia.

**P2 — Horas obligatorias al corregir una fila sin horas.** La página pasa al formulario los motivos del bloqueo (`correctionReasons`).

- Con `MISSING_HOURS_QUANTITY`, la cantidad pasa a ser obligatoria: 00:01 a 744:00, igual que el backend (`positive().max(744)`). El campo lleva «*» y una ayuda que lo explica.
- Si el tipo ya no carga horas, el formulario lo explica y no guarda, porque esa corrección no resolvería el bloqueo.
- En el alta general y en otras correcciones la cantidad sigue siendo opcional.

**Migración:** no hace falta. `MonthlyTimeClosure.snapshot` es JSON y el campo nuevo es opcional dentro del mismo modelo V1. `NoveltyType.allowsDateRange` ya existe y `schema.prisma` no cambió: la base limpia migrada coincide con el esquema. No se completan snapshots viejos: sería inferir su configuración desde la vigente.

**Verificación:**

- **Pruebas nuevas:**
  - `blockFixes` con configuración congelada y desconocida;
  - filas con `frozenConfig` en ambos sentidos y con un snapshot anterior;
  - `buildClosureSnapshots` y `rebuildClosureSnapshots`;
  - `noveltyLoadIssues` con `requireHours` y `correctionTargetHourOptions`;
  - `NoveltyModal`: hora inactiva con nombre repetido, sin hora, cambio explícito, horas obligatorias, opcionales y tipo sin horas;
  - la página pasa los motivos.
- **Integraciones reales en PostgreSQL:**
  - snapshot armado con `buildClosureSnapshots`, el tipo cambiado en ambos sentidos después del cierre, y los lotes, la descarga, el historial y los cierres intactos (con control reabriendo el cierre);
  - snapshot anterior sin el dato, en ambos sentidos y sin modificarlo.
  - Exportación 41 de 41, cobertura 29 de 29 y recálculo OK, 81 en total.
- **Defectos reintroducidos uno por uno:** vigencia con el tipo vigente, cierre sin congelar el campo, `PATCH` con la hora por nombre, horas no exigidas y página sin pasar los motivos. Cada uno hizo fallar sus pruebas, de 1 a 5, y el código se restauró.
- **Suites completas:** backend 5.303 y frontend 2.149; `tsc`, `tsc -b` y `build` OK.
- **Playwright** contra instancias propias (base local sintética, eliminada):
  - la hora inactiva de nombre repetido queda elegida;
  - sin horas no guarda y con 02:30 sí; en la base, 2,50 h y la misma hora guardada; la fila queda lista y elegida;
  - un cierre anterior sin el dato muestra el motivo sin acciones;
  - sin errores de consola ni desborde de la página.

**Pendiente:** commit (sin autorizar). El cupo de Codex de FN6 está agotado (3 de 3). Importación real en Finnegans.

### 24.13 FN6-5 — Decisiones del responsable y cantidad exacta al corregir (2026-12-28)

- **Aprobado:** las tres correcciones de §24.12.
- **Decidido:** las novedades sin impacto horario (`coverageMode` NONE) pueden corregirse en un período cerrado, con las validaciones existentes. Es el comportamiento actual (§24.11, `NOVELTY_COVERAGE_ENGINE.md` §6.3); no cambia código.
- **Cantidad exacta:** el campo de cantidad muestra minutos enteros, así que reenviar una cantidad guardada sin tocarla podía redondearla (1,3333 h se mostraba 01:20 y volvía como 1,3333…). Si el campo conserva el valor con que se abrió la corrección, el `PATCH` no manda `quantityHours` y el backend conserva la guardada (`correctionQuantityUnchanged`). Vale para la cantidad informativa y la duración manual; si el tipo no muestra cantidad, el envío no cambia. Cambiarla manda la nueva.
- **Verificación:** pruebas de regresión en `NoveltyModal` (cantidad informativa y manual sin tocar, y cambio explícito); con el defecto reintroducido fallan 4. Suites del frontend afectadas 1.219 de 1.219, `tsc -b` y `build` OK. Backend sin cambios.

**Pendiente:** commit (sin autorizar). Importación real en Finnegans.

### 24.14 FN6 — Aprobación funcional y cierre de la rama (2026-12-28)

- **Aprobado funcionalmente por el responsable**, tras sus pruebas en local (backend 4064 sobre Neon Development, frontend 5194).
- **Vacaciones excluidas de Finnegans:** se mantienen sin exportar. FN6 no habilita tipos ni cambia su configuración. En Neon Development, «VACACIONES AGRARIOS» (022) y «VACACIONES ADMINISTRATIVAS» (023) siguen con `exportsToFinnegans = false` (consulta de solo lectura, 2026-12-28). Habilitarlas sigue siendo una decisión de RRHH (§9, criterio de aceptación 6).
- **Migración FN6** (`20261223120000_finnegans_export_batch_selection`): aplicada sólo en Neon Development (§24.9); falta en Production.
- **Cierre:** commit y push de `feat/finnegans-selective-export`; PR hacia `pre-development` preparado, sin merge ni despliegue.
- **Pendiente:** importación real del archivo en Finnegans. No se hizo.
