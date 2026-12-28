# CM1 — Exportación mensual de horas para liquidación

**Estado:** implementado (rama `feat/monthly-closure-hours-export`, 2026-12-17). Sin migraciones.
**Actualización 2026-12-28** (rama `fix/hours-export-novelty-coverage`): Horas normales incluye la cobertura efectiva de novedades (D8, reemplaza D2). Sin migraciones, sin cambios en el motor, los snapshots ni los datos.

**Aprobación funcional (2026-12-28):** el usuario aprobó la corrección en Neon Development (backend de la rama con jobs y worker apagados; período de prueba diciembre de 2026, el único cerrado con cobertura). Validación previa: integraciones del CI contra PostgreSQL local, suites completas de backend y frontend, descarga con Playwright comparada contra pre-development (conceptos idénticos, Horas totales = `settlement.totalMinutes`, diferencia = cobertura) y recálculo con LibreOffice. Revisión Codex: un P2 (lista completa de cierres V1 en Información), corregido.

**Riesgo pendiente — doble liquidación externa:** las novedades cuya cobertura ahora entra en Horas normales se siguen exportando a Finnegans (FN6, sin cambios). Si liquidación carga los dos archivos para el mismo concepto, esas horas se pagarían dos veces. El sistema no lo impide ni lo detecta: la hoja Información y el diálogo lo advierten, y debe confirmarse con liquidación antes de usar el archivo en producción.

## 1. Objetivo

RRHH exporta, desde **Cierres mensuales**, un `.xlsx` con las horas del período por legajo, discriminadas por concepto horario, para liquidar sueldos. No incluye valores monetarios ni cálculos de sueldo. Es independiente de la exportación de novedades a Finnegans.

## 2. Decisiones (D1–D7, aprobadas el 2026-12-17)

| # | Decisión |
|---|---|
| D1 | Valores **para liquidación** por concepto (§17 de `WORKED_TIME_ACCOUNTING_MODEL.md`): incluyen el multiplicador de Hora Especial de cada componente. El archivo lo dice en su título y en la hoja Información, así nunca se presenta lo liquidable como tiempo real (`PERFORMANCE_STANDARDS.md` §9). |
| D2 | ~~Sin novedades~~ **Reemplazada por D8 (2026-12-28).** |
| D3 | **Horas totales = suma literal de las columnas** = Horas normales + Σ conceptos. Exclusivo de esta exportación: no modifica ni reemplaza "Total trabajado". Con dos conceptos dentro de la jornada superpuestos, cada uno conserva sus minutos en su columna (como `settlement.withinBaseMinutes`). |
| D4 | **Columnas de conceptos** = todos los conceptos activos (aunque nadie tenga horas: 00:00) ∪ los presentes en algún cierre exportado, aunque hoy estén deshabilitados. Orden y rótulos de `orderExportConcepts` (compartido con el export de Carga de horas): primero dentro de la jornada, después adicionales, por nombre; nombre repetido → `Nombre (CÓDIGO)`. Rótulo = nombre vigente; si el concepto ya no existe, el congelado en el cierre. |
| D5 | **Sin redondeos propios**: se usan los minutos enteros congelados en el snapshot. El único redondeo es el que ya hace el motor (`accountDay`, por día y concepto, sólo con multiplicadores fraccionarios). Excel recibe `minutos / 1440`. |
| D6 | **Trazabilidad en `AuditLog`**, sin tabla nueva ni migración (ver §6). |
| D7 | **Archivo generado en el backend con ExcelJS** (ver §7). |
| D8 | **Horas normales = normales trabajadas + cobertura efectiva de novedades** (decisión del usuario, 2026-12-28). La cobertura es `settlement.noveltyMinutes` del snapshot: sólo coberturas `COUNTED` (APROBADA, que suma y sin revisión), con el multiplicador que ya aplicó el motor. Va **entera** a Horas normales; nunca se redistribuye a conceptos (`Novelty.targetHourConceptId` no se usa: el motor de cobertura no imputa a conceptos). Sereno, Camioneta, Colectivo y los demás conceptos no cambian. Horas totales conserva su fórmula (suma de columnas), así que incluye la cobertura y coincide con `settlement.totalMinutes` del cierre. Quedan fuera las novedades pendientes, en revisión e informativas y los días que la novedad no cubre. Las mismas novedades siguen yendo a Finnegans (FN6 sin cambios): **evitar el doble pago es una verificación de liquidación**, fuera del sistema. |

