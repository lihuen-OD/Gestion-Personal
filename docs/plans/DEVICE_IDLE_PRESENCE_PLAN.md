# Plan actualizado — Presencia ociosa, cold start y rollout controlado

> **Estado (2026-12-03):** etapas 1–3 y documentación implementadas en `feature/fichador-cold-start-reads`; etapa 4 bloqueada. Este plan es el registro de trabajo original: lo vigente y sus ajustes posteriores (revisiones de Codex) están en `docs/decisions/DEVICE_IDLE_PRESENCE.md`, que prevalece si difieren.

## Resumen

Se aprueba la presencia dirigida por actividad real:

- El fichador `ACTIVE` no enviará heartbeat periódico.
- Búsquedas, consultas, fichadas, recuperación y mantenimiento continuarán autenticando el dispositivo contra PostgreSQL.
- `lastSeenAt` representará el último contacto autenticado, no conexión actual.
- El panel dejará de afirmar “En línea”.
- El polling `PENDING` será temporal y acotado.
- El endpoint `/api/clock/heartbeat` permanecerá operativo durante todo el rollout.
- La eliminación del endpoint —etapa 4— queda bloqueada hasta verificar físicamente el 100 % de los kioscos conocidos.
- No habrá migraciones, cambios de producción, Render, Neon ni infraestructura.

El flujo será `feature → pre-development → development → main`.

## 1. Garantías funcionales y de seguridad

### Autorización

Se conservan sin cambios conceptuales:

- Credencial individual `ClockDevice`.
- Lookup de credencial en cada request.
- Comparación segura del secreto.
- Verificación de estado `ACTIVE`.
- Rate limits previos y por dispositivo.
- Atribución técnica de fichadas.
- Idempotencia, leasing, fencing y retries.

Un dispositivo `REVOKED`:

- Puede conservar visualmente el reloj mientras no haga solicitudes.
- No puede buscar empleados.
- No puede consultar una jornada.
- No puede abrir o renovar mantenimiento.
- No puede registrar ni recuperar una fichada.
- Recibe `403 CLOCK_DEVICE_REVOKED` antes de ejecutar negocio y, en `photo-punch`, antes de parsear la fotografía.
- Ante ese `403`, `clockDeviceRequest` cierra la sesión y `ClockDeviceGate` bloquea el kiosco.

No se agregará cache de autorización.

### Experiencia de fichada

El primer contacto después del reposo puede pagar el arranque en frío, pero:

- La espera ocurre inicialmente en la búsqueda.
- No se habilita ingreso o salida sin una respuesta real de estado.
- No se asume éxito por timeout.
- No se reintenta una fichada con otro `requestId`.
- Cámara, fotografía, detección facial y reglas de negocio permanecen intactas.

## 2. Cold start: timeouts, reintentos y duplicados

### Estado actual

La búsqueda en `fichador/src/pages/TimeClockPage.tsx`:

- Espera 250 ms de debounce.
- No tiene timeout.
- No cancela el `fetch` cuando cambia el texto; sólo ignora la respuesta anterior.
- No reintenta automáticamente un `502/503/504` o error de red.
- Puede dejar un request retenido indefinidamente.
- Puede tener requests de consultas distintas en vuelo durante un arranque frío.

La sesión sólo se invalida ante códigos explícitos `CLOCK_DEVICE_INVALID_CREDENTIAL`, `CLOCK_DEVICE_NOT_ACTIVE` o `CLOCK_DEVICE_REVOKED`. Un error de red o infraestructura no debe convertirse en uno de esos códigos.

### Política propuesta

Para lecturas idempotentes del fichador:

- Timeout de 90 segundos para una búsqueda y para la verificación inicial del dispositivo. Render documenta que un servicio Free puede tardar aproximadamente un minuto en despertar; el margen evita falsos errores prematuros.
- Cancelar el request de búsqueda cuando la consulta cambia o el componente se desmonta.
- Nunca mostrar el resultado ni el error de una consulta cancelada.
- Mantener como máximo una búsqueda en vuelo para una misma consulta normalizada.
- Reintentar secuencialmente, nunca en paralelo, sólo cuando un fallo transitorio se devuelve rápidamente:
  - `NetworkError`;
  - `502`, `503` o `504` sin código `CLOCK_*`.
