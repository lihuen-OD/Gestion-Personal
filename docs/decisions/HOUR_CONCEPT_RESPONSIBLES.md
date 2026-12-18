# Responsables de conceptos horarios

Estado: aceptado e implementado (2026-12-16), de E0 a E6. La migración `20261216150000_add_hour_concept_responsibles` se aplicó sólo en PostgreSQL local.

Complementa: [`WORKED_TIME_ACCOUNTING_MODEL.md`](WORKED_TIME_ACCOUNTING_MODEL.md), [`MANUAL_BREAKDOWN_PRECEDENCE.md`](MANUAL_BREAKDOWN_PRECEDENCE.md).

## 1. Decisión

RRHH (Nivel 1) puede asignar a un usuario de Nivel 2 o 3 la carga de un concepto horario para ciertos empleados, aunque estén fuera de su alcance habitual.

- **Genérica:** vale para todo concepto adicional con carga manual (`loadMode` `MANUAL` o `BOTH`), sea `WITHIN_BASE` o `ADDITIVE_TO_WORKED_TOTAL`. Ninguna regla depende del nombre, código o tipo. `NORMAL_BASE` y `AUTOMATIC` quedan afuera.
- **Opcional:** un concepto sin responsables, por ejemplo Sereno, funciona exactamente como antes.
- **Sin fechas:** rige desde que se asigna hasta que se revoca.
- **Personal:** no se hereda entre Nivel 2 y Nivel 3.
- **«Todos los empleados habilitados»** incluye las habilitaciones futuras.

## 2. Modelo

- `HourConceptResponsible`: una fila por concepto y usuario, con `coversAllEmployees` sin valor por defecto (el alcance siempre se elige de forma explícita). Revocar borra la fila, con auditoría.
- `HourConceptResponsibleEmployee`: empleados del modo «específicos». Se borra en cascada con su responsable.
- Concepto, usuario y empleado son `Restrict`; la autoría es `SetNull`.
- No hay FK a `EmployeeHourConcept`: guardar los conceptos de un legajo borra y recrea esas filas, y una cascada quitaría permisos sin aviso. Desde E2 ese guardado sólo borra lo que se quita, pero la decisión se mantiene: la limpieza es explícita y auditada.
- Rol, `loadMode`, estado y habilitación dependen de otras filas: los valida la aplicación, no un CHECK.

## 3. Permiso efectivo

Se calcula en cada request, sin caché. Exige todo a la vez: usuario activo de Nivel 2 o 3 con asignación; concepto activo, adicional y `MANUAL`/`BOTH`; empleado activo y habilitado para el concepto; y modo «todos» o empleado en la lista.

- **No modifica `employeeAccessWhere`**: no da acceso a legajos, horas base, otros conceptos, fichadas, novedades ni turnos.
- Es independiente del alcance habitual; ambos caminos escriben la misma fila `MANUAL` (índice único por persona, fecha y concepto).
- Deshabilitar el concepto a un empleado borra sus filas específicas y cambia la versión (`updatedAt`) del responsable, para que no revivan al rehabilitarlo ni al guardar una edición abierta antes. Pasar el usuario a Nivel 1 borra sus asignaciones. Ambas cosas se auditan.
- Eliminar un concepto borra sus responsables en la misma transacción (la FK es `Restrict`) y los muestra en la vista previa.
- Cambiar entre Nivel 2 y 3 conserva las asignaciones; inactivar al usuario también, sin efecto mientras esté inactivo.

Implementación: `responsibleConceptWhere` y `responsibleEmployeeWhere` (`hour-concepts/hourConceptResponsibility.ts`) son la única definición. Leen rol y estado de la base, no sólo de la sesión. Nunca se combinan con `OR` en consultas de otros datos.

### Concurrencia

- Orden de bloqueo único: usuario → concepto → habilitaciones → responsables. La carga de horas los toma después de los locks del día (cierre → persona y día → cálculo automático). Eliminar un concepto lo bloquea primero: espera las cargas en curso, las incluye en lo que borra y frena las nuevas.
- Editar exige `expectedUpdatedAt` (409 `HOUR_CONCEPT_RESPONSIBLE_STALE` si cambió). Revocar no lo exige: siempre gana.
- Toda carga o restauración manual, también la habitual, relee dentro de la transacción el permiso, el concepto y la habilitación, con concepto y habilitación bloqueados (`FOR SHARE`). El tratamiento y el modo que usan las validaciones son los vigentes, no los leídos antes de esperar.
- La carga del responsable bloquea además su usuario. Bloquear al usuario alcanza para excluir cambios y revocaciones de sus asignaciones: todos toman esa fila.