## 3. Fuente de los datos: el snapshot del cierre, sin recalcular

`settlementCompositionOf(snapshot)` (`closureSnapshot.ts`) lee de `MonthlyTimeClosure.snapshot.accounting`:

- `settlement.normalMinutes` (residual `max(0, base − unión WITHIN_BASE)` × multiplicador de la base: ningún minuto se informa a la vez en Horas normales y en un concepto dentro de la jornada) **+** `settlement.noveltyMinutes` (cobertura efectiva, D8) → **Horas normales**.
- `concepts[].settlementMinutes` → una columna por concepto.
- La cobertura nunca entra en la base, los conceptos ni el total trabajado (`NOVELTY_COVERAGE_ENGINE.md` §12.3): sumarla a Horas normales no repite minutos.

El snapshot ya aplica precedencia manual sobre automática, francos, Horas Especiales y el tratamiento de cada concepto. La exportación no consulta horas, desgloses, reglas ni cobertura.

**Snapshots soportados:** modelos `WORKED_TIME_ACCOUNTING_V1` (desde 2026-10-02) y `V2`. Además, cada concepto debe tener id, tratamiento conocido y minutos enteros ≥ 0, sin duplicados. La suma por tratamiento debe coincidir con `settlement.withinBaseMinutes`/`additiveMinutes` del mismo snapshot. En `V2`, `settlement.noveltyMinutes` debe ser entero ≥ 0 y `settlement.totalMinutes` = normales + dentro de la jornada + adicionales + cobertura. Un cierre `V1` es anterior al motor de cobertura: no guardó el dato, sus Horas normales no incluyen novedades y la hoja Información nombra **todos** esos legajos, sin recortar la lista (no se reconstruye nada).

**Auditoría de datos (Neon development, sólo lectura, 2026-12-28):** 61 cierres `CERRADO` V2 (2026-10 a 2026-12), 2 V1 (2026-09) y 5 sin `accounting` (2026-07 a 2026-09, ya rechazados con 409); 8 cierres V2 con cobertura (10.080 min, 3 ítems con multiplicador > 1). Cero inconsistencias entre componentes y total, entre la cobertura por día y la del período, y cero cierres con días en revisión. Cero novedades con cobertura que cuenta asignadas a un concepto especial (45 al concepto base, 2 sin concepto). Si no se cumple (por ejemplo, un cierre anterior al modelo único, que sólo tiene `entries`), el legajo se informa con `409 CLOSURE_EXPORT_UNSUPPORTED_CLOSURE` y **no se reconstruye nada**: RRHH decide si reabre y vuelve a cerrar.

## 4. Alcance y reglas de la exportación

- **Permiso:** Niveles 1, 2 y 3 (`requireAnyRole(all)` en la ruta; el botón se muestra a los tres). El servicio limita los legajos con `employeeAccessWhere`: Nivel 1 todos; Nivel 2 los que tiene como responsable de carga; Nivel 3 los de su Nivel 2 y, si tiene restricción por grupos de turnos, sólo los de esos grupos. Un `SELECTED` con algún legajo fuera del alcance responde `403 EMPLOYEE_SCOPE_FORBIDDEN` sin exportar nada; `ALL_CLOSED` sólo cuenta los cierres del alcance.
- **Alcances:**
  - `SELECTED`: los legajos elegidos en la tabla (quien exporta puede tildar también cerrados). Hasta **500** por exportación (`CLOSURE_HOURS_EXPORT_MAX_SELECTED`, mismo valor en el schema y en la pantalla): la pantalla avisa y bloquea con 501 o más; el backend responde `400 VALIDATION_ERROR` si igual llegan.
  - `ALL_CLOSED`: todos los cierres `CERRADO` del período dentro del alcance del usuario, incluidos los legajos dados de baja. La pantalla cuenta desde los cierres, no desde la tabla de legajos activos. **Ignora la selección de la tabla** (abiertos tildados o tope de 500 no lo bloquean) y no tiene tope de cantidad.
- **Todo o nada:**
  - Una selección con un legajo abierto o sin cierre → `409 CLOSURE_EXPORT_HAS_OPEN_EMPLOYEES`. Nunca se omite en silencio.
  - Cualquier snapshot no soportado → `409` para todo el lote.
  - La pantalla valida antes la selección y lista los abiertos, sólo con el alcance `SELECTED`.
- **Conjunto confirmado:** en `ALL_CLOSED` el cliente envía `expectedEmployeeCount` (lo que mostró; entero positivo seguro, sin otro máximo) y `closedEmployeesFingerprint`, la huella que devolvió `GET /closures` con esos mismos datos: SHA-256 de los `employeeId` `CERRADO`, sin repetir y ordenados (`closedEmployeesFingerprint()` en `closureHoursExport.ts`, la única implementación; para la pantalla es opaca). Si al exportar el **conjunto** de cerrados no es el de la huella (cambió antes del pedido) o cambió respecto de los candidatos (entre la primera lectura y el lock; §5), aunque la cantidad sea la misma, o la cantidad no coincide con la mostrada → `409 CLOSURE_EXPORT_SCOPE_CHANGED` (`details.employeeCount` = cantidad actual); el frontend invalida la cache de cierres y recarga el listado y los contadores. Incluye la **transición a cero** (se reabrieron todos, antes o mientras se esperaba el lock): también es `SCOPE_CHANGED` con `employeeCount: 0`, no `CLOSURE_EXPORT_EMPTY`, para que la pantalla se actualice. `CLOSURE_EXPORT_EMPTY` queda como defensa no alcanzable con las validaciones actuales.
- **Pantalla:** los cierres y la selección quedan atados al período cargado. Al cambiar de mes se limpia la selección, se descartan las respuestas de consultas anteriores y, hasta tener los datos del mes elegido (o si su carga falla, con reintento), no se muestran la tabla ni las acciones de cerrar y exportar.
- **Mensajes:** el `errorHandler` oculta `details` en producción, así que los mensajes nombran los legajos (hasta 10 y "y N más").

## 5. Concurrencia

Todo ocurre en una transacción (`CLOSURE_TRANSACTION_OPTIONS`, 30 s):

1. Se resuelven los candidatos.
2. Se toma el **lock compartido** de cierre por legajo + período (`lockClosurePeriods(..., "SHARED")`).
3. Después del lock se leen el estado y el snapshot. En `ALL_CLOSED` se relee en **una sola sentencia** el universo completo de cierres `CERRADO` del período dentro del alcance del usuario (no sólo los candidatos): es el punto de consistencia. Si ese conjunto difiere del de candidatos o su huella difiere de la recibida → `409 CLOSURE_EXPORT_SCOPE_CHANGED`. La huella se calcula en memoria sobre ids ya leídos: sin consultas ni locks extra.

Un cierre que confirma antes de esa relectura se detecta; uno posterior queda ordenado después de la exportación (el archivo refleja un estado que existió). No se toman locks adicionales: mismos pares, mismo orden y modo compartido, sin riesgo nuevo de deadlock (el cierre de un legajo no candidato toma su propio lock exclusivo, que la exportación no tiene). Probado contra PostgreSQL local con un `closeClosures` real concurrente y con reapertura + cierre de igual cantidad.

Una reapertura toma el lock exclusivo del mismo par: o espera a que termine la exportación, o ya terminó y la exportación ve `ABIERTO` y rechaza. El archivo nunca mezcla estados. El `AuditLog` se escribe en la misma transacción (`registerWithin`): si no se puede registrar, no se entrega el archivo.

Limitación conocida: los recálculos controlados de snapshots de meses cerrados (cambio de tratamiento de un concepto, reglas de Hora Especial, francos, cobertura; §14.2 y §15 del modelo) no reabren el cierre. Una exportación anterior a esos recálculos queda desactualizada sin reapertura. La huella del snapshot en la auditoría (§6) permite detectarlo.

## 6. Trazabilidad (AuditLog, sin historial de archivos)

