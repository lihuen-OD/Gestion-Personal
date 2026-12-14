BEGIN;

-- NULL mantiene la longitud histórica de la versión, sin reescribir su grilla.
ALTER TABLE "ShiftRotationVersion"
  ADD COLUMN "crewCycleWeeks" JSONB,
  ADD CONSTRAINT "ShiftRotationVersion_crew_cycle_weeks_check" CHECK (
    "crewCycleWeeks" IS NULL OR (
      jsonb_typeof("crewCycleWeeks") = 'object'
      AND NOT jsonb_path_exists(
        "crewCycleWeeks",
        '$.* ? (@.type() != "number" || @ < 1 || @ > 12 || @ != @.floor())'
      )
    )
  );

COMMIT;