- Backoff acotado: 1 segundo y 3 segundos; máximo tres intentos totales.
- Si el primer intento consume los 90 segundos y termina por timeout, no reintentar automáticamente: mostrar el error recuperable y dejar que la persona repita la búsqueda. Esto evita enviar una copia mientras la infraestructura aún puede estar resolviendo la anterior.
- No reintentar automáticamente:
  - `401` o `403`;
  - `429`;
  - errores de validación o negocio;
  - respuestas `CLOCK_*`;
  - requests abortados porque cambió la consulta.
- Un error transitorio conserva identidad y sesión.
- Un `401/403` explícito conserva el cierre actual de sesión.
- Los retries usan exactamente la misma búsqueda; no generan `requestId`, fichada ni escritura de negocio.

Durante una espera prolongada se mostrará un estado informativo —“Estamos iniciando el servicio…”— sin afirmar error y sin habilitar acciones.

### Primera consulta de jornada

Después de una búsqueda exitosa, Render y Neon ya deberían estar activos. La consulta de jornada:

- Mantiene su confirmación obligatoria.
- No recibe retry genérico nuevo.
- Si falla, conserva el botón actual de actualización.
- Nunca habilita fichar con un estado anterior o perteneciente a otro empleado.

### Contención con workers al despertar

Al iniciar el proceso, `startAutomaticJobs()` dispara inmediatamente mantenimiento y postprocesamiento. La primera búsqueda puede coincidir con esas consultas. No se cambiará este comportamiento en esta etapa; se medirá:

- latencia de la verificación del dispositivo;
- primera búsqueda cold;
- primera consulta de jornada;
- consultas y tiempo Prisma de los jobs de arranque.

## 3. Impacto de suspender Render sobre trabajos automáticos

Render suspendido no ejecuta timers. Ningún worker interno puede despertarlo.

### Postprocesamiento durable de fichadas

`ClockPunchPostProcessJob` conserva:

- fila creada en la transacción de la fichada;
- estado `PENDING/PROCESSING/FAILED/COMPLETED`;
- `nextAttemptAt`;
- lease de dos minutos;
- fencing por `attemptCount`;
- marcas de pasos completados;
- idempotencia y máximo de intentos.

Impacto:

- Una fichada nueva despierta Render, por lo que normalmente el worker inmediato procesa el job antes de la siguiente suspensión.
- Si un retry queda programado para después de que Render se suspendió, no se ejecuta en su `nextAttemptAt` exacto.
- Se ejecutará al siguiente despertar, cuando el worker haga su tick inicial.
- Un lease vencido se recupera normalmente.
- No se pierde la fichada ni el job, pero aumenta el retraso del postprocesamiento.

### Alertas y mantenimiento de 60 segundos

Mientras Render está suspendido quedan demorados:

- vencimiento de jornadas abiertas;
- aviso de falta de salida;
- riesgo de falta de salida;
- falta de ingreso intradía;
- expiración y retención de intentos;
- limpieza de `PENDING`;
- detección de evidencia huérfana;
- catch-up de inactividad;
- catch-up de falta de ingreso;
- archivo pendiente a Drive.

Al despertar:

- `maintainClockPunchAttempts()` corre inmediatamente.
- Los chequeos idempotentes reevalúan la situación con la hora actual.
- Los schedulers con checkpoint procesan catch-up.
- Los archivos y jobs durables vuelven a estar disponibles.

Limitación explícita:

> Con Render Free suspendido no existe garantía de ejecutar una alerta en su minuto de vencimiento si no llega tráfico HTTP.

La garantía pasa a ser eventual al siguiente despertar. Si se necesitara una alerta con SLA de reloj aun sin fichadas ni usuarios, haría falta un scheduler o proceso siempre activo, fuera de esta etapa.

No se modificarán reglas, consultas, intervalos, workers, checkpoints ni notificaciones en esta iniciativa.

## 4. Etapas prioritarias

### Etapa 1 — Robustecer cold start y retirar heartbeat del cliente

Cambios:

- `fichador/src/services/api/timeClockApiService.ts`:
  - búsqueda cancelable;
  - timeout de 90 segundos;
  - retries transitorios acotados;
  - eliminar el método cliente `heartbeat`.
- `fichador/src/services/api/clockDeviceApiService.ts`:
  - timeout de 90 segundos para la verificación inicial;
  - errores transitorios nunca eliminan identidad.
- `fichador/src/pages/TimeClockPage.tsx`:
  - abortar búsqueda obsoleta;
  - impedir resultados/errores tardíos;
  - estado informativo de arranque.
- `fichador/src/features/device/ClockDeviceGate.tsx`:
  - retirar `useClockDeviceHeartbeat`;
  - conservar `useClockWakeLock`.
- Eliminar `fichador/src/features/device/useClockDeviceHeartbeat.ts`.
- Adaptar scripts de aislamiento, configuración PWA y E2E.

El backend mantiene completamente operativo `POST /api/clock/heartbeat`.

### Etapa 2 — Presencia honesta y módulo Dispositivos sin polling

Backend:

- Mantener `lastSeenAt`, `lastIp`, `lastUserAgent` y `lastAppVersion`.
- Mantener `touchIfStale` en toda operación real.
- Activar `recordPresence: true` también en rutas `ACTIVE` de mantenimiento, sin crear requests nuevos.
- Dejar de derivar `ONLINE/OFFLINE/NEVER_SEEN`.
- Retirar `connectivity` de listados y diagnóstico.
- No modificar `schema.prisma`.

Admin:

- Cargar dispositivos al abrir.
- Eliminar el intervalo de 30 segundos.
- Refrescar:
  - manualmente;
  - una vez al volver visible la página;
  - después de editar, revocar, activar o eliminar.
- Eliminar la columna “Conexión”.
- Mostrar estado de autorización separado de “Última actividad autenticada”.
- Explicar que el sistema no confirma conexión actual sin una operación.
- No afirmar “En línea” aunque `lastSeenAt` sea reciente.

Mantenimiento:

- Conservar “Internet” local.
- Conservar “Última verificación con el servidor”.
- Retirar conectividad derivada de `lastSeenAt`.

### Etapa 3 — Acotar `PENDING` y recuperación inicial

- Polling cada 7,5 segundos sólo durante una ventana de vinculación activa con código en memoria.
- Ventana máxima de diez minutos desde registro o renovación.
- Una identidad `PENDING` recargada sin código realiza una verificación inicial, pero no polling permanente.
- Agregar “Consultar aprobación”.
- “Generar código nuevo” abre una nueva ventana acotada.
- Tras fallar la verificación inicial, ejecutar una sola secuencia de backoff:
  - 5 s;
  - 10 s;
  - 20 s;
  - 30 s;
  - 60 s.
- Después, requerir reintento manual.
- `online` adelanta el retry sólo mientras la ventana automática siga activa.
- Mantener intacta la limpieza durable de pendientes abandonados.

### Etapa 4 — Bloqueada

No se planificará un commit ejecutable de retiro del endpoint hasta cumplir todos los gates:

- Inventario completo de dispositivos físicos.
- Todos reportan la versión objetivo.
- Actualización efectiva confirmada en cada PWA instalada.
- Dos minutos de observación por kiosco sin `/clock/heartbeat`.
- Búsqueda y fichada de smoke por dispositivo.
- Cero heartbeats antiguos durante 72 horas.
- Dos ventanas nocturnas de medición sin clientes antiguos.

Hasta entonces permanecen:

- ruta;
- controlador;
- servicio;
- repositorio;
- limitador;
- contrato compatible.

## 5. Control de versiones de kioscos

