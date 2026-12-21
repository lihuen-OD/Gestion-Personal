# NT5: fotografías de fichadas y Object Storage

Rama `feat/network-transfer-optimization`. Commit local, sin push y sin Neon. NT5 no cambia la captura, el reconocimiento facial ni la subida de la foto en la fichada.

## Recorrido auditado

1. El fichador captura la foto (800 px, JPEG 0,82, unos 100 KB) y la envía en `POST /clock/photo-punch`. El backend la sube a Object Storage y guarda un `StorageFile` con `checksum`, que es el SHA-256 del contenido. **NT5 no toca este camino.**
2. En Asistencia, «Ver foto» hace `GET /time-entries/attendance/punches/:id/photo`. Ese pedido hace tres cosas:
   - autoriza al usuario: `requireAuth`, rol y alcance por empleado (`employeeAccessWhere`), con **una consulta** a PostgreSQL;
   - descarga el objeto **completo** desde Object Storage (firma S4 desde Render);
   - reenvía la foto completa al navegador (salida de Render).
3. El frontend la descarga con `fetch` y la muestra como `blob:` dentro del modal. Libera la URL al cerrar el modal y al desmontar la página.
4. Toda la API responde `Cache-Control: no-store` (`app.ts`).

**Problema detectado.** Cada apertura repetía el recorrido completo, también cuando era la misma foto en la misma sesión (cambiar entre fotos, revisar un caso, volver a mirarlo). No había validador (ETag) ni copia en memoria. La lista de Asistencia no descarga fotos: solo lleva metadatos.

## Implementado

- **Revalidación condicional, sin almacenamiento persistente.**
  - **Backend.**
    - El ETag sale del contenido: `"sha256-<checksum>"`. No depende del provider ni de la clave, así que sigue siendo válido aunque la foto se archive.
    - Con `If-None-Match` vigente, el backend responde **304 después de autorizar y antes de descargar**. Así una foto ya vista no vuelve a salir de Object Storage ni de Render.
    - Sin `checksum` (fotos anteriores a `StorageFile`) o con una URL pública heredada, el comportamiento es el mismo que antes.
    - `Cache-Control: no-store` no cambia.
    - CORS expone `ETag`, porque el frontend está en otro origen.
  - **Frontend** (`punchPhotoCache.ts`).
    - Guarda las fotos **solo en la memoria de la pestaña**: hasta 20 fotos u 8 MB, con descarte de la menos reciente (LRU).
    - Cada vista va al servidor con `If-None-Match` y `cache: "no-store"`.
    - Un 304 reutiliza la copia. Un 401, 403 o 404 o un error de red la descartan, y la copia **nunca** se muestra en su lugar.
    - Se vacía con `clearAllAppCaches`: al cerrar sesión, al cambiar de cuenta y cuando falla el login. Cada vaciado abre una **generación de sesión** nueva: aborta las descargas pendientes y descarta toda respuesta tardía de una generación anterior, exitosa o fallida, sin tocar la caché ni llegar a la UI.
    - Dos aperturas simultáneas de la misma foto comparten una sola request.
- **Concurrencia en Asistencia.** Si se abre otra foto antes de que llegue la anterior, la respuesta vieja ya no reemplaza a la nueva ni deja una URL `blob:` sin liberar.
- **Consulta más chica.** La lectura de la evidencia ahora trae solo lo que se usa, más `checksum`.

## Medición (`scripts/network-transfer/photoBenchmark.mts`)

**Entorno:**
- Base local `nt_bench_photo` (clon de `nt_bench`).
- Object Storage **simulado** en el mismo proceso, con 60 ms de latencia por GET.
- 10 fotos sintéticas de 110 KB.
- La app real, con autenticación y alcance reales, detrás de proxies que cuentan bytes.

**Escenario:** 10 primeras vistas y 2 rondas de reapertura (30 vistas en total). La línea base se midió con los mismos archivos del backend en `HEAD`, intercambiados temporalmente (sin `git stash`). Hubo 3 corridas por versión. Los bytes fueron idénticos en todas y las latencias variaron menos de 3 ms.

Valores por vista:

| | Antes: 1.ª vista | Antes: reapertura | NT5: 1.ª vista | NT5: reapertura |
|---|---|---|---|---|
| PostgreSQL (wire) | 499 B | 499 B | 503 B | 503 B |
| Object Storage | 1 GET, 112.640 B | 1 GET, 112.640 B | 1 GET, 112.640 B | **0** |
| Salida de Render | 113.755 B | 113.755 B | 113.828 B | **1.072 B** |
| Latencia p50 | ≈66 ms | ≈66 ms | ≈66 ms | **≈1,5 ms** |

