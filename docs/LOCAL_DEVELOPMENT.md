# Local Development

## Objetivo

Guía breve para levantar el backend real y preparar el frontend para empezar a consumir API.

## TypeScript en VS Code

Con la raíz `Gestion-Personal` abierta, `.vscode/settings.json` ofrece el
SDK de `backend/node_modules/typescript/lib`. Ejecutar **TypeScript: Select
TypeScript Version → Use Workspace Version** con un archivo `.ts` abierto.
El editor debe usar la versión instalada por el proyecto (actualmente 5.9.3
en los tres paquetes), igual que los comandos de validación.

Un editor con TypeScript 6 puede advertir que `moduleResolution: "Node"`
(alias de `node10`, usado por el backend CommonJS) está deprecado. No agregar
`ignoreDeprecations: "6.0"` mientras el compilador del proyecto sea 5.9:
lo rechaza con TS5103. La migración real a un resolver moderno queda
pendiente; requiere adaptar los imports dinámicos sin extensión y validar
los tests, además de cambiar `module`/`moduleResolution` juntos. Seleccionar
el SDK del proyecto alinea el editor; no constituye esa migración.

## Backend

Entrar a:

```bash
cd backend
```

Crear `.env` desde ejemplo:

```bash
copy .env.example .env
```

Configurar:

```bash
DATABASE_URL="connection string de Neon development"
PORT=4002
CORS_ORIGIN=http://localhost:5173
JWT_ACCESS_SECRET="valor-local-seguro"
JWT_REFRESH_SECRET="valor-local-seguro"
STORAGE_PROVIDER=local
```

`JSON_BODY_LIMIT` ya no existe (F11): los límites de body están fijos en
`backend/src/shared/http/bodyLimits.ts` (1 MiB general, 6 MiB la foto de
fichada, 36 MiB los documentos). Si tu `backend/.env` todavía lo tiene, se
ignora; se puede borrar.

Instalar dependencias:

```bash
npm install
```

Generar Prisma Client:

```bash
npm run prisma:generate
```

Aplicar migraciones:

```bash
npm run prisma:migrate:dev
```

Seed inicial:

```bash
DEMO_SEED_PASSWORD="<contraseña-demo-local>" npm run prisma:seed
```

El seed se niega a ejecutar si `APP_ENV=production` o `NODE_ENV=production`. La
contraseña debe configurarse localmente mediante `DEMO_SEED_PASSWORD`; no tiene
valor por defecto y no debe versionarse.

Levantar backend:

```bash
npm run dev
```

Health check:

```txt
GET http://localhost:4002/api/health
```

## Usuarios seed

```txt
RRHH:
admin@losod.local

Supervisor:
supervisor@losod.local

Carga horaria:
carga@losod.local
```

Los tres usuarios usan la contraseña local configurada en
`DEMO_SEED_PASSWORD` al crearse.

### Habilitar los accesos rápidos del login (sólo mientras el sistema está en prueba)

Desde la Etapa 15C (`docs/decisions/DEMO_CREDENTIALS_CONTAINMENT_15C.md`),
el login siempre arranca con email y contraseña vacíos, y los tres botones
de acceso rápido (RRHH / Supervisión / Carga horaria) sólo se renderizan
si `VITE_DEMO_MODE=true` **y** el perfil tiene su email y password
completos — nunca hay credenciales hardcodeadas ni por defecto en el
código. Si falta un email o password para un perfil, ese botón
simplemente no aparece (la pantalla no se rompe).

Para verlos en desarrollo local, crear `frontend/.env.local` (gitignoreado,
nunca se versiona) con:

```bash
VITE_DEMO_MODE=true
VITE_DEMO_ADMIN_EMAIL="admin-local@example.com"
VITE_DEMO_ADMIN_PASSWORD="<password-local>"
VITE_DEMO_SUPERVISOR_EMAIL="supervisor-local@example.com"
VITE_DEMO_SUPERVISOR_PASSWORD="<password-local>"
VITE_DEMO_CARGA_EMAIL="carga-local@example.com"
VITE_DEMO_CARGA_PASSWORD="<password-local>"
```