Usar `VITE_APP_VERSION`/`X-Clock-App-Version`, ya existentes.

Para cada dispositivo registrar en el runbook de rollout:

- nombre administrativo;
- establecimiento;
- versión anterior;
- versión objetivo;
- fecha y hora de actualización;
- operador que verificó;
- PWA instalada o navegador;
- iPadOS/Android y versión;
- prueba de búsqueda;
- prueba de fichada;
- ausencia de heartbeat durante al menos dos minutos.

Verificación efectiva:

1. Forzar comprobación de actualización del service worker.
2. Esperar que el kiosco esté ocioso y aplicar la nueva versión.
3. Recargar la PWA.
4. Abrir modo mantenimiento o realizar una búsqueda para enviar `X-Clock-App-Version`.
5. Confirmar la versión en el dispositivo y en el panel.
6. Revisar Network/telemetría y confirmar que no aparece `/clock/heartbeat`.

Una fila con versión vieja o un equipo inaccesible invalida la medición agregada y bloquea la etapa 4.

El período “después” para CU-h comienza únicamente cuando el inventario alcanza el 100 % verificado.

## 6. Commits pequeños propuestos

Cada commit debe quedar verde individualmente.

### Commit 1

`fix(fichador): harden cold-start device reads`

Incluye:

- timeout de verificación inicial;
- timeout y retries transitorios de búsqueda;
- cancelación de búsquedas obsoletas;
- protección de sesión ante fallos de infraestructura;
- estado informativo de arranque;
- tests unitarios de timeout, abort, retry y rechazo de credencial.

Rollback:

- Revertir sólo este commit devuelve el comportamiento de red anterior.
- No afecta datos ni contratos backend.

### Commit 2

`perf(fichador): stop periodic active-device heartbeat`

Incluye:

- retirar hook del Gate;
- eliminar hook y método API;
- mantener Wake Lock;
- adaptar aislamiento del bundle, PWA y E2E;
- test de 30 minutos ociosos sin requests.

Rollback:

- Republicar este commit inverso hace que el heartbeat vuelva inmediatamente porque el backend todavía conserva el endpoint.

### Commit 3

`perf(fichador): bound pending-device polling`

Incluye:

- ventana de diez minutos;
- consulta manual de aprobación;
- backoff inicial finito;
- corte de listeners/timers;
- tests de activación, vencimiento, recarga y recuperación de red.

Rollback:

- Revierte únicamente el comportamiento `PENDING`.
- No afecta dispositivos ya activos ni fichadas.

### Commit 4

`refactor(clock-devices): report authenticated activity instead of connectivity`

Incluye atómicamente:

- retirar conectividad derivada backend;
- registrar presencia en mantenimiento real;
- adaptar DTO administrativo y de mantenimiento;
- eliminar polling del módulo Dispositivos;
- refresh manual/por visibilidad/mutación;
- textos y estilos;
- tests backend, admin y mantenimiento.

Rollback:

- Restaura el contrato anterior y su presentación.
- El heartbeat backend continúa disponible, por lo que el panel anterior vuelve a funcionar.

### Commit 5

`docs: define idle-presence rollout and suspended-job behavior`

Incluye:

- nueva ADR de optimización;
- contratos actuales;
- seguridad;
- performance;
- operación de kioscos;
- runbook de actualización física;
- impacto sobre jobs y alertas;
- gates de medición y etapa 4 bloqueada.

Rollback:

- No operativo; debe revertirse junto con los commits cuyo estado documenta.

No habrá commit de etapa 4 en esta iniciativa inicial.

## 7. Pruebas obligatorias

### Cold start

- Request retenido durante 60–90 segundos sin falso error.
- `502/503/504` rápido seguido de éxito.
- Error de red seguido de éxito.
- Timeout total sin retry automático duplicado.
- Cambio de búsqueda aborta y no muestra respuesta vieja.
- Dos renders de la misma consulta no crean requests paralelos.
- `401/403` no se reintenta y bloquea sesión.
- `429` no se reintenta.
- Un `503` no invalida identidad ni sesión.
- Estado de jornada nunca reutiliza el de otro empleado.