**Totales de la sesión de 30 vistas:**
- Object Storage: 30 → 10 GET, y 3,38 MB → 1,13 MB (−67 %).
- Salida de Render: 3,41 MB → 1,16 MB (−66 %).
- PostgreSQL: 14.955 → 15.075 B (+0,8 %). Suma el `checksum` y quita columnas que no se usaban; el número de consultas no cambia.

El cliente del benchmark aplica la misma política LRU que el frontend, con los límites leídos de `punchPhotoCache.ts`.

**Límite del caché, 21 fotos reabiertas en el mismo orden:** antes y después dan 63 GET (7,10 MB) a Object Storage. La salida de Render va de 7.166.535 a 7.171.134 B (+0,06 %, por el encabezado `ETag`). Cada foto se desaloja antes de volver a pedirse, así que **no hay ahorro**. El beneficio se limita a una sesión que reabre hasta 20 fotos (y hasta 8 MB).

**La primera vista no cambia:** le suma +73 B por el encabezado `ETag`. El ahorro depende de cuántas veces se reabre una foto en la misma pestaña. No hay datos de producción de esa frecuencia. NT1 no mide este endpoint por foto y no consulté Neon.

## Seguridad y privacidad

- **Permisos en cada vista.** El 304 se decide después de `requireAuth`, del rol y del alcance por empleado.
  - Prueba unitaria: sin acceso, la respuesta es 404 aunque el ETag coincida, y no se consulta Object Storage.
  - Benchmark sobre la base real: un Nivel 3 restringido sin grupos envía el ETag vigente y recibe 10 × 404 con **0 GET** a Object Storage.
- **Sin cachés públicas ni en disco.** La respuesta sigue en `no-store`; el benchmark lo exige en cada 200 y 304. No hay Service Worker, IndexedDB, Cache Storage ni caché HTTP. La copia vive solo en la memoria de la pestaña.
- **Cierre de sesión, cambio de cuenta y revocación.** El caché se vacía con `clearAllAppCaches`. Si se revoca un acceso, la siguiente vista recibe 401/403/404 y descarta la copia.
- **Evidencia intacta.** La foto conserva sus bytes originales; NT5 no recomprime, no genera miniaturas y no cambia la calidad.

## Memoria y recursos del navegador

- El caché ocupa como máximo 8 MB y 20 fotos por pestaña, y se libera al cerrar sesión o la pestaña.
- Cada apertura crea una URL `blob:` y la libera al cerrar el modal y al desmontar la página (ya ocurría antes). La prueba nueva de concurrencia verifica que se libera.
- En el backend, la foto sigue bufferizada (unos 110 KB por request); ver la tabla siguiente.

## Evaluado y NO implementado

| Opción | Motivo |
|---|---|
| `Cache-Control: private, max-age`/`immutable` | El navegador la serviría sin consultar al servidor: no se revalidan permisos ni revocaciones, y otra sesión del mismo perfil del navegador podría verla. Se descarta por seguridad. |
| `private, no-cache` con ETag (caché HTTP del navegador) | Revalida, pero la foto queda **en disco** después de cerrar sesión, lo que es un riesgo de privacidad en equipos compartidos. Se descarta. |
| Service Worker, Cache Storage o IndexedDB | Almacenamiento persistente de fotos privadas. Se descarta. |
| URLs prefirmadas directas a Object Storage | Ahorrarían la salida de Render en la primera vista, pero la URL funciona como credencial hasta que vence: no se puede revocar y puede filtrarse por el historial, los logs o el `Referer`. Además exige CORS en el bucket. Se descarta por seguridad. |
| Caché de fotos en la memoria del backend | Ahorraría GET entre usuarios, pero suma memoria en Render, no se comparte entre instancias y no hay mediciones reales de reuso entre usuarios. No se implementa sin datos. |
| Miniaturas o recompresión | Bajan la calidad de la evidencia y hoy ninguna vista usa miniaturas. Se descarta. |
| Precarga de fotos | Aumenta la transferencia. Se descarta. |
| Streaming de Object Storage al navegador | Bajaría el pico de memoria y el TTFB, pero con unos 110 KB por foto el beneficio es marginal. Se deja como posible mejora. |

Tal como se pidió, NT5 no retoma la frecuencia ni el TTL de Asistencia, la coordinación de pestañas ni el polling del worker.

**Hallazgo lateral (no corregido):** CORS no expone `Content-Disposition`. En producción (otro origen) el título del modal usa «Foto de fichada» en lugar del nombre del archivo. Esto ya pasaba antes de NT5 y queda fuera de su alcance.