`AuditLog` `action = EXPORT`, `entity = MonthlyClosureHoursExport`. La descripción es en lenguaje de negocio, sin ids técnicos. `after` guarda:

- `period`, `scope`, `employeeCount`;
- `fileSha256`, la huella del archivo entregado;
- las `columns`;
- los `totals` en minutos;
- por legajo: `employeeId`, `legajo`, `workedNormalMinutes` y `noveltyMinutes` (los dos componentes de Horas normales; `noveltyMinutes` null en cierres V1), `closureId`, `closedAt`, `snapshotRecalculatedAt` y `snapshotSha256` (SHA-256 del snapshot tal como estaba guardado);
- `totals.noveltyMinutes`: la cobertura incluida en el total de Horas normales.

Con esto se puede saber, para un archivo dado, de qué cierres salió. También se puede saber si después hubo una reapertura (`MonthlyTimeClosure.reopenedAt` y su propio AuditLog `RETURN`) o un recálculo (huella distinta).

**El archivo no se conserva.** La auditoría no es un historial recuperable de archivos; la descripción lo dice ("El archivo no queda guardado en el sistema"). La reapertura no advierte sobre esta exportación (sí lo sigue haciendo con Finnegans). Un historial consultable con aviso al reabrir requeriría una tabla propia y migración: queda como posible CM2.

## 7. Archivo Excel

**Generación:** `closureHoursExport.ts` arma la tabla en minutos (pura y testeada) y `closureHoursExport.workbook.ts` la escribe con ExcelJS.

**Hoja "Horas":**

- **Encabezado:**
  - Fila 1: título "Horas para liquidación · <Mes de año>".
  - Fila 2: alcance, cantidad de legajos y la aclaración "con multiplicadores de horas especiales aplicados".
  - Fila 4: encabezados destacados (fondo azul de marca, texto blanco en negrita, ajuste de línea).
- **Columnas:** Legajo, Apellido y nombre, Horas totales, Horas normales y una por concepto.
- **Filas:** una por legajo, ordenadas por legajo con criterio numérico ("2" antes que "10"; "0012" y "12" se desempatan por texto).
- **Legajo:** celda de texto (`@`), conserva los ceros iniciales.
- **Duraciones:**
  - Son números de Excel (`minutos / 1440`) con formato `[hh]:mm`: operables y superan las 24 h.
  - Celda de concepto por legajo (nunca vacía): las horas del cierre si existen, aunque el concepto ya no esté asignado; `00:00` si el concepto estaba asignado al cerrar y no tuvo horas; `—` (texto centrado) si no estaba asignado. `SUM` ignora el texto, así que fórmulas y totales no cambian.
  - Asignación: `EmployeeHourConcept` no tiene historia, así que el cierre congela en el snapshot los conceptos asignados al legajo (`assignedConcepts`, modelo `ASSIGNED_HOUR_CONCEPTS_V1`, una consulta en `buildClosureSnapshots`). Los recálculos sin nuevo cierre la conservan, igual que la configuración de Finnegans (`rebuildClosureSnapshots`). Refleja la asignación al cerrar, no los cambios dentro del mes.
  - Cierres anteriores sin ese dato: no se reconstruyen; `—` donde no hay horas, y la hoja Información nombra esos legajos aclarando que no se dispone del dato histórico.
  - **Horas normales** incluye la cobertura efectiva de novedades (D8); los cierres V1, sin ese dato, se nombran en la hoja Información.
- **Fórmulas:**
  - Horas totales = `SUM(Horas normales:último concepto)` de la fila.
  - Fila final "Totales generales" = `SUM` por columna.
  - Todas guardan su resultado calculado (los visores que no recalculan muestran el valor) y el libro pide recalcular al abrir.
- **Filtro:** autofiltro sobre encabezado y legajos. La fila de totales queda fuera, así que ordenar o filtrar no la mueve.
- **Presentación:** paneles fijos (encabezado y las dos primeras columnas), anchos según el contenido e impresión horizontal ajustada al ancho.

