// Franco de un día en la grilla horaria (docs/decisions/EMPLOYEE_DAY_OFF.md
// §19). Un franco nuevo se define como Descanso de la rotación; ya no se
// asignan ni gestionan francos desde Carga de horas.
// - ROTATION: descanso de la rotación. Lo trabajado computa normalmente.
// - MANUAL: franco histórico cargado desde Carga de horas; conserva su
//   contabilidad (las horas del fichador no computan salvo reconocimiento).
// Respuestas previas a esta versión no traen `source`: se tratan como MANUAL.
export type DayOffSource = "MANUAL" | "ROTATION";

// Actividad registrada por el fichador en las jornadas de esa fecha operativa
// (evidencia, sólo francos MANUAL). Lo que computa lo dice la contabilidad del backend.
export type DayOffActivity = {
  source?: DayOffSource;
  notes: string | null;
  activityShifts: number;
  activityMinutes: number;
};

export type TimeGridDayOff = DayOffActivity & { status: "ACTIVO" };