## Revisión de Codex (NT5)

Primera revisión R2 de la fase, con 3 hallazgos corregidos:

- **[P1] Aislamiento de sesiones.** Una descarga que empezaba antes del cierre de sesión podía volver a guardar la foto o pisar la de la cuenta nueva.
  - Corrección: generación de sesión, `AbortController` por descarga y descarte de toda respuesta tardía (200 o error) de una generación anterior. El error `PunchPhotoSessionChangedError` no se muestra en Asistencia.
- **[P2] Desalojo durante la revalidación.** Un 304 de una foto desalojada por el LRU mientras esperaba fallaba.
  - Corrección: se usa la copia cuyo ETag se envió. Es de la misma generación y el servidor acaba de autorizarla; se reinserta respetando los límites.
- **[P2] Benchmark.** El cliente guardaba todos los ETags sin límite y sobreestimaba el ahorro con más de 20 fotos.
  - Corrección: el cliente aplica el mismo LRU con los límites del frontend. Se agregó la medición con 21 fotos.

**Pruebas de regresión nuevas:**
- cierre de sesión con una descarga pendiente: se aborta y el 200 tardío se descarta;
- cambio de cuenta durante una descarga: la respuesta vieja no pisa ni borra la foto nueva;
- error tardío de la sesión anterior;
- desalojo antes de recibir un 304.

Las pruebas previas siguen cubriendo los dos límites del caché y la revocación. Las pruebas nuevas fallan si se quita la corrección correspondiente (verificado quitándola por un momento).

### Segunda revisión de Codex (R2): 1 hallazgo, corregido

- **[P2] Los parámetros de conexión podían saltarse el proxy del benchmark.** Por ejemplo, `?host=/tmp` hacía que Prisma se conectara por un socket Unix, sin pasar por el proxy que cuenta los bytes.
- **Corrección.** `benchDatabaseUrl.ts` valida la URL antes de importar Prisma o abrir cualquier conexión:
  - solo `postgresql://`, un host loopback y **exactamente** `nt_bench_photo`;
  - el único parámetro admitido es `schema=public`;
  - la URL de Prisma se reconstruye desde cero hacia el proxy, sin heredar parámetros.
- **Pruebas** (`networkTransferBenchUrl.test.ts`, 23): 19 URLs inválidas, entre ellas socket Unix por `host` o codificado, `hostaddr`, `port`, `service`, `options`, `sslmode`, otra base y un parámetro escondido en el nombre; 3 URLs válidas; y la reconstrucción hacia el proxy.
- **Verificación de punta a punta.** El script aborta con exit 1 ante `?host=/tmp`, ante la base `nt_bench` y ante `sslmode`. No escribe resultados y `nt_bench` queda sin cambios.
- **Resultados.** Los del benchmark se repitieron idénticos: 3 corridas con 10 fotos más la de 21.
- **Resuelto en la validación definitiva.** Los scripts de NT1–NT4 (`benchmark.mts` y las equivalencias) tenían la misma validación laxa. Ahora usan este validador, cada uno con sus bases autorizadas (ver `NETWORK_TRANSFER_VALIDATION.md`).

## Validación

- Typecheck: backend y frontend (`tsc -b`) limpios.
- Backend: 5186 tests pasan, incluidos 7 nuevos de revalidación y permisos y 23 de validación de la conexión del benchmark.
- Frontend: 2103 tests pasan, incluidos 11 de caché, sesiones y revocación y 1 de concurrencia en Asistencia. La prueba de concurrencia falla si se quita el guard.
- Integraciones de CI en un cluster PostgreSQL descartable: 29/29 suites, 596 tests, repetidas después de las correcciones de Codex. El cluster se eliminó.
- Benchmark: 3 corridas por versión con 10 fotos, con el cliente que aplica el LRU, y 1 corrida por versión con 21 fotos.

## Archivos

- **Backend:**
  - `app.ts` (CORS `ETag`)
  - `timeEntries.controller.ts`
  - `timeEntries.service.ts`
  - `timeEntries.repository.ts`
  - `timeEntries.attendancePunchPhoto.test.ts`
  - `scripts/network-transfer/photoBenchmark.mts` y `benchDatabaseUrl.ts` (nuevos)
  - `src/shared/observability/networkTransferBenchUrl.test.ts` (nuevo)
- **Frontend:**
  - `apiClient.ts` (`apiDownloadRevalidated`)
  - `punchPhotoCache.ts` y su test (nuevos)
  - `attendanceApiService.ts`
  - `AttendancePage.tsx` y su test
