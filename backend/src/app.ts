import cors from "cors";
import express from "express";
import rateLimit from "express-rate-limit";
import helmet from "helmet";
import { parseCorsOrigins } from "./config/corsOrigins";
import { env } from "./config/env";
import { requestBodyLimits } from "./shared/http/bodyLimits";
import { trustProxySetting } from "./shared/http/clientIp";
import { requestLogger } from "./middlewares/requestLogger";
import { networkTransferScope } from "./middlewares/networkTransferScope";
import { isExemptFromGlobalRateLimit } from "./modules/clock/clockRateLimits";
import { apiRouter } from "./routes";
import { errorHandler } from "./shared/errors/errorHandler";
import { notFoundHandler } from "./shared/errors/notFoundHandler";

export function createApp() {
  const app = express();

  app.disable("x-powered-by");
  // Antes que cualquier middleware que lea req.ip (rate limiting, auditoría,
  // AttendancePunch.ipAddress). Ver shared/http/clientIp.ts y
  // TRUST_PROXY_HOPS en config/env.ts.
  app.set("trust proxy", trustProxySetting(env.TRUST_PROXY_HOPS));
  if (env.NODE_ENV === "production" && env.TRUST_PROXY_HOPS === 0) {
    console.warn(
      "[trustProxy] TRUST_PROXY_HOPS=0 en production: req.ip es la IP del proxy, asi que el rate limiting y la IP auditada agrupan a todos los clientes. Medir y configurar TRUST_PROXY_HOPS.",
    );
  }
  app.use(helmet());
  app.use(
    cors({
      origin: parseCorsOrigins(env.CORS_ORIGIN),
      credentials: true,
      // NT5: el frontend (otro origen) lee el ETag de la foto de una fichada
      // para revalidar su copia en memoria (If-None-Match).
      exposedHeaders: ["ETag"],
    }),
  );
  app.use(
    rateLimit({
      windowMs: env.RATE_LIMIT_WINDOW_MS,
      limit: env.RATE_LIMIT_MAX,
      standardHeaders: true,
      legacyHeaders: false,
      // §33 del fichador: sus rutas operativas EXACTAS no cuentan acá; cada una
      // tiene tope por IP, cupo de credenciales rechazadas, autenticación y
      // cupo por dispositivo propios (modules/clock/clockRateLimits.ts). Así
      // una oficina con varios kioscos y usuarios admin detrás de la misma IP
      // no comparte este cupo. Toda otra ruta sigue contando.
      skip: (req) => isExemptFromGlobalRateLimit(req, env.API_PREFIX),
    }),
  );
  // F11: guarda de Content-Length + parser JSON de 1 MiB. Las dos rutas de
  // body grande lo parsean ellas mismas después de sus guardas
  // (shared/http/bodyLimits.ts).
  app.use(...requestBodyLimits(env.API_PREFIX));
  app.use(requestLogger);
  app.use(networkTransferScope);
  app.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(env.API_PREFIX, apiRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