### Inactividad

- `ACTIVE` abierto 30 minutos: cero API calls periódicas.
- Pantalla Wake Lock activa: cero tráfico.
- Pantalla apagada/background/foreground: cero heartbeat.
- Service worker consulta sólo el hosting estático.
- Modo mantenimiento genera tráfico únicamente durante su sesión temporal.

### Revocación

- Revocado mientras está ocioso: sigue mostrando reloj.
- Primera búsqueda posterior: `403`, Gate bloqueado.
- Revocado con empleado seleccionado: consulta/foto rechazada antes de negocio.
- Revocado durante recuperación: sesión cerrada, sin nuevos polls.
- Cero fichadas y cero fotografías persistidas después de revocación.

### Durabilidad

- Job `PENDING` antes de reinicio: completado en el siguiente arranque.
- Lease vigente no se roba.
- Lease vencido se recupera con fencing.
- Retry cuyo `nextAttemptAt` vence mientras Render está suspendido se ejecuta al despertar.
- Catch-ups conservan checkpoints e idempotencia.
- Cierre mensual continúa bloqueado ante postprocesos pendientes.
- Ninguna regla de alerta cambia.

### Plataformas y concurrencia

- iPadOS PWA instalada y Acceso guiado.
- Android instalado/kiosk.
- Pantalla visible, bloqueada y recuperación.
- Cinco o más kioscos ociosos.
- Primera búsqueda simultánea desde varios kioscos después de cold start.
- Varias fichadas simultáneas.
- Deploy/reinicio durante una fichada incierta.

## 8. Rollout y medición

### Rollout

1. Baseline de siete días.
2. Promover commits 1–5 por `feature → pre-development → development → main`.
3. Publicar backend compatible.
4. Publicar PWA nueva.
5. Actualizar y verificar cada kiosco físico.
6. Marcar el momento de “flota 100 % actualizada”.
7. Observar 72 horas, dos noches y un pico operativo.
8. Medir siete días estabilizados.
9. Mantener etapa 4 bloqueada hasta una autorización posterior.

### Rollback operativo

- Fallo de cold start: revertir commit 1.
- Fallo de fichador o necesidad de revocación visual rápida: republicar versión anterior; el endpoint sigue vivo.
- Problema `PENDING`: revertir commit 3.
- Problema de panel/contrato: revertir commit 4 coordinadamente.
- No hay rollback de DB.

### Métricas

Render:

- Total Requests por minuto.
- Spin-down/spin-up.
- Tiempo activo.
- Latencia cold de verificación, búsqueda y jornada.
- Latencia warm.
- Requests `/clock/heartbeat` por versión.

Neon:

- CU-h diarios y `compute_unit_seconds / 3600`.
- Network Transfer total y por fichada.
- Timeline Active/Suspended.
- Fingerprints de lookup y `UPDATE ClockDevice`.
- Consultas de worker durante arranque.
- Tiempo entre última consulta y suspensión.

Trabajos:

- Jobs `PENDING/PROCESSING/FAILED`.
- Lag `createdAt → completedAt`.
- Retries ejecutados después de despertar.
- Tiempo de creación de alertas respecto de su vencimiento.
- Catch-ups ejecutados en el primer mantenimiento posterior.

No se estimarán porcentajes. Se reportarán valores absolutos y normalizados por cantidad de fichadas y dispositivos.

## Restricciones finales

- Sin migraciones ni cambios de datos.
- Sin consultas o modificaciones en producción durante implementación.
- Sin cambios de Render, Neon o infraestructura.
- Sin cron, WebSocket, SSE, push ni servicio pago.
- Sin cambios de reglas de fichada, horas, turnos o alertas.
- Sin cambios de los workers de 5 y 60 segundos.
- Endpoint heartbeat conservado durante etapas 1–3.
- Etapa 4 bloqueada hasta verificación física completa y autorización posterior.