## 4. Validaciones contables y exposición de datos

Las validaciones no cambian: cierre de período, locks, revisión de la celda, cálculo automático pendiente y, en `WITHIN_BASE`, que exista base y que la cobertura no la supere.

El camino del responsable usa endpoints propios (`/api/assigned-hour-concepts`) y una lista cerrada de campos. El guardado es el mismo de la carga habitual: sólo cambian el permiso, los errores y una nota en la auditoría. `GET /employees/:id/time-grid` no se reutiliza porque devuelve horas base, otros conceptos, novedades y francos.

En la carga habitual, los rechazos `WITHIN_BASE` dicen si falta la base y cuántas horas tiene. Para el responsable:

- `WITHIN_BASE_REQUIRES_BASE_HOURS` y `WITHIN_BASE_EXCEEDS_BASE_HOURS` se unifican en un solo código y mensaje, sin cifras ni mención de la causa: «No se puede guardar esa cantidad de horas para este día. Verificala o consultá con RRHH.»
- Ningún otro error incluye cifras, conceptos ni datos ajenos a la celda. Los que no están en la lista cerrada responden el mismo `404 ASSIGNED_HOURS_NOT_FOUND` que un empleado o concepto no asignado.
- La búsqueda es sólo por legajo, apellido y nombre: buscar por DNI o CUIL permitiría comprobar un dato que la respuesta no trae.
- Lo que un franco excluye no aparece como «calculado por el sistema», porque revelaría el franco.
- La revisión de cada celda no es la de la carga habitual, que depende de las jornadas del día: dos celdas vacías coincidirían salvo que una tuviera jornadas. Se firma con un secreto del servidor junto con el empleado, el concepto y la fecha (`assignedCellRevision.ts`), así que cada celda tiene la suya y el guardado sólo acepta la de esa celda.
- El responsable habitual conserva los mensajes actuales.

### Riesgo residual de inferencia

Aceptar o rechazar un valor ya es información. No se puede eliminar sin quitar la validación contable, que se conserva.

| Caso | Qué se puede deducir |
|---|---|
| `WITHIN_BASE` | El cupo libre del día: horas base menos lo que ya cubren otros conceptos dentro de la jornada. Bastan unas 11 pruebas para conocerlo al minuto. Si no hay otros conceptos, el cupo es igual a las horas base; si los hay, no se distingue uno de otro. |
| `WITHIN_BASE`, rechazo de 1 minuto | Que no hay cupo, sin saber si falta la base o está completa. |
| `ADDITIVE_TO_WORKED_TOTAL` | Nada sobre horas base: no se valida contra ellas. |
| `BOTH` | Minutos automáticos del propio concepto y, si el cálculo está pendiente, que hubo una salida reciente. |
| Período cerrado | Que el período de ese empleado está cerrado: la celda queda de sólo lectura. |
| Cambio de revisión de la celda | Consultando la misma celda en dos momentos, que cambió algo del día (por ejemplo, se registró una jornada), no qué ni cuánto. Es el costo de la protección contra cambios concurrentes. Comparar celdas entre sí no revela nada. |

Mitigaciones: límite de 150 escrituras cada 5 minutos por usuario (`ASSIGNED_HOURS_RATE_LIMITED`; en memoria de cada proceso, como los demás límites) y registro técnico `ASSIGNED_HOURS_REJECTED` de los rechazos contables, sólo con identificadores, para detectar sondeos. El límite frena un sondeo masivo, no las 11 pruebas de un día puntual. Los guardados aceptados quedan auditados.

**Aceptación:** el riesgo se limita a empleados y conceptos que RRHH asignó expresamente, a un dato por día. Al asignar un concepto `WITHIN_BASE`, la pantalla de configuración lo advierte.

## 5. Despliegue y reversión