Usar ahí los mismos emails de los usuarios seed (arriba) y la contraseña
local que se haya configurado en `DEMO_SEED_PASSWORD`. Estas variables
`VITE_*` quedan embebidas en el build de Vite (públicas por definición) —
usarlas sólo en un ambiente de prueba/demo controlado, **nunca** con un
email o contraseña de una cuenta productiva real.

## Frontend

Crear:

```txt
frontend/.env
```

Contenido:

```bash
VITE_API_URL=http://localhost:4002/api
VITE_DEMO_MODE=false
```

Levantar frontend según el script del proyecto:

```bash
cd frontend
npm run dev
```

## Fichador standalone (`fichador/`)

App React/Vite independiente que sólo contiene el fichador (F1 de
`docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md`). No necesita el frontend
administrativo levantado. El admin no tiene fichador: desde F11 tampoco tiene
la ruta `/fichador`.

Crear `fichador/.env` (gitignoreado) a partir de `fichador/.env.example`:

```bash
VITE_API_URL=http://localhost:4002/api
```

No hay credencial de build: cada navegador/equipo se enrola con **Configurar
dispositivo** y RRHH lo aprueba (ver abajo). Si un `.env` local viejo todavía
tiene `VITE_CLOCK_DEVICE_TOKEN` (fichador/frontend) o `CLOCK_DEVICE_TOKEN`
(backend), se puede borrar: ya nadie los lee.

El backend tiene que aceptar el origin del fichador: en `backend/.env`,
`CORS_ORIGIN` debe incluir `http://localhost:5175` (lista explícita, sin `*`),
por ejemplo `CORS_ORIGIN=http://localhost:5174,http://localhost:5175`.
Reiniciar el backend después de cambiarlo.

```bash
cd fichador
npm install
npm run dev          # http://localhost:5175 (puerto fijo, strictPort)
npm run test         # unit/componente (Vitest)
npm run build        # tsc + vite build + dist/_headers + chequeo de aislamiento
npm run e2e          # Playwright con el API mockeado (no toca datos): journey + fichada completa (F8)
npm run e2e:pwa      # PWA contra build + preview: SW, precache y offline (puerto 5195)
npm run icons        # regenera los íconos placeholder de la PWA
```

El service worker (F3) sólo existe en el build: `npm run dev` no lo registra.
Para probar la PWA a mano: `npm run build && npx vite preview` y abrir
`http://localhost:5175`. MediaPipe (WASM y modelo) e Inter son self-hosted, así
que el fichador no necesita Internet para abrir ni para la cámara; sí lo
necesita para buscar y fichar contra el backend.

`npm run build` falla si el fichador importa algo de fuera de `fichador/src` o
si el bundle contiene marcas de módulos administrativos
(`fichador/scripts/check-bundle-isolation.mjs`).

## Puertos

Recomendado:

```txt
Backend:            http://localhost:4002/api
Frontend (admin):   http://localhost:5174
Fichador:           http://localhost:5175
```

Los tres pueden correr a la vez. El e2e del fichador levanta sus propios Vite
con el API mockeado:

- `5185`, con el detector de rostros real;
- `5186`, con un detector **falso** (`FICHADOR_E2E_FAKE_FACE=1`, alias de
  `@mediapipe/tasks-vision` a `e2e/support/fakeTasksVision.ts`) para recorrer
  la fichada completa con la cámara falsa de Chromium.

El detector falso nunca llega al build: `npm run build` falla si encuentra su
marca. Ver `docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md` §27.

Si el backend usa otro puerto, actualizar ambos valores con el mismo puerto:

```bash
PORT=<PUERTO_BACKEND>
VITE_API_URL=http://localhost:<PUERTO_BACKEND>/api
```

## Mostrar la app con VS Code Dev Tunnels

Para mostrar el entorno de prueba local a otras personas sin deployar. No
toca producción; funciona mientras tu PC y VS Code estén prendidos.

### Uso normal

