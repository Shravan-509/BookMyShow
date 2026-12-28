import { describe, expect, test } from "vitest";
import {
  formatSeatLockRemaining,
  getSeatLockRemainingMs,
  haveSameSeatLabels,
} from "./seatLock";

describe("seat lock helpers", () => {
  test("compares exact seat sets without changing their string representation", () => {
    expect(haveSameSeatLabels(["A2", "A1"], ["A1", "A2"])).toBe(true);
    expect(haveSameSeatLabels(["A1"], ["A1", "A2"])).toBe(false);
  });

  test("derives remaining time from absolute expiry and clamps at zero", () => {
    const now = new Date("2026-09-18T10:00:00.000Z").getTime();
    expect(getSeatLockRemainingMs("2026-09-18T10:02:05.000Z", now)).toBe(125_000);
    expect(getSeatLockRemainingMs("2026-09-18T09:59:00.000Z", now)).toBe(0);
    expect(getSeatLockRemainingMs("invalid", now)).toBe(0);
    expect(formatSeatLockRemaining(125_000)).toBe("02:05");
    expect(formatSeatLockRemaining(-1)).toBe("00:00");
  });
});
