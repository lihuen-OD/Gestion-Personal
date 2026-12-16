import { z } from "zod";
import { isSupportedPeriod } from "../datetime/argentinaTime";

// Período "YYYY-MM" con mes 01–12 y año dentro del rango representable
// (argentinaTime.isSupportedPeriod). Fuera de rango → 400 de validación.
export const supportedPeriodSchema = z.string().refine(isSupportedPeriod, "Usá un período válido con formato AAAA-MM");
