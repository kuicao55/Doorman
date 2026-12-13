import { describe, expect, it } from "vitest";
import {
  CronError,
  nextCronTime,
  nextEveryTime,
  parseCron,
  validateCron,
} from "../server/cron";

const iso = (value: Date | null) => (value ? value.toISOString() : null);

describe("parseCron", () => {
  it("accepts the supported subset", () => {
    for (const expression of [
      "* * * * *",
      "*/30 8-21 * * *",
      "0-30/10 1,2,3 1-7 1,6 0-6",
      "5 0 * * 0",
      "0 9 13 * 5",
    ]) {
      expect(() => parseCron(expression)).not.toThrow();
    }
  });

  it("rejects what Paseo rejects", () => {
    const invalid = [
      "5/10 * * * *",
      "0 0 1 1 * 2026",
      "0 0 * * mon",
      "0 0 * jan *",
      "0 0 L * *",
      "0 0 * * 5#2",
      "0 0 * * 7",
      "0 0 0 * *",
      "60 * * * *",
      "0 24 * * *",
      "0 0 32 * *",
      "0 0 * 13 *",
      "0 0 9-5 * *",
    ];
    for (const expression of invalid) {
      expect(() => parseCron(expression), expression).toThrow(CronError);
      expect(validateCron(expression), expression).not.toBeNull();
    }
  });

  it("flags a restricted day field", () => {
    const cron = parseCron("0 9 13 * *");
    expect(cron.domIsRestricted).toBe(true);
    expect(cron.dowIsRestricted).toBe(false);
  });
});

describe("nextCronTime", () => {
  it("returns the next minute", () => {
    const next = nextCronTime("* * * * *", new Date("2026-01-01T00:00:30Z"), "UTC");
    expect(iso(next)).toBe("2026-01-01T00:01:00.000Z");
  });

  it("handles a window and a minute step", () => {
    const next = nextCronTime("*/30 8-21 * * *", new Date("2026-01-01T21:45:00Z"), "UTC");
    expect(iso(next)).toBe("2026-01-02T08:00:00.000Z");
    const sameHour = nextCronTime("*/30 8-21 * * *", new Date("2026-01-01T08:05:00Z"), "UTC");
    expect(iso(sameHour)).toBe("2026-01-01T08:30:00.000Z");
  });

  it("crosses a month", () => {
    const next = nextCronTime("0 0 1 * *", new Date("2026-01-31T12:00:00Z"), "UTC");
    expect(iso(next)).toBe("2026-02-01T00:00:00.000Z");
  });

  it("ORs day-of-month with day-of-week when both are restricted", () => {
    // 2026-02-01 is a Sunday. The 13th is a Friday in February 2026, so the earlier
    // restricted day wins: Friday the 6th.
    const next = nextCronTime("0 9 13 * 5", new Date("2026-02-01T00:00:00Z"), "UTC");
    expect(iso(next)).toBe("2026-02-06T09:00:00.000Z");
  });

  it("ANDs when only one day field is restricted", () => {
    const next = nextCronTime("0 9 13 * *", new Date("2026-02-06T00:00:00Z"), "UTC");
    expect(iso(next)).toBe("2026-02-13T09:00:00.000Z");
  });

  it("skips the missing hour at the spring DST switch", () => {
    // America/New_York jumps from 02:00 to 03:00 on 2026-03-08. 02:30 never happens;
    // the next one is the following day, 02:30 EDT.
    const next = nextCronTime("30 2 * * *", new Date("2026-03-07T08:00:00Z"), "America/New_York");
    expect(iso(next)).toBe("2026-03-09T06:30:00.000Z");
  });

  it("finds both repeated hours at the fall DST switch", () => {
    // 01:30 happens twice on 2026-11-01 in America/New_York.
    const first = nextCronTime("30 1 * * *", new Date("2026-11-01T05:00:00Z"), "America/New_York");
    expect(iso(first)).toBe("2026-11-01T05:30:00.000Z");
    const second = nextCronTime("30 1 * * *", new Date("2026-11-01T05:45:00Z"), "America/New_York");
    expect(iso(second)).toBe("2026-11-01T06:30:00.000Z");
  });

  it("reads the expression in an IANA zone", () => {
    // 09:00 in Asia/Shanghai is 01:00 UTC.
    const next = nextCronTime("0 9 * * *", new Date("2026-01-01T00:00:00Z"), "Asia/Shanghai");
    expect(iso(next)).toBe("2026-01-01T01:00:00.000Z");
  });

  it("returns null for an unknown zone", () => {
    expect(() => nextCronTime("0 9 * * *", new Date(), "Mars/Olympus")).toThrow(CronError);
  });
});

describe("nextEveryTime", () => {
  it("keeps the interval aligned", () => {
    expect(nextEveryTime(60_000, 1_000, 1_000)).toBe(61_000);
  });

  it("rolls forward past missed intervals", () => {
    expect(nextEveryTime(60_000, 1_000, 250_500)).toBe(301_000);
  });
});