**Hoja "Información":** período, alcance, legajos incluidos, fecha y hora (Argentina), autor y las aclaraciones contables (`CLOSURE_HOURS_EXPORT_NOTES`): entre ellas, qué cobertura incluye Horas normales y cuál no, y que esas novedades también se informan a Finnegans. Notas condicionales: cierres sin conceptos asignados (`missingAssignmentNote`) y cierres V1 sin cobertura (`missingNoveltyCoverageNote`). La de V1 lista todos los legajos, sin «y N más», en filas de continuación sin número de hasta 15 legajos (`INFO_LEGAJOS_PER_ROW`), porque la hoja Horas no distingue un cierre V1 de un V2 con cobertura 0 (hallazgo P2 de la revisión Codex, 2026-12-28).

**Nombre del archivo:** `horas_liquidacion_YYYY-MM.xlsx`. Lo fija el frontend, porque CORS no expone `Content-Disposition`.

**Seguridad de ExcelJS 4.4.0** (MIT, última versión estable; agrega 8 avisos transitivos a `npm audit --omit=dev`, de 9 a 17):

- `unzipper` ("zip slip", alta) sólo lo usa el lector en streaming (`stream/xlsx/workbook-reader.js`).
- `archiver`/`archiver-utils`/`glob`/`zip-stream` (moderadas) sólo los usa el escritor en streaming.
- `uuid` (moderada) afecta a v3/v5/v6 con `buf`; ExcelJS sólo usa `v4`.

Verificado de nuevo el 2026-12-17 (`npm audit --omit=dev`: los mismos 17, ninguno nuevo; el "fix" que propone npm es bajar a `exceljs` 1.7.0, mayor y regresivo, no aplicable). En ejecución, `require("exceljs")` **carga** `unzipper`, `archiver` y `uuid` (el índice exporta también lector y escritor en streaming), pero un `writeBuffer()` equivalente al de esta exportación no invoca `unzipper` ni `uuid` v3/v5 (comprobado con espías), y el único uso de `uuid` en ExcelJS es `v4` en `cf-rule-ext-xform` (formato condicional, que esta hoja no usa). La aplicación sólo importa ExcelJS en `closureHoursExport.workbook.ts`.

Esta exportación sólo **escribe en memoria** con `workbook.xlsx.writeBuffer()` (`lib/xlsx/xlsx.js` → `jszip`, sin avisos) y nunca lee archivos de usuarios, así que ninguno de esos caminos es alcanzable. Si en el futuro se usa ExcelJS para **leer** archivos subidos, revisar de nuevo (unzipper). SheetJS (`xlsx` 0.18.5, frontend) se descartó porque su edición comunitaria no escribe estilos.

## 8. Rendimiento

Consultas fijas, sin depender de la cantidad de legajos:

1. candidatos, sólo con `ALL_CLOSED`;
2. una sentencia de locks;
3. legajos;
4. cierres con snapshot;
5. catálogo de conceptos;
6. inserción del AuditLog.

Acotada por período y alcance (selección ≤ 500). Sin cache, se genera sólo al hacer clic (`PERFORMANCE_STANDARDS.md` §9).

## 9. Archivos

- **Backend:**
  - `workforce-management/closureHoursExport.ts`, `closureHoursExport.workbook.ts`
  - `closureSnapshot.ts` (`settlementCompositionOf`)
  - `workforce.service.ts` (`closureHoursExport`), `workforce.controller.ts`, `workforce.routes.ts`, `workforce.schemas.ts`
  - `time-entries/hoursExportConcepts.ts` (orden compartido)
  - tests `closureHoursExport.test.ts`, `closureHoursExport.routing.test.ts` y `workforce.service.test.ts`
- **Frontend:**
  - `components/hours/MonthlyClosureHoursExportDialog.tsx` y `pages/MonthlyClosuresPage.tsx`: botón sólo RRHH, selección de cerrados para RRHH, "Cerrar seleccionados" actúa sólo sobre abiertos, columna renombrada "Exportaciones Finnegans".
  - `services/api/workforceApiService.ts` y `services/api/apiClient.ts` (`apiDownload` acepta método y cuerpo JSON; `saveDownloadedFile` compartido con documentos).
  - `styles.css`, test de la página y test del diálogo (`MonthlyClosureHoursExportDialog.test.tsx`: tope 500/501).
