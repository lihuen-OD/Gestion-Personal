import type { Request, RequestHandler } from "express";
import { performance } from "node:perf_hooks";
import { enterRequestTransferScope, isNetworkTransferMetricsEnabled } from "../shared/observability/networkTransferMetrics";

/**
 * NT1: alcance de medición del request. La etiqueta sale SÓLO de patrones
 * registrados (montaje de routers + `req.route.path`), nunca de la URL
 * recibida: ningún segmento que escriba el usuario llega a las métricas ni a
 * los logs. Sin ruta coincidente (404, o respuesta de un middleware previo
 * como autenticación o rate limit) la etiqueta es fija.
 */
export const UNMATCHED_ROUTE = "(unmatched)";

type RouterLayer = {
  regexp: RegExp;
  keys: Array<{ name: string | number }>;
  handle: { stack?: RouterLayer[] };
};

const PARAM_SOURCE = "(?:\\/([^/]+?))";
const MOUNT_SUFFIX = "\\/?(?=\\/|$)";
const SAFE_PATTERN = /^[A-Za-z0-9_\-./:]*$/;
const registeredMounts = new WeakMap<RouterLayer, string | null>();

/**
 * Patrón REGISTRADO de un montaje, reconstruido desde la RegExp que Express 4
 * generó al registrarlo (no guarda el texto original), nunca desde la URL
 * recibida. Cualquier forma no reconocida devuelve `null` (etiqueta fija).
 */
export function registeredMountPattern(layer: RouterLayer): string | null {
  if (registeredMounts.has(layer)) return registeredMounts.get(layer)!;
  let pattern: string | null = null;
  if ((layer.regexp as RegExp & { fast_slash?: boolean }).fast_slash) {
    pattern = "";
  } else {
    const source = layer.regexp.source;
    if (source.startsWith("^") && source.endsWith(MOUNT_SUFFIX)) {
      const parts = source.slice(1, -MOUNT_SUFFIX.length).split(PARAM_SOURCE);
      if (parts.length - 1 === layer.keys.length) {
        const rebuilt = parts.map((part, index) => part.replace(/\\\//g, "/") + (index < layer.keys.length ? `/:${layer.keys[index]!.name}` : "")).join("");
        if (SAFE_PATTERN.test(rebuilt)) pattern = rebuilt;
      }
    }
  }
  registeredMounts.set(layer, pattern);
  return pattern;
}

/**
 * Patrón de montaje para un `req.baseUrl` concreto. La URL recibida sólo se
 * usa para decidir QUÉ montaje coincide y cuánto consume; la etiqueta se arma
 * exclusivamente con los patrones registrados. `null` si no puede determinarse.
 */
export function mountPattern(stack: RouterLayer[] | undefined, rest: string): string | null {
  if (!rest) return "";
  for (const layer of stack ?? []) {
    if (!layer.handle?.stack) continue;
    const match = layer.regexp.exec(rest);
    if (!match || match.index !== 0) continue;
    const pattern = registeredMountPattern(layer);
    if (pattern === null) return null;
    const consumedLength = match[0].endsWith("/") ? match[0].length - 1 : match[0].length;
    const inner = mountPattern(layer.handle.stack, rest.slice(consumedLength));
    if (inner !== null) return pattern + inner;
  }
  return null;
}

type MatchedRoute = { baseUrl: string; path: unknown };

export function transferScopeLabel(method: string, matched: MatchedRoute | undefined, stack: RouterLayer[] | undefined) {
  if (!matched || typeof matched.path !== "string" || !SAFE_PATTERN.test(matched.path)) return `http ${method} ${UNMATCHED_ROUTE}`;
  const base = mountPattern(stack, matched.baseUrl);
  if (base === null) return `http ${method} ${UNMATCHED_ROUTE}`;
  return `http ${method} ${base}${matched.path === "/" && base ? "" : matched.path}`;
}

/**
 * Express 4 asigna `req.route` justo antes de ejecutar la ruta, con
 * `req.baseUrl` todavía en el router que la contiene; al propagar un error
 * los routers restauran `baseUrl`, así que se captura en ese instante.
 */
function captureMatchedRoute(req: Request): () => MatchedRoute | undefined {
  let route: unknown = (req as { route?: unknown }).route;
  let matched: MatchedRoute | undefined;
  Object.defineProperty(req, "route", {
    configurable: true,
    enumerable: true,
    get: () => route,
    set: (value: { path?: unknown } | undefined) => {
      route = value;
      if (value) matched = { baseUrl: req.baseUrl ?? "", path: value.path };
    },
  });
  return () => matched;
}

export const networkTransferScope: RequestHandler = (req, res, next) => {
  if (!isNetworkTransferMetricsEnabled()) return next();
  const startedAt = performance.now();
  const matched = captureMatchedRoute(req);
  const { finish } = enterRequestTransferScope(() => next());
  // `finish` (respuesta completa) o `close` (cliente cortó antes): lo que
  // ocurra primero; enterRequestTransferScope ignora la segunda llamada y lo
  // que termine después de un corte se registra igual con esta etiqueta.
  const done = () => {
    const stack = (req.app as unknown as { _router?: { stack?: RouterLayer[] } })._router?.stack;
    finish(transferScopeLabel(req.method, matched(), stack), performance.now() - startedAt);
  };
  res.once("finish", done);
  res.once("close", done);
};
