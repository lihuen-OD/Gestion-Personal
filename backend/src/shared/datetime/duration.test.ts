import { describe, expect, it } from "vitest";
import { formatMinutes } from "./duration";

describe("formatMinutes", () => {
  it.each([
    [0, "0 min"], [10, "10 min"], [50, "50 min"], [59, "59 min"], [60, "1 h"],
    [61, "1 h 1 min"], [75, "1 h 15 min"], [120, "2 h"], [135, "2 h 15 min"], [180, "3 h"],
  ])("%i min → %s", (minutes, expected) => expect(formatMinutes(minutes)).toBe(expected));
});
