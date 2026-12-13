import { describe, expect, it } from "vitest";
import {
  CronError,
  inDailyWindow,
  nextCronTime,
  nextCronTimeInWindow,
  nextEveryTime,
  nextEveryTimeInWindow,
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

describe("daily window", () => {
  const day = { startMinute: 6 * 60, endMinute: 23 * 60 };
  const night = { startMinute: 23 * 60, endMinute: 6 * 60 };

  it("includes both ends and crosses midnight", () => {
    expect(inDailyWindow(6 * 60, day)).toBe(true);
    expect(inDailyWindow(23 * 60, day)).toBe(true);
    expect(inDailyWindow(23 * 60 + 1, day)).toBe(false);
    expect(inDailyWindow(23 * 60, night)).toBe(true);
    expect(inDailyWindow(2 * 60, night)).toBe(true);
    expect(inDailyWindow(6 * 60, night)).toBe(true);
    expect(inDailyWindow(12 * 60, night)).toBe(false);
  });

  it("starts an interval job at the window opening and pauses overnight", () => {
    const next = nextEveryTimeInWindow(
      30 * 60_000,
      new Date("2026-01-01T05:30:00Z").getTime(),
      new Date("2026-01-01T05:30:00Z").getTime(),
      "UTC",
      day,
    );
    expect(iso(new Date(next))).toBe("2026-01-01T06:00:00.000Z");

    const last = nextEveryTimeInWindow(
      30 * 60_000,
      new Date("2026-01-01T22:30:00Z").getTime(),
      new Date("2026-01-01T22:30:00Z").getTime(),
      "UTC",
      day,
    );
    expect(iso(new Date(last))).toBe("2026-01-01T23:00:00.000Z");

    const overnight = nextEveryTimeInWindow(
      30 * 60_000,
      new Date("2026-01-01T23:00:00Z").getTime(),
      new Date("2026-01-01T23:00:00Z").getTime(),
      "UTC",
      day,
    );
    expect(iso(new Date(overnight))).toBe("2026-01-02T06:00:00.000Z");
  });

  it("restarts a cross-midnight interval at the opening", () => {
    const evening = nextEveryTimeInWindow(
      30 * 60_000,
      new Date("2026-01-01T22:00:00Z").getTime(),
      new Date("2026-01-01T22:00:00Z").getTime(),
      "UTC",
      night,
    );
    expect(iso(new Date(evening))).toBe("2026-01-01T23:00:00.000Z");

    const after = nextEveryTimeInWindow(
      30 * 60_000,
      new Date("2026-01-01T06:30:00Z").getTime(),
      new Date("2026-01-01T06:30:00Z").getTime(),
      "UTC",
      night,
    );
    expect(iso(new Date(after))).toBe("2026-01-01T23:00:00.000Z");
  });

  it("keeps only cron matches inside the window", () => {
    const inside = nextCronTimeInWindow(
      "*/30 * * * *",
      new Date("2026-01-01T22:50:00Z"),
      "UTC",
      day,
    );
    expect(iso(inside)).toBe("2026-01-01T23:00:00.000Z");

    const nextDay = nextCronTimeInWindow(
      "*/30 * * * *",
      new Date("2026-01-01T23:00:00Z"),
      "UTC",
      day,
    );
    expect(iso(nextDay)).toBe("2026-01-02T06:00:00.000Z");

    const evening = nextCronTimeInWindow(
      "0 5,18 * * *",
      new Date("2026-01-01T04:00:00Z"),
      "UTC",
      day,
    );
    expect(iso(evening)).toBe("2026-01-01T18:00:00.000Z");
  });

  it("returns null when the window can never contain a cron match", () => {
    const never = nextCronTimeInWindow(
      "0 5 * * *",
      new Date("2026-01-01T00:00:00Z"),
      "UTC",
      day,
    );
    expect(never).toBeNull();
  });

  it("reads the window in the job's IANA zone", () => {
    // 21:50Z is 05:50 the next day in Asia/Shanghai; the window opens at 06:00 local.
    const next = nextCronTimeInWindow(
      "*/30 * * * *",
      new Date("2026-01-01T21:50:00Z"),
      "Asia/Shanghai",
      day,
    );
    expect(iso(next)).toBe("2026-01-01T22:00:00.000Z");
  });
});