Migración `20261216150000_add_hour_concept_responsibles`: aditiva, crea dos tablas vacías (`HourConceptResponsible`, `HourConceptResponsibleEmployee`), sin backfill ni cambios en tablas existentes. Siempre se aplica **antes** que el código que las usa (pre-deploy `prisma migrate deploy`, nunca `migrate dev`, `db push` ni `reset`). Reglas generales: `docs/DATABASE_STANDARDS.md` («Applying migrations to a database with existing data») y `docs/GIT_WORKFLOW.md` §3 y §6.

Cada aplicación en una base compartida requiere autorización explícita del responsable para ese entorno; esta sección no la otorga.

### 5.1 Development (Neon `development`, staging/QA)

1. Rama mergeada por PR en `development`, con **CI result** verde. `check-migration-history.ts origin/development` sin observaciones.
2. Respaldo: punto de restauración o rama hija de Neon de `development`, verificada antes de seguir.
3. Ensayo sobre una rama hija con los mismos datos, nunca sobre la compartida:
   ```bash
   cd backend
   npx tsx scripts/db/migration-inventory.ts checksums --env-file=<ensayo.env> --expected-host=<host>
   npx tsx scripts/db/migration-inventory.ts snapshot --config=hcr --env-file=<ensayo.env> --expected-host=<host> --out=<antes.json>
   # prisma migrate deploy con el DIRECT_URL de la rama de ensayo
   npx tsx scripts/db/migration-inventory.ts snapshot --config=hcr --env-file=<ensayo.env> --expected-host=<host> --out=<despues.json>
   npx tsx scripts/db/migration-inventory.ts compare --before=<antes.json> --after=<despues.json>
   ```
   `compare` debe informar todas las tablas preexistentes idénticas y las dos tablas nuevas presentes y vacías; `prisma migrate status` al día y `prisma migrate diff` contra `schema.prisma` vacío.
4. Aplicación en `development`: el mismo `checksums` y `snapshot` previo, pre-deploy `prisma migrate deploy` con el `DIRECT_URL` de staging, `snapshot` y `compare` posteriores.
5. Deploy del backend (SHA de `development` con CI verde) y después del admin. `JWT_ACCESS_SECRET` debe ser el mismo en todas las instancias del backend (ya lo exige el login): de él se deriva la firma de las revisiones de celda (§4).
6. Prueba de humo: RRHH asigna un responsable a un concepto de carga manual; el Nivel 2 o 3 lo ve en «Conceptos asignados», carga y quita una hora; la auditoría registra «Lo hizo como responsable de carga del concepto.».

### 5.2 Production

1. Sólo después del merge del PR `development → main` (merge commit) con CI verde, y con 5.1 completo y validado en QA.
2. Respaldo: backup lógico del día (`DATABASE_BACKUP_RUNBOOK.md`) verificado, más un punto de restauración de Neon inmediatamente antes.
3. `checksums` sobre producción: cualquier diferencia se explica antes de seguir (`DATABASE_STANDARDS.md`, hallazgo B1).
4. Ensayo completo de 5.1, paso 3, sobre una rama hija de producción.
5. Aplicación con inventario antes y después (`--config=hcr`) en el pre-deploy del deploy manual del SHA de `main`; después, deploy del admin.
6. Prueba de humo de 5.1, paso 6, con un concepto y un usuario acordados con RRHH.

### 5.3 Reversión

- Revertir primero el código: las tablas nuevas quedan sin uso y no afectan al resto, así que revertir sólo el código ya es seguro.
- Para quitar también las tablas: `prisma/rollbacks/20261216150000_add_hour_concept_responsibles.down.sql`, en una transacción. Aborta sin cambios si hay responsables asignados, porque son permisos cargados por RRHH que no se pueden re-derivar. Se revocan antes desde la pantalla (queda auditado), nunca vaciando las tablas a mano. Borra su propia fila de `_prisma_migrations`.
- Las horas cargadas por responsables son filas `MANUAL` comunes y se conservan.

## 6. Pruebas

`hourConceptResponsibles.migration.integration.test.ts` (opt-in, `HOUR_CONCEPT_RESPONSIBLES_IT_DATABASE_URL`, base local `clock_it*` propia): conservación de datos, restricciones, borrados y rollback. 

`hourConceptResponsibles.integration.test.ts` (opt-in, `HOUR_CONCEPT_RESPONSIBLES_API_IT_DATABASE_URL`, otra base propia): administración y carga por HTTP, permiso efectivo, seguridad del alcance, limpieza, auditoría y concurrencia.