```bash
cd backend && npm run dev     # http://localhost:4002/api
cd frontend && npm run dev    # http://localhost:5174 -> API localhost
cd fichador && npm run dev    # http://localhost:5175 -> API localhost
```

### Enrolamiento local del fichador (F5)

1. Abrir `http://localhost:5175` y pulsar **Configurar dispositivo**. No hay
   registro automático al cargar.
2. Ingresar el código mostrado desde el admin local:
   **Configuración → Dispositivos de fichada** (`/configuracion/dispositivos-fichada`),
   asignar nombre/sector y aprobar.
3. La PWA consulta estado cada 7,5 segundos durante 10 minutos desde que se
   generó el código y muestra el fichador al quedar `ACTIVE`. Pasada esa
   ventana, o después de recargar, usar **Consultar aprobación** o **Generar
   código nuevo** (abre otra ventana).

La identidad `{id, secret}` queda en IndexedDB del origin 5175. El código claro
no se persiste: si se recarga una solicitud pendiente, usar **Generar código
nuevo**. Para reiniciar deliberadamente un equipo revocado o con la
autorización perdida, usar **Configurar como nuevo dispositivo** /
**Reconfigurar dispositivo** (piden confirmación); el registro revocado
permanece en backend para auditoría. El modo navegador se permite para
desarrollo local, aunque la política operativa es instalar la PWA en la
pantalla de inicio.

Desde F6 sólo un equipo `ACTIVE` puede buscar empleados, consultar estado o
fichar: sin aprobar, el backend responde `403` aunque la pantalla se forzara.
Para probar la revocación en caliente: con el fichador abierto, revocar el
equipo desde **Configuración → Dispositivos de fichada** y escribir una
búsqueda: el fichador se cierra y muestra "Dispositivo deshabilitado".

### API del fichador y cooldown (F7/F8)

El backend sirve las rutas operativas sólo en `/api/clock/*` (fichadas
`KIOSK`). El alias `/api/time-entries/clock/*` se retiró en F11 y responde 404.
Un fichador de una rama anterior a F8 (por ejemplo `development`, que todavía
tiene el de F6) sólo funciona contra el backend de esa misma rama.

Cooldown: dos fichadas **distintas** del mismo empleado separadas por menos de
`CLOCK_PUNCH_COOLDOWN_SECONDS` (default 60, en `backend/.env`) responden
`409 CLOCK_PUNCH_COOLDOWN` con `retryAfterSeconds`; el reintento del mismo
`requestId` no se ve afectado. Para probar IN → OUT seguidos en local sin
esperar, levantar el backend con `CLOCK_PUNCH_COOLDOWN_SECONDS=0` (nunca en un
entorno compartido) o esperar la ventana.

Test de integración contra PostgreSQL local (cooldown y concurrencia reales,
opt-in; vacía la base indicada, que debe ser `localhost` y llamarse `clock_it*`):

```bash
createdb -h localhost clock_it
cd backend
DATABASE_URL="postgresql://<usuario>@localhost:5432/clock_it" npx prisma db push --skip-generate
CLOCK_IT_DATABASE_URL="postgresql://<usuario>@localhost:5432/clock_it" npx vitest run src/modules/clock/clock.integration.test.ts
```

Sin `CLOCK_IT_DATABASE_URL` el test se saltea (CI no lo corre).

### Presencia y dispositivos (F9, redefinida en 2026-12)

**Sin heartbeat.** Con el equipo `ACTIVE` y ocioso, la PWA no manda ninguna
solicitud: en la pestaña Network del fichador no aparece tráfico a la API hasta
buscar, fichar o abrir el modo mantenimiento. `POST /api/clock/heartbeat`
sigue en el backend sólo por compatibilidad (`docs/decisions/DEVICE_IDLE_PRESENCE.md`).

En **Configuración → Dispositivos de fichada** cada equipo muestra
"Autorización" y "Última actividad autenticada" (la última búsqueda, fichada,
consulta de estado o sesión de mantenimiento). No hay estado "En línea". El
listado carga al abrir, al volver a la pestaña, con **Actualizar** y después de
cada acción; no se refresca solo.

