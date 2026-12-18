# Turnos sin horario fijo

Estado: implementado en `feat/flexible-shift-templates` (2026-12-16). Migración `20261216140000_add_unscheduled_shift_templates`, aplicada sólo en PostgreSQL local.

## 1. Modelo

`ShiftTemplate.scheduleType`: `PROGRAMADO` (por defecto, todos los turnos existentes) o `SIN_HORARIO_FIJO`.

- Sin horario fijo: `startTime`, `endTime`, `expectedMinutes` y `minimumMinutesForCompliance` son NULL; nunca un horario ficticio. Un CHECK de la base lo garantiza en los dos sentidos.
- `controlsDailyAbsence` (sólo sin horario fijo, apagado por defecto): si está activo, un día laboral sin fichadas, horas ni novedades genera «Sin actividad registrada» al terminar el día. Nunca «Falta de ingreso».
- Los días laborales son los de la asignación (`ShiftAssignment.weekdays`), igual que en los turnos programados. No hay una segunda fuente en la plantilla.
- El tipo no se cambia después de crear el turno (409 `SHIFT_TEMPLATE_TYPE_IMMUTABLE`): reinterpretaría jornadas e incidentes pasados. Para cambiar a una persona se cierra una asignación y se crea otra.
- Un solo turno sin horario fijo a la vez: una persona no puede tener dos asignaciones sin horario fijo `HABILITADO` con vigencias superpuestas, aunque sus días no coincidan (409 `SHIFT_ASSIGNMENT_UNSCHEDULED_OVERLAP`). Se valida al asignar, editar y rehabilitar, con el lock por legajo. Se permiten vigencias consecutivas, una deshabilitada y convivir con un turno programado.
- No se exigen horarios ni horas esperadas. Puede haber varias entradas y salidas por día: cada período es una jornada y se suman todos.
- No es un régimen laboral: `WorkRegime` no cambia y sigue siendo de RRHH.

## 2. Precedencia del día (resolver central)

1. Feriado sin convocatoria (o persona excluida): sin obligación.
2. Convocatoria expresa con turno: ese horario.
3. Rotación vigente: reemplaza a toda asignación, con o sin horario (la escritura ya impide que convivan).
4. Régimen `SIN_TURNO`: sin obligación. `TURNO_FLEXIBLE` y `TURNO_OBLIGATORIO` no cambian el resultado.
5. Franco: sin obligación.
6. Turno programado aplicable: manda su horario, aunque ese día también aplique uno sin horario fijo.
7. Turno sin horario fijo aplicable: obligación `DAY` (de día, sin horario).
8. Sin asignación aplicable: igual que antes.

Si por datos inconsistentes hubiera dos turnos sin horario fijo aplicables, rige el de menor código. El criterio está en un solo lugar (`effectiveUnscheduledTemplate`) y lo usan fichadas, ausencia diaria, feriados y novedades.

En un feriado con convocatoria por defecto rigen los pasos 3 a 8. Una convocatoria expresa sin turno es una obligación de día y se controla siempre (regla previa de §20.1), aun con `controlsDailyAbsence` apagado.

## 3. Efecto por consumidor

| Consumidor | Turno sin horario fijo |
|---|---|
| Entrada | Adopta la plantilla (límites y reglas congeladas); sin alertas de puntualidad. Uno habilitado gana sobre uno programado deshabilitado. |
| Salida | Sin salida anticipada/tardía, fuera de turno ni jornada insuficiente. Jornada extendida sólo si se configuró el máximo |
| Olvido de salida | Desde el ingreso: máximo informativo (o 10 h) más el aviso adicional configurado |
| Jornada abierta | Límite absoluto de la plantilla, sin cambios |
| Fecha operativa | Fecha argentina del ingreso |
| Falta de ingreso | Nunca |
| Inactividad diaria | Sólo con `controlsDailyAbsence` |
| Novedades | Día laboral: jornada sin resolver (`EXPECTED_MINUTES_UNKNOWN`), la decide una persona. Día no laboral: 0, también en régimen flexible si todos los turnos vigentes son sin horario fijo |
| Horas, horas especiales y cierres | Sin cambios: dependen de las jornadas reales |
| Rotaciones, francos quitados con horario, turno de una convocatoria y reemplazo de horario | Rechazan estos turnos |

Permisos, grupos y alcance no cambian: plantilla por grupo administrable, asignación por grupo y legajos. Como el código define la precedencia ante datos inconsistentes, cambiarlo en un turno sin horario fijo exige además todos los legajos asignados en el alcance (403), incluidos los deshabilitados, y ninguna entrada pendiente de procesar (409 `SHIFT_TEMPLATE_RULES_PENDING_PUNCHES`).

## 4. Cambios e histórico

- Cada jornada conserva su plantilla y sus reglas congeladas.
- Asignar, editar o quitar recalcula la cobertura de novedades en la misma transacción y con los mismos locks; los períodos cerrados no se tocan.
- Los incidentes ya creados por un turno programado no se borran al cambiar a uno sin horario: quedan para revisión, como en cualquier cambio de turno.
- La regla de un solo turno no corrige asignaciones superpuestas anteriores: hay que cerrarlas o deshabilitarlas a mano.
- Reversión: con turnos sin horario fijo creados, el código anterior no los entiende. Antes de volver atrás hay que inactivarlos o quitarlos.

## 5. Escenarios de prueba

1. La migración deja los turnos existentes como `PROGRAMADO`, y la base rechaza combinaciones inválidas.
2. Alta: sin horas y sin minutos; con horas → 400; programado sin horas → 400; cambio de tipo → 409.
3. Resolver: día laboral, día no laboral, programado + sin horario, franco, `SIN_TURNO`, feriado (expreso, por defecto, excluido), rotación.
4. Entrada a cualquier hora, incluida la noche: sin alertas. Programado deshabilitado + sin horario: gana el segundo.
5. Salida: sin alertas de horario ni mínimo; horas completas.
6. Olvido de salida y vencimiento de jornada abierta.
7. Ausencia diaria con y sin control; con fichada, novedad, franco y día no laboral; repetida y concurrente (una sola fila).
8. Novedades: sin minutos inventados.
9. Rotación, convocatoria, franco quitado y reemplazo de horario rechazan el turno.
10. Nivel 2/3: sólo su grupo y sus legajos.
11. Regresión completa de turnos programados.
12. Superposición: alta, edición, rehabilitación, vigencias consecutivas, pedidos simultáneos y turno de otro grupo sin filtrar.
13. Varias entradas y salidas el mismo día.
14. Datos inconsistentes: todos los consumidores usan la misma plantilla.
