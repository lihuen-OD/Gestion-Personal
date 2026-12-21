import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const envBoolean = z.preprocess((value) => {
  if (typeof value !== "string") return value;
  const normalized = value.trim().toLowerCase();
  if (["true", "1", "yes", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "off", ""].includes(normalized)) return false;
  return value;
}, z.boolean());

const envSchema = z.object({
  APP_ENV: z.enum(["local", "staging", "production"]).default("local"),
  NODE_ENV: z.enum(["development", "test", "demo", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(4001),
  API_PREFIX: z.string().default("/api"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DIRECT_URL: z.string().optional(),
  JWT_ACCESS_SECRET: z.string().min(16, "JWT_ACCESS_SECRET must be at least 16 characters"),
  JWT_ACCESS_EXPIRES_IN: z.string().default("15m"),
  JWT_REFRESH_SECRET: z.string().min(16, "JWT_REFRESH_SECRET must be at least 16 characters"),
  JWT_REFRESH_EXPIRES_IN: z.string().default("7d"),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(300),
  // §33 del plan del fichador (capacidad simultánea): ventana común de los
  // cupos por operación y del tope por IP de /api/clock/*. Los valores y su
  // justificación están en modules/clock/clockRateLimits.ts y en
  // docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md §33.
  CLOCK_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(60_000).max(60 * 60_000).default(5 * 60 * 1000),
  // Tope por IP, ANTES de autenticar, compartido por todas las rutas de
  // dispositivo de /api/clock/*. Cuenta sólo solicitudes SIN una credencial ya
  // verificada (ausente, inválida o la primera de un equipo tras un reinicio):
  // el tráfico de equipos verificados lo acotan sus cupos por dispositivo.
  CLOCK_IP_RATE_LIMIT_MAX: z.coerce.number().int().min(50).max(20_000).default(300),
  // Cupos por dispositivo AUTENTICADO y por operación (cada ventana
  // CLOCK_RATE_LIMIT_WINDOW_MS). Separados: las búsquedas nunca gastan el cupo
  // de la jornada, la fichada ni la recuperación de intentos.
  CLOCK_SEARCH_RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(5_000).default(450),
  // Tope por hora de búsquedas por dispositivo: acota la enumeración sostenida.
  CLOCK_SEARCH_HOURLY_RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(50_000).default(1800),
  CLOCK_STATUS_RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(5_000).default(100),
  CLOCK_PUNCH_RATE_LIMIT_MAX: z.coerce.number().int().min(5).max(1_000).default(60),
  CLOCK_ATTEMPT_RATE_LIMIT_MAX: z.coerce.number().int().min(15).max(5_000).default(120),
  // Credenciales de dispositivo rechazadas (401) por IP y por credencial
  // presentada, cada 15 minutos. Por credencial: un equipo mal configurado
  // nunca bloquea a otro que comparte la IP.
  CLOCK_AUTH_FAILURE_RATE_LIMIT_MAX: z.coerce.number().int().min(3).max(1_000).default(10),
  // F7: ventana mínima entre dos fichadas DISTINTAS (otro requestId) del mismo
  // empleado, medida con el reloj del servidor contra su última
  // AttendancePunch, desde cualquier dispositivo o canal. No es la
  // idempotencia (mismo requestId reintentado) ni un rate limit. 0 la
  // desactiva; fuera de 0-300 el backend no arranca.
  CLOCK_PUNCH_COOLDOWN_SECONDS: z.coerce.number().int().min(0).max(300).default(60),
  // F0 del fichador standalone (docs/decisions/FICHADOR_STANDALONE_PWA_PLAN.md
  // §F0 / trust proxy): cantidad EXACTA de proxies propios entre el cliente y
  // Express. Express toma como req.ip la entrada de X-Forwarded-For que está
  // a ese número de saltos (el socket cuenta como el primero). 0 = no confiar
  // en X-Forwarded-For: req.ip es la IP del socket (comportamiento previo a
  // F0; correcto en desarrollo local directo; detrás de un proxy, sería la
  // IP del proxy). Nunca se acepta "true":
  // confiar en toda la cadena deja que un cliente elija su IP. Un valor mayor
  // al real también es falsificable. Medirlo por entorno con
  // CLIENT_IP_DIAGNOSTICS_ENABLED antes de fijarlo.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  // Habilita GET /api/health/client-ip (sólo para medir TRUST_PROXY_HOPS en
  // un entorno). Apagado por defecto; apagarlo de nuevo después de medir.
  CLIENT_IP_DIAGNOSTICS_ENABLED: envBoolean.default(false),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10),
  REFRESH_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  REFRESH_RATE_LIMIT_MAX: z.coerce.number().int().positive().default(30),
  STORAGE_PROVIDER: z.enum(["local", "cloudinary", "google_drive", "neon_object_storage"]).default("local"),
  // Etapa 15D.2 (docs/decisions/STORAGE_UPLOAD_POLICY_15D2.md): opcionales,
  // sin default — sólo afectan qué provider recibe un upload NUEVO por
  // módulo/propósito. Cadena de resolución: la variable específica del
  // propósito -> DEFAULT_STORAGE_PROVIDER -> STORAGE_PROVIDER (arriba). Un
  // .env que sólo define STORAGE_PROVIDER sigue comportándose exactamente
  // igual que antes de esta etapa. La lectura/eliminación de archivos ya
  // existentes nunca usa estas variables — sigue resolviendo por
  // StorageFile.storageProvider persistido (Etapa 15D.1).
  DEFAULT_STORAGE_PROVIDER: z.enum(["local", "cloudinary", "google_drive", "neon_object_storage"]).optional(),
  DOCUMENT_STORAGE_PROVIDER: z.enum(["local", "cloudinary", "google_drive", "neon_object_storage"]).optional(),
  PUNCH_PHOTO_STORAGE_PROVIDER: z.enum(["local", "cloudinary", "google_drive", "neon_object_storage"]).optional(),
  NEON_OBJECT_STORAGE_ENDPOINT: z.string().url().optional(),
  NEON_OBJECT_STORAGE_REGION: z.string().default("us-east-1"),
  NEON_OBJECT_STORAGE_BUCKET: z.string().min(1).optional(),
  NEON_OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
  NEON_OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
  NEON_OBJECT_STORAGE_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  CLOUDINARY_CLOUD_NAME: z.string().optional(),
  CLOUDINARY_API_KEY: z.string().optional(),
  CLOUDINARY_API_SECRET: z.string().optional(),
  CLOUDINARY_FOLDER: z.string().default("gestion-personal"),
  GOOGLE_DRIVE_ENABLED: envBoolean.default(false),
  GOOGLE_DRIVE_ROOT_FOLDER_ID: z.string().optional(),
  GOOGLE_DRIVE_SERVICE_ACCOUNT_EMAIL: z.string().optional(),
  GOOGLE_DRIVE_PRIVATE_KEY: z.string().optional(),
  GOOGLE_DRIVE_PROJECT_ID: z.string().optional(),
  MAX_UPLOAD_SIZE_MB: z.coerce.number().positive().default(10),
  MAX_PUNCH_PHOTO_SIZE_MB: z.coerce.number().positive().default(2),
  CLOCK_ATTEMPT_PROCESSING_TTL_MS: z.coerce.number().int().positive().default(60_000),
  CLOCK_ATTEMPT_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  CLOCK_ATTEMPT_MAINTENANCE_INTERVAL_MS: z.coerce.number().int().positive().default(60_000),
  // Compuerta única para los trabajos automáticos iniciados con el proceso
  // HTTP. Por compatibilidad queda activa salvo opt-out explícito. Las copias
  // de QA que no deben mutar datos la fijan en false en su env no versionado.
  AUTOMATIC_JOBS_ENABLED: envBoolean.default(true),
  // PERF-5D (docs/decisions/F12_PERF_5.md): worker del post-proceso durable de
  // fichadas (alertas, notificaciones, adopción de turno, Motor B). Sin valor
  // sigue a AUTOMATIC_JOBS_ENABLED; explícito permite correrlo en un backend
  // de QA sin el resto de los schedulers.
  CLOCK_POSTPROCESS_WORKER_ENABLED: envBoolean.optional(),
  CLOCK_POSTPROCESS_INTERVAL_MS: z.coerce.number().int().positive().default(5_000),
  ATTENDANCE_INACTIVITY_CHECK_HOUR: z.coerce.number().int().min(0).max(23).default(1),
  ATTENDANCE_INACTIVITY_CHECK_MINUTE: z.coerce.number().int().min(0).max(59).default(0),
  // Etapa 15M.19A (docs/decisions/DURABLE_ATTENDANCE_INACTIVITY_SCHEDULER_15M19A.md):
  // tope de fechas operativas que el catch-up procesa en un mismo tick del
  // scheduler de 60s. 14 (dos semanas) cubre cualquier fin de semana/feriado
  // largo real en una sola pasada; una caída más extensa simplemente sigue
  // drenándose en los ticks siguientes (cada 60s), sin bloquear el event
  // loop con una corrida sin límite.
  ATTENDANCE_INACTIVITY_MAX_CATCHUP_DATES: z.coerce.number().int().positive().default(14),
  // Etapa 15M.19A: sólo aplica la PRIMERA vez que corre (todavía no existe
  // fila en JobCheckpoint). Sin configurar, el bootstrap inicializa el
  // checkpoint en "ayer" y no reprocesa historia (ver docs/decisions/
  // DURABLE_ATTENDANCE_INACTIVITY_SCHEDULER_15M19A.md §Bootstrap). Formato
  // "YYYY-MM-DD" — nunca hardcodear una fecha en el código.
  ATTENDANCE_INACTIVITY_BOOTSTRAP_DATE: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "ATTENDANCE_INACTIVITY_BOOTSTRAP_DATE must be YYYY-MM-DD").optional(),
  // Etapa 15M.19F (docs/decisions/MISSING_ENTRY_CROSS_MIDNIGHT_RECONCILIATION_15M19F.md):
  // mismo criterio y mismo default que ATTENDANCE_INACTIVITY_MAX_CATCHUP_DATES
  // (ver arriba), aplicado al catch-up de falta de ingreso — checkpoint
  // propio ("missing-entry-catchup"), independiente del de inactividad
  // diaria.
  MISSING_ENTRY_MAX_CATCHUP_DATES: z.coerce.number().int().positive().default(14),
  // Etapa 14B.2 — logging seguro de performance (ver docs/decisions/PERFORMANCE_LOGGING_14B2.md).
  // PERFORMANCE_LOGGING_ENABLED sin valor explícito: activo fuera de production,
  // apagado por defecto en production (opt-in explícito requerido ahí).
  PERFORMANCE_LOGGING_ENABLED: envBoolean.optional(),
  PERFORMANCE_LOGGING_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(1),
  PERFORMANCE_SLOW_REQUEST_MS: z.coerce.number().int().positive().default(1000),
  PERFORMANCE_VERY_SLOW_REQUEST_MS: z.coerce.number().int().positive().default(3000),
  PERFORMANCE_LOG_INCLUDE_QUERY_METRICS: envBoolean.default(true),
  // NT1 (docs/performance/NETWORK_TRANSFER_NT1.md): volumen traído de la base
  // por endpoint/worker/proceso automático. Apagado por defecto en todo
  // ambiente; sólo agrega en memoria y loguea (nunca persiste en la base).
  NETWORK_TRANSFER_METRICS_ENABLED: envBoolean.default(false),
  // Probabilidad de medir el tamaño de cada consulta (> 0: el estimador pondera por 1/p).
  NETWORK_TRANSFER_METRICS_SAMPLE_RATE: z.coerce.number().gt(0).max(1).default(0.2),
  // 0 = sin log periódico (la prueba reproducible lee el snapshot directo).
  NETWORK_TRANSFER_METRICS_REPORT_INTERVAL_MS: z.coerce.number().int().min(0).default(15 * 60 * 1000),
});

const envSchemaWithRefinements = envSchema.refine(
  (data) => data.PERFORMANCE_VERY_SLOW_REQUEST_MS >= data.PERFORMANCE_SLOW_REQUEST_MS,
  {
    message: "PERFORMANCE_VERY_SLOW_REQUEST_MS must be >= PERFORMANCE_SLOW_REQUEST_MS",
    path: ["PERFORMANCE_VERY_SLOW_REQUEST_MS"],
  },
);

const parsed = envSchemaWithRefinements.safeParse(process.env);

if (!parsed.success) {
  console.error("Invalid backend environment configuration");
  console.error(parsed.error.flatten().fieldErrors);
  throw new Error("Invalid backend environment configuration");
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === "production";

/**
 * Etapa 14B.2 — helpers leídos en cada llamada (no cacheados en una const de
 * módulo) a propósito, para que los tests puedan mutar `env.*` en caliente.
 */
export function isPerformanceLoggingEnabled(): boolean {
  return env.PERFORMANCE_LOGGING_ENABLED ?? env.NODE_ENV !== "production";
}

export function shouldRecordQueryMetrics(): boolean {
  return isPerformanceLoggingEnabled() && env.PERFORMANCE_LOG_INCLUDE_QUERY_METRICS;
}