Las dos corren en CI.

## 7. Cierre (2026-12-17)

### Revisiones de Codex

Tres revisiones de Codex (R2), el cupo completo de la fase, con siete hallazgos. Todos se corrigieron y cada uno tiene una prueba que falla sin la corrección.

| Revisión | Hallazgo | Corrección |
|---|---|---|
| 1.ª | P1 Una revocación automática (quitar un empleado o su habilitación) no cambiaba la versión del responsable: un editor abierto con la versión anterior podía volver a otorgar el permiso revocado. | La limpieza actualiza `updatedAt` y `updatedByUserId` del responsable, así que ese guardado responde `HOUR_CONCEPT_RESPONSIBLE_STALE`. |
| 1.ª | P1 Cambiar el tratamiento contable del concepto durante una carga podía validarla con el tratamiento anterior. | Toda carga y restauración manual (habitual y de responsables) bloquea el concepto (`FOR SHARE`) y relee permiso, concepto y habilitación dentro de la transacción; eliminar el concepto lo bloquea primero (§3 «Concurrencia»). |
| 2.ª | P2 El listado de responsables traía todo, con los empleados de cada uno. | Paginación en el servidor con resumen del alcance; los empleados se piden al abrir el editor. |
| 2.ª | P2 El selector de usuarios descargaba todos los usuarios y filtraba en el navegador. | `GET .../responsible-candidates`: búsqueda remota paginada que excluye en el servidor inactivos, Nivel 1 y ya asignados. Descarta respuestas viejas. |
| 2.ª | P2 Un conflicto de edición (`HOUR_CONCEPT_RESPONSIBLE_STALE`) no obligaba a volver a leer. | Mensaje claro, refresco del listado y formulario bloqueado hasta volver a abrirlo; nunca sobrescribe. |
| 3.ª | P1 La revisión de celda del canal asignado era la habitual y permitía deducir en qué días hubo jornadas comparando celdas. | Revisión firmada por celda (`assignedCellRevision.ts`, §4), validada en el guardado y en la restauración. La grilla habitual no cambia. |
| 3.ª | P2 Si se revocaba el concepto con una celda abierta, el editor podía reabrirse sobre otro concepto asignado. | El editor queda atado a concepto, período, empleado y día; se cierra con «Ya no tenés autorización para cargar horas en este concepto.» y no traslada valores. |

### Verificación final

- Backend: 4744 pruebas unitarias; typecheck y build.
- Frontend: 2007 pruebas; typecheck, typecheck de e2e y build.
- PostgreSQL local: 24 suites de integración de CI (521 pruebas) y `missingExitRowDate` (27) en un servidor temporal. La suite de responsables (51) pasó en corridas repetidas. Las de concurrencia usan esperas deterministas sobre locks reales.
- Mutaciones: las pruebas de cada hallazgo fallan con el código anterior.
- Revisión visual en escritorio y móvil del panel de responsables (listado paginado, alta con búsqueda, edición, conflicto) y de la revocación con una celda abierta.
- La migración reproduce `schema.prisma` sobre una base limpia; la prueba de migración cubre conservación, restricciones y rollback.

### Riesgos residuales

- Inferencia por aceptación o rechazo en `WITHIN_BASE` y por el cambio de revisión de una misma celda en el tiempo (§4).
- Si cambia `JWT_ACCESS_SECRET`, los editores abiertos reciben «Los datos del día cambiaron» y hay que reabrirlos; no se pierde ni pisa nada.
- Si se revoca el único concepto asignado, la pantalla vuelve a «Mis empleados» sin mostrar el aviso de revocación.
- Los límites de escritura viven en la memoria de cada proceso, como los demás límites.
- Cambiar el tratamiento de un concepto con mucha historia puede superar el tiempo de la transacción (5 s) y responder error interno sin guardar nada.
- El Motor B y el multiplicador de horas especiales leen su configuración antes de la transacción (comportamiento previo, sin cambios).
- `POST /time-entries` acepta conceptos adicionales que la contabilidad no cuenta (comportamiento previo, fuera de alcance).
- En bases compartidas, la migración debe aplicarse antes que el código (§5).