**Editar.** Desde el mismo listado se edita el nombre y el establecimiento:

- se puede en `PENDING` y en `ACTIVE`, no en `REVOKED`;
- el nombre aparece en Asistencia como "Kiosco · <nombre>" en las fichadas de
  ese equipo.

**Limpieza.** La de solicitudes `PENDING` abandonadas (más de 24 h sin
contacto) corre en el tick de mantenimiento, así que en local sólo se ejecuta
con `AUTOMATIC_JOBS_ENABLED=true`.

Integración contra PostgreSQL local, opt-in. Usa su **propia** base, porque
vacía la indicada al empezar; así puede correr en paralelo con la de F7:

```bash
createdb -h localhost clock_it_devices
cd backend
DATABASE_URL="postgresql://<usuario>@localhost:5432/clock_it_devices" npx prisma db push --skip-generate
CLOCK_DEVICES_IT_DATABASE_URL="postgresql://<usuario>@localhost:5432/clock_it_devices" npx vitest run src/modules/clock-devices/clockDevices.integration.test.ts
```

**Tests unitarios del fichador.** Ya no pueden salir a la red: un `fetch` que
el test no stubbea falla como "sin conexión" (`src/test/setupTests.ts`). Así
ninguna consulta del Gate llega a un backend real en `localhost`.

### Hardening del fichador (F11)

**CSP.** Desde F11 la CSP del fichador es enforced. `npm run dev` no la manda
(HMR usa scripts inline); para probar con la política real usar el build:
`npm run build && npx vite preview`, que sirve los mismos headers que el
hosting. `npm run e2e:pwa` incluye `e2e/csp.pwa.ts`: la app y el detector real
cargan sin violaciones.

**Una sola configuración del API (corrección CSP local, 2026-11-03).**
En una terminal, `cd backend && npm run dev`; en otra:

```bash
cd fichador
VITE_API_URL=http://localhost:4002/api npm run dev
```

Abrir `http://localhost:5175`. También se puede guardar esa variable en
`fichador/.env.local` (ignorado por Git). Vite respeta `.env`, `.env.local`,
`.env.[mode]`, `.env.[mode].local`, en ese orden; la variable exportada en la
terminal gana sobre los archivos. Reiniciar Vite después de cambiarla.

Para probar CSP y PWA, detener dev antes de usar el mismo puerto:

```bash
VITE_API_URL=http://localhost:4002/api npm run build
npm run preview
```

El plugin `scripts/write-hosting-headers.mjs` genera `_headers` **dentro de
Vite**, desde el mismo entorno resuelto del bundle (incluido `--mode`).
Preview lee el bloque de seguridad de ese artefacto: cambiar `VITE_API_URL`
al arrancar preview ya no cambia su CSP. Para cambiar el API hay que
reconstruir. Si falta `_headers` o su CSP, preview falla y pide reconstruir;
nunca sirve silenciosamente un build sin política. Netlify sigue exigiendo
una URL HTTPS válida, sin localhost, comodines ni credenciales, y falla
antes de generar assets si el entorno no cumple.

**Si dev muestra una CSP de un preview viejo.** Comprobar primero
`curl -I http://localhost:5175/`: dev no envía CSP, mientras que preview sí.
Dev no registra service workers nuevos, pero eso no elimina uno instalado
antes en ese mismo origin. Una pestaña abierta o un documento servido por
ese worker puede conservar los headers de un build anterior. En DevTools,
Network, revisar el documento y si indica `from ServiceWorker`; Application
→ Service Workers permite comprobar el worker de `http://localhost:5175`.
Si se confirma ese caso, desregistrar **sólo ese worker**, cerrar las
pestañas/PWA de ese origin y volver a abrir dev. No usar “Clear site data” ni
borrar IndexedDB: allí vive la identidad del dispositivo. No se necesita
reconfigurar ni borrar dispositivos del backend.

Diagnóstico de esta corrección: el proceso real en 5175 era `npm run dev`,
sin CSP; no había `.env*` locales salvo `.env.example`, y la IP reportada no
aparecía en `fichador/` (incluidos `dist` y archivos ignorados). Se reprodujo
el desajuste anterior iniciando preview con un API distinto del build:
bundle local, CSP con el origin del entorno de preview. El origen histórico
de la IP en la pestaña del usuario no pudo verificarse por falta de acceso a
ese navegador; un worker/documento anterior es una hipótesis, no un hecho
confirmado. No se modificaron sus datos del navegador.

**Auditoría de fichada.** Se escribe en la misma transacción que la fichada:
el `AuditLog` existe apenas la fichada responde 201, sin demoras.

**Body.** Un body por encima del límite de su ruta responde `413
PAYLOAD_TOO_LARGE` y un JSON mal formado `400 INVALID_JSON` (antes, 500).

### Operación de kiosco (F10)

**Pantalla encendida.** Con el equipo `ACTIVE` y la página visible, el
fichador pide que la pantalla no se apague. Si el navegador no lo soporta o
lo rechaza, no pasa nada; en desarrollo queda un `console.info`
`CLOCK_WAKE_LOCK_UNAVAILABLE`.

**Cámara.**

- Se abre en cada fichada.
- Al confirmar, la foto queda congelada mientras se registra.
- Si se cambia de pestaña con la cámara abierta, se apaga y al volver aparece
  "La cámara se pausó. Volvé a iniciar la captura.".

Para ver la foto congelada sin un backend lento, usar el E2E
`punchFlow.spec.ts` ("backend lento").

**Guía de instalación.**

- Se ve en la pantalla "Configurar este dispositivo", sin identidad
  guardada. Para volver a verla, borrar los datos del sitio del origin 5175.
- Los pasos de iOS se ven emulando un iPad en DevTools. El estado "instalado"
  se ve instalando desde Chrome la app servida con `npm run build && npx vite
  preview` (en `npm run dev` no hay manifest ni service worker).
- En iOS, Safari y el ícono de inicio no comparten almacenamiento: un equipo
  configurado en Safari se configura de nuevo desde el ícono y RRHH aprueba
  esa nueva solicitud.

**Dispositivos físicos reales.** F12-local cerró en PASS sobre Mac. La prueba
de compatibilidad en iPadOS/Android se difirió deliberadamente al futuro
staging público con HTTPS válido, cuando esté seleccionado el hardware final;
no se considera un FAIL. Ver la decisión de cierre de F12 y el plan §31.

**Prisma Client y cambio de rama.** Después de cambiar de rama, si el
`schema.prisma` cambió, correr `npx prisma generate` en `backend/` y
reiniciar `tsx watch`, que no vigila `node_modules`. Si no, el backend puede
responder 500 con un `PrismaClientValidationError`, por ejemplo "Unknown
field `province` for select statement on model `Zone`": el código de una rama
contra el cliente generado con el schema de otra.

### Para mostrar la app con VS Code Tunnel

1. Levantar backend: `cd backend && npm run dev`.
2. Pestaña **Puertos** de VS Code: reenviar `4002`.
3. Reenviar `5174`.
4. Poner ambos en visibilidad **Pública** (clic derecho → Visibilidad del
   puerto). Un `4002` privado se ve en el navegador como error de CORS.
5. Configurar una sola vez (se repite sólo si la URL del tunnel cambia):
   - `frontend/.env.tunnel.local` (gitignoreado, copiar de
     `frontend/.env.tunnel.local.example`):
     `VITE_API_URL=https://XXXXXXXX-4002.brs.devtunnels.ms/api`
   - `backend/.env`, agregar el origin del frontend tunnel (sin `/` final) y
     reiniciar el backend:
     `CORS_ORIGIN=http://localhost:5174,https://XXXXXXXX-5174.brs.devtunnels.ms`
6. Frontend: `cd frontend && npm run dev:tunnel`.
7. Compartir sólo la URL del `5174`.

### Para volver a local

```bash
cd frontend && npm run dev
```

Qué archivo gana (Vite pisa clave por clave, el último manda):

| Comando              | Archivos cargados, en orden                          |
| -------------------- | ---------------------------------------------------- |
| `npm run dev`        | `.env` → `.env.local`                                |
| `npm run dev:tunnel` | `.env` → `.env.local` → `.env.tunnel.local`          |

`.env.tunnel.local` define sólo `VITE_API_URL`; el modo demo y sus perfiles
se heredan de `.env.local`, así el tunnel muestra la misma app de prueba.
Las credenciales demo quedan visibles para quien abra el link (como toda
variable `VITE_*`): usar sólo cuentas de prueba con contraseña exclusiva.
La auth no usa cookies (Bearer + refresh en body, `sessionStorage`), así que
cross-origin alcanza con CORS. Quienes entran por el tunnel comparten el rate
limit de login (misma IP local).
Dev Tunnels es sólo una herramienta temporal para mostrar la app local en una
revisión; no forma parte de la arquitectura de despliegue. En desarrollo local
(directo o por tunnel) `TRUST_PROXY_HOPS` queda en `0` y
`CLIENT_IP_DIAGNOSTICS_ENABLED` en `false`: no se mide ni se ajusta nada para
el tunnel. La medición de proxies se hace en el deploy real del backend (ver
`docs/SECURITY_STANDARDS.md` → "Client IP behind proxies").

## Notas de seguridad

- No commitear `.env`.
- No pegar credenciales en documentación.
- La URL real de Neon debe vivir solo en `.env` local o secrets del entorno.
- Rotar credenciales antes de producción si fueron compartidas por chat o canales no seguros.

## Archivos y Cloudinary

Durante desarrollo local se puede usar:

```bash
STORAGE_PROVIDER=local
```

Con ese modo, el backend guarda archivos de prueba en `backend/uploads` y genera una referencia local sin depender de credenciales externas.

Cuando se active Cloudinary al final del proyecto, configurar:

```bash
STORAGE_PROVIDER=cloudinary
CLOUDINARY_CLOUD_NAME=
CLOUDINARY_API_KEY=
CLOUDINARY_API_SECRET=
CLOUDINARY_FOLDER=gestion-personal
```

El frontend ya envia el archivo al backend como `fileBase64` y el backend decide si lo resuelve con storage local o Cloudinary.

Desde la Etapa 15D.2 (`docs/decisions/STORAGE_UPLOAD_POLICY_15D2.md`), qué
provider recibe un upload nuevo puede configurarse por propósito con
`DOCUMENT_STORAGE_PROVIDER` (documentos) y `PUNCH_PHOTO_STORAGE_PROVIDER`
(fotos/evidencia de fichada), con `DEFAULT_STORAGE_PROVIDER` como default
compartido si no se define una específica. Dejarlas vacías (como en
`.env.example`) es compatible: todo sigue resolviendo por `STORAGE_PROVIDER`
como hasta ahora. La lectura/eliminación de un archivo ya existente nunca
usa estas variables — sigue por `StorageFile.storageProvider` persistido
(Etapa 15D.1, `docs/decisions/STORAGE_PROVIDER_REGISTRY_15D1.md`).

Desde la Etapa 15D.3 (`docs/decisions/CLOUDINARY_SECURE_DELIVERY_15D3.md`),
todo upload nuevo a Cloudinary queda con delivery `authenticated` — no es
configurable todavía, no hace falta ninguna variable nueva. El backend nunca
entrega al cliente una URL pública permanente de Cloudinary: descarga el
archivo del proveedor y lo sirve como respuesta autenticada, igual que con
local o Google Drive. Para probar Cloudinary en local hace falta una cuenta
real (`CLOUDINARY_CLOUD_NAME`/`CLOUDINARY_API_KEY`/`CLOUDINARY_API_SECRET`
propios, nunca commiteados) — el mecanismo de descarga autenticada no fue
validado contra una cuenta real durante 15D.3 (ver riesgo residual en el
documento de decisión).
