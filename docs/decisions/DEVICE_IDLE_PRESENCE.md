# Presencia ociosa, arranque en frío y rollout de los dispositivos de fichada

Fecha: 2026-12-03. Estado: **implementado en la rama `feature/fichador-cold-start-reads`** (commits `f0769a3`, `ff53a72`, `b173770`, `726bc4d`, `b6eae5e`, `ceebbe9`, y las correcciones de la segunda revisión `7ac7ad3` y `00e76dc`). Sin publicar: no se promovió a `pre-development`, `development` ni `main`, ni se desplegó. Sin migraciones ni cambios de datos, Render, Neon o infraestructura.

Origen: plan de trabajo "Presencia ociosa, cold start y rollout controlado" (`docs/plans/DEVICE_IDLE_PRESENCE_PLAN.md`, registro original). Este ADR es la fuente vigente de esas decisiones; si difieren, rige este documento.

Reemplaza en lo que corresponde a `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md` §28 (heartbeat cada 60 s y conectividad derivada), que queda como registro histórico.

## 1. Contexto y decisión

El backend corre en Render Free, que se suspende después de unos 15 minutos sin tráfico HTTP entrante, y la base es Neon, que suspende su cómputo sin consultas. Hasta esta iniciativa cada kiosco `ACTIVE` enviaba `POST /api/clock/heartbeat` cada 60 s y el módulo Dispositivos consultaba cada 30 s: con un solo kiosco abierto, Render y Neon no se suspendían nunca.

Decisión: **la presencia la marca la actividad real.**

- Un fichador `ACTIVE` ocioso no envía ninguna solicitud periódica.
- Búsquedas, consultas de jornada, fichadas, recuperación y modo mantenimiento siguen autenticando el dispositivo contra PostgreSQL en cada request.
- `lastSeenAt` es el último contacto autenticado, no una conexión actual.
- Ninguna pantalla afirma "En línea".
- La consulta de aprobación de un `PENDING` es temporal y acotada.
- `POST /api/clock/heartbeat` sigue operativo durante todo el rollout; su retiro está bloqueado (§10).

## 2. Heartbeat

- La PWA ya no lo envía: se eliminaron `useClockDeviceHeartbeat` y el método cliente. `ClockDeviceGate` conserva `useClockWakeLock` (pantalla encendida con la sesión `ACTIVE` y la página visible).
- `fichador/scripts/check-bundle-isolation.mjs` trata `/clock/heartbeat` como marca prohibida: un build que lo incluya falla.
- El backend conserva ruta, controlador, servicio, repositorio, limitador (`10/5 min` por dispositivo) y contrato. Un kiosco con una versión anterior sigue funcionando sin cambios.
- Prueba de regresión: `fichador/src/features/device/idlePresence.test.tsx` (30 minutos ociosos con pantalla apagada y encendida, foco y red intermitente: sólo la verificación inicial, cero heartbeat).

## 3. Presencia y módulo Dispositivos

Backend:

- Se conservan `lastSeenAt`, `lastIp`, `lastUserAgent` y `lastAppVersion`, y `touchIfStale` (como máximo una escritura por minuto por dispositivo) en toda operación real.
- Las rutas `ACTIVE` del modo mantenimiento también registran presencia (`requireClockDevice({ recordPresence: true })`), sin agregar requests.
- `GET /api/clock/device/status` actualiza la metadata en cada llamada, como antes.
- Se retiró `connectivity` (`ONLINE`/`OFFLINE`/`NEVER_SEEN`) de los listados, el detalle RRHH y el diagnóstico de mantenimiento, junto con `clockDeviceConnectivity.ts`. Es un cambio de contrato: ver `docs/BACKEND_API_CONTRACTS.md`, "Dispositivos de fichada".
- Sin cambios en `schema.prisma`.

Admin (**Configuración → Dispositivos de fichada**):

- Carga al abrir, una vez al volver a estar visible, con el botón "Actualizar" y después de aprobar, editar, revocar o eliminar. No hay intervalo.
- La carga principal (al abrir, filtros, página, aprobar) y el refresco silencioso (visibilidad, "Actualizar", después de una acción) se coordinan: el silencioso no sale con una principal pendiente y se descarta si empezó antes de ella, así que la tabla nunca queda cargando. Un error de la principal se ve con "Reintentar" y la próxima visibilidad la reintenta; un error del silencioso conserva la lista y avisa.
- Columnas: "Autorización" ("Pendiente", "Autorizado" o "Revocado") separada de "Última actividad autenticada". No existe la columna "Conexión".
- Nota visible: la última actividad autenticada no confirma que el equipo esté conectado ahora; un equipo sin uso no envía señales.

Modo mantenimiento (fichador): "Internet" sigue siendo el estado local del navegador; "Última actividad autenticada" y "Última verificación con el servidor" se muestran por separado. El diagnóstico se refresca cada 30 s **sólo** mientras la sesión de mantenimiento está abierta y visible.

## 4. Vinculación `PENDING`

`fichador/src/features/device/ClockDeviceGate.tsx`:

- **Ventana de vinculación:** consulta `GET /api/clock/device/status` cada 7,5 s sólo mientras el código está en memoria y como máximo **10 minutos** (`PAIRING_WINDOW_MS`) desde que se registró o renovó. Al terminar se quitan intervalo, plazo y listener `online`. Si iOS durmió el JavaScript, el primer tick tardío ve la ventana cerrada y no consulta.
- **Aprobación:** con `ACTIVE` se corta la ventana y se habilita el fichador.
- **Recarga de un `PENDING`** (el código nunca se persiste): una sola verificación inicial y ninguna consulta periódica.
- **Fuera de la ventana** (o después de recargar): nada automático, ni con el tiempo ni al volver la red. Se muestra "Si RRHH ya lo aprobó, tocá «Consultar aprobación»".
- **«Consultar aprobación»:** una consulta real a pedido, nunca simultánea con la automática. Tras un `429` con `Retry-After` (de la consulta manual o la automática) queda deshabilitado con una cuenta regresiva local y no envía nada hasta que termine la espera. Un `401` lleva a "Autorización perdida" sin borrar la identidad; un error transitorio se muestra y no programa reintentos.
- **«Generar código nuevo»** abre una ventana nueva de 10 minutos.
- **Vencimiento:** la ventana es una duración local. La pantalla sigue sin afirmar que el código venció (F6-08): muestra la hora de vencimiento del servidor y cómo renovarlo.
- **Verificación inicial fallida** (cualquier estado): una sola secuencia automática de 5, 10, 20, 30 y 60 s. El evento `online` adelanta el intento sólo mientras la secuencia sigue. Después sólo "Reintentar".
- **Timeout de 90 s en la verificación inicial:** corta la secuencia automática; no hay más intentos solos (ni por tiempo ni por red) hasta una respuesta del servidor. Se conservan identidad, credencial y "Reintentar"; nunca se trata como revocación ni pérdida de autorización.
- **`429` con `Retry-After` en la verificación inicial:** el reintento automático espera lo pedido y "Reintentar" queda deshabilitado con una cuenta regresiva local; ninguna pulsación consulta antes de tiempo.
- La limpieza durable de `PENDING` abandonados (tick de mantenimiento, > 24 h sin contacto) no cambia.

Pruebas: `ClockDeviceGate.pairingWindow.test.tsx` y `ClockDeviceGate.recovery.test.tsx`.

## 5. Arranque en frío y timeouts

Política para lecturas idempotentes del fichador (`fichador/src/services/api/coldStartRead.ts`):

- **Plazo total de 90 s** (`COLD_START_READ_TIMEOUT_MS`) para la búsqueda de empleados y para la verificación inicial del dispositivo. Render Free puede tardar alrededor de un minuto en despertar.
- **Reintentos sólo en la búsqueda**, secuenciales, cuando el fallo es rápido y transitorio: `NetworkError` o `502/503/504` sin código `CLOCK_*`. Esperas de 1 s y 3 s; como mucho tres intentos.
- **Sin reintento automático** ante timeout (el primer intento consumió el plazo), `401`, `403`, `429`, errores de validación o negocio, respuestas `CLOCK_*` o un abort.
- **Cancelación:** cambiar o borrar la búsqueda, elegir a alguien o desmontar aborta el request; el resultado o el error de una búsqueda cancelada nunca se muestra. Como mucho una búsqueda en vuelo por consulta normalizada.
- **Aviso:** a los 4 s de espera muestra "Estamos iniciando el servicio… Puede demorar hasta un minuto.", sin afirmar error ni habilitar acciones. El plazo de abandono del kiosco (45 s) se pausa mientras la búsqueda espera.
- **Sesión:** un error transitorio conserva identidad y sesión. Sólo `401/403` con código `CLOCK_DEVICE_*` cierra la sesión (`clockDeviceSession`).
- **Consulta de jornada:** sin reintento nuevo; conserva su confirmación obligatoria y el botón de actualización, y nunca habilita fichar con un estado anterior o de otra persona.
- **Fichada:** sin cambios. Nunca se asume éxito por timeout ni se reintenta con otro `requestId`; cámara, foto, detección facial y reglas de negocio quedan intactas.

## 6. Seguridad y revocación

Sin cambios de autorización: credencial individual `ClockDevice`, lookup y comparación segura en cada request, estado `ACTIVE` obligatorio en rutas operativas, rate limits, atribución técnica, idempotencia y fencing. No se agregó caché de autorización.

Sin heartbeat, la revocación se aplica en la **próxima solicitud** del equipo, no en el próximo minuto:

- Un `REVOKED` ocioso puede seguir mostrando la pantalla del fichador mientras no haga solicitudes. No puede buscar, consultar jornada, abrir o renovar mantenimiento, ni registrar o recuperar una fichada.
- Recibe `403 CLOCK_DEVICE_REVOKED` antes de ejecutar negocio y, en `photo-punch`, antes de parsear la foto. `clockDeviceRequest` cierra la sesión y `ClockDeviceGate` muestra "Dispositivo deshabilitado" sin reintentar.
- Revocar también borra en el mismo `UPDATE` el código y la sesión de mantenimiento.

Prueba: `idlePresence.test.tsx` ("revocado mientras está ocioso").

## 7. Render suspendido: workers y alertas

Render suspendido no ejecuta timers y ningún worker interno puede despertarlo. Al arrancar el proceso, `startAutomaticJobs()` dispara en el acto el postproceso durable y `maintainClockPunchAttempts()`. Por eso la primera búsqueda después del reposo puede coincidir con esas consultas; no se cambió y se mide (§10).

**Postproceso durable de fichadas** (`ClockPunchPostProcessJob`, worker cada `CLOCK_POSTPROCESS_INTERVAL_MS`, 5 s por defecto): la fila se crea en la transacción de la fichada, con estado, `nextAttemptAt`, lease de 2 minutos, fencing por `attemptCount`, marcas de pasos e idempotencia.

- Una fichada despierta Render, así que normalmente su job se procesa antes de la siguiente suspensión.
- Un retry programado para después de la suspensión no corre en su `nextAttemptAt`: corre en el tick inicial del siguiente despertar. Un lease vencido se recupera normalmente.
- No se pierde la fichada ni el job; sólo aumenta el retraso del postproceso.

**Mantenimiento de 60 s** (`CLOCK_ATTEMPT_MAINTENANCE_INTERVAL_MS`): mientras Render está suspendido quedan demorados:

- vencimiento de jornadas abiertas;
- aviso y riesgo de falta de salida;
- falta de ingreso intradía;
- expiración y retención de intentos;
- limpieza de `PENDING`;
- detección de evidencia huérfana;
- catch-up de inactividad y de falta de ingreso;
- archivo pendiente a Drive.

Al despertar, los chequeos idempotentes reevalúan con la hora actual y los schedulers con checkpoint hacen el catch-up.

> **Limitación:** con Render Free suspendido no hay garantía de crear una alerta en su minuto de vencimiento si no llega tráfico HTTP. La garantía es eventual, en el siguiente despertar. Una alerta con SLA de reloj sin fichadas ni usuarios necesita un scheduler o proceso siempre activo, fuera de esta iniciativa.

No se cambiaron reglas, consultas, intervalos, workers, checkpoints ni notificaciones.

## 8. Actualización de la PWA en equipos físicos

La PWA busca una versión nueva al abrir y una vez por hora, contra el hosting estático, sin pasar por Render. La aplica (skip waiting + recarga) sólo con el kiosco ocioso; mientras el acceso o el modo mantenimiento están abiertos el kiosco cuenta como ocupado. La versión viaja en `X-Clock-App-Version` (`VITE_APP_VERSION`) y queda en `lastAppVersion`.

Runbook por equipo:

1. Forzar la comprobación de actualización: cerrar y volver a abrir la PWA desde el ícono, o "Recargar aplicación" en el modo mantenimiento.
2. Esperar a que el kiosco esté ocioso y se aplique la versión nueva.
3. Recargar la PWA.
4. Abrir el modo mantenimiento o hacer una búsqueda para enviar `X-Clock-App-Version`.
5. Confirmar la versión en el equipo ("Versión" en el modo mantenimiento) y en Admin ("Versión" del listado).
6. Observar al menos 2 minutos sin `/clock/heartbeat` en los logs de Render (o en Network del equipo, si se puede inspeccionar).
7. Hacer una búsqueda y una fichada de prueba.

Inventario de rollout, una fila por equipo:

| Campo | Valor |
|---|---|
| Nombre administrativo | |
| Establecimiento | |
| Versión anterior / versión objetivo | |
| Fecha y hora de actualización | |
| Operador que verificó | |
| PWA instalada o navegador | |
| iPadOS / Android y versión | |
| Búsqueda de prueba | OK / falla |
| Fichada de prueba | OK / falla |
| Sin heartbeat ≥ 2 min | OK / falla |

Una fila con versión vieja o un equipo inaccesible invalida la medición agregada y bloquea la etapa 4 (§9).

Pendiente de validar en equipos físicos: iPadOS con la PWA instalada y Acceso guiado; Android instalado o en modo kiosco; pantalla bloqueada y recuperación; aprobación de un `PENDING` dentro y fuera de la ventana con pérdida y vuelta de Internet. Hasta ahora se validó en Playwright emulando iPad Pro 11 (WebKit) y Pixel 7, que no reproduce la suspensión real del JavaScript en segundo plano.

## 9. Rollout, rollback y medición

**Rollout:**

1. Baseline de siete días antes de publicar.
2. Promover los commits por `feature → pre-development → development → main` (`docs/GIT_WORKFLOW.md`).
3. Publicar el backend compatible (sin `connectivity`; el heartbeat sigue vivo).
4. Publicar la PWA nueva.
5. Actualizar y verificar cada kiosco físico (§8).
6. Marcar el momento de "flota 100 % actualizada". El período "después" empieza recién ahí.
7. Observar 72 horas, dos noches y un pico operativo.
8. Medir siete días estabilizados.

**Rollback operativo** (no hay rollback de base: no hubo cambios de datos). Los SHA son los de la rama de trabajo; si la integración los reescribe (squash), usar los del PR correspondiente:

| Problema | Acción |
|---|---|
| Arranque en frío | Revertir `f0769a3` + `ff53a72` (y `7ac7ad3`/`00e76dc` si se revierte también el Gate) |
| Fichador, o necesidad de que el kiosco detecte la revocación sin actividad | Republicar la versión anterior de la PWA; el heartbeat vuelve en el acto porque el endpoint sigue vivo |
| Vinculación `PENDING` | Revertir `b6eae5e` (con `7ac7ad3` y `00e76dc`, que tocan el mismo Gate) |
| Panel o contrato de Dispositivos | Revertir `726bc4d` coordinadamente (backend, admin y fichador), y la parte de `ClockDevicesPage` de `7ac7ad3` |

Este documento se revierte junto con los commits cuyo estado describe.

**Métricas** (valores absolutos y normalizados por fichada y por dispositivo; no se estiman porcentajes):

- Render: requests por minuto, spin-down/spin-up, tiempo activo, latencia en frío y en caliente de verificación, búsqueda y jornada, requests a `/clock/heartbeat` por versión.
- Neon: CU-h diarios (`compute_unit_seconds / 3600`), Network Transfer total y por fichada, línea de tiempo Active/Suspended, fingerprints del lookup de credencial y de `UPDATE "ClockDevice"`, consultas de los workers al arrancar, tiempo entre la última consulta y la suspensión.
- Trabajos: jobs `PENDING/PROCESSING/FAILED`, lag `createdAt → completedAt`, retries ejecutados al despertar, demora de las alertas respecto de su vencimiento, catch-ups en el primer mantenimiento posterior.

## 10. Etapa 4 bloqueada: retiro de `/api/clock/heartbeat`

No hay commit de retiro. Ruta, controlador, servicio, repositorio, limitador y contrato permanecen hasta cumplir **todos** estos gates y con una autorización explícita posterior:

- inventario completo de los dispositivos físicos;
- todos reportan la versión objetivo;
- actualización efectiva confirmada en cada PWA instalada;
- 2 minutos de observación por kiosco sin `/clock/heartbeat`;
- búsqueda y fichada de prueba por dispositivo;
- cero heartbeats antiguos durante 72 horas;
- dos ventanas nocturnas de medición sin clientes antiguos.
