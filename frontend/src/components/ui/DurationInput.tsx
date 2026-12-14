import { useId, useState, type ReactNode } from "react";
import { normalizeDurationInput, parseDurationInput, type DurationLimits } from "../../utils/duration";
import { describedBy, FieldMessages } from "./FieldMessages";

// Campo único para escribir una duración (docs/decisions/MANUAL_BREAKDOWN_PRECEDENCE.md
// §Duraciones). Controlado por TEXTO: el formulario guarda lo escrito y obtiene
// los minutos con `parseDurationInput`/`durationInputMinutes` (utils/duration.ts),
// así vacío y 00:00 nunca se confunden y no hay sincronizaciones minuto↔texto.
//
// Teclado móvil (iPadOS/iOS/Android): `inputMode="text"` deja el «:» a un toque
// (capa «123» de iOS, «?123» de Gboard); como alternativa sin símbolos se
// aceptan «8h30» y «8 30». No se usa `inputMode="numeric"`/`decimal`: el
// primero no tiene «:» y el segundo sólo ofrece el separador decimal, que es
// justamente lo que se rechaza. Al salir del campo un valor válido se
// normaliza a HH:MM ("8" -> "08:00").

export const DURATION_INPUT_HINT = "Horas y minutos, por ejemplo 08:30. También podés escribir 8h30 u 8 30.";

export type DurationInputProps = DurationLimits & {
  label: ReactNode;
  value: string;
  onChange: (text: string) => void;
  /** Error externo (reglas de negocio); el de formato lo resuelve el campo. */
  error?: string;
  /** Ayuda bajo el campo; `null` la omite (p. ej. en una tabla con una ayuda común). */
  hint?: string | null;
  /** Etiqueta sólo para lectores de pantalla (celdas de una tabla con encabezados visibles). */
  hideLabel?: boolean;
  required?: boolean;
  disabled?: boolean;
  placeholder?: string;
  autoFocus?: boolean;
  className?: string;
  name?: string;
  /** Mostrar el error de formato mientras se escribe (por defecto, al salir del campo). */
  validateWhileTyping?: boolean;
};

export function DurationInput({
  label,
  value,
  onChange,
  error,
  hint = DURATION_INPUT_HINT,
  required,
  disabled,
  placeholder = "HH:MM",
  autoFocus,
  className,
  name,
  validateWhileTyping,
  hideLabel,
  minMinutes,
  maxMinutes,
}: DurationInputProps) {
  const id = useId();
  const [touched, setTouched] = useState(false);
  const limits = { minMinutes, maxMinutes };
  const parsed = parseDurationInput(value, limits);
  const formatError = parsed.kind === "invalid" && (touched || validateWhileTyping) ? parsed.message : undefined;
  const requiredError = required && touched && parsed.kind === "empty" ? "Completá la duración." : undefined;
  const shownError = formatError ?? requiredError ?? error;

  return <div className={["field-stack duration-field", className].filter(Boolean).join(" ")}>
    <label>
      {hideLabel ? <span className="sr-only">{label}</span> : <>{label}{required ? " *" : ""}</>}
      <input
      name={name}
      type="text"
      inputMode="text"
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      enterKeyHint="done"
      maxLength={8}
      placeholder={placeholder}
      value={value}
      disabled={disabled}
      required={required}
      autoFocus={autoFocus}
      aria-invalid={shownError ? true : undefined}
      aria-describedby={describedBy(id, { hint: hint ?? undefined, error: shownError })}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => {
        setTouched(true);
        const normalized = normalizeDurationInput(value, limits);
        if (normalized !== value) onChange(normalized);
      }}
      />
    </label>
    <FieldMessages id={id} hint={hint ?? undefined} error={shownError} />
  </div>;
}
