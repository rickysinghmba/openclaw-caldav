/** Time zone helpers built on Intl, so no time zone database ships with the plugin. */

export type WallTime = { year: number; month: number; day: number; hour: number; minute: number; second: number };

export function isValidTimeZone(zone: string | undefined | null): zone is string {
  if (!zone || typeof zone !== "string") {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function hostTimeZone(): string {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return isValidTimeZone(zone) ? zone : "UTC";
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterFor(zone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, formatter);
  }
  return formatter;
}

/** The wall-clock time an instant has in a zone. */
export function wallTimeInZone(instant: Date, zone: string): WallTime {
  const parts: Record<string, number> = {};
  for (const part of formatterFor(zone).formatToParts(instant)) {
    if (part.type !== "literal") {
      parts[part.type] = Number(part.value);
    }
  }
  return {
    year: parts.year ?? 0,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  };
}

function asUtcMillis(wall: WallTime): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

/** Minutes the zone is ahead of UTC at an instant. */
export function zoneOffsetMinutes(instant: Date, zone: string): number {
  return Math.round((asUtcMillis(wallTimeInZone(instant, zone)) - Math.floor(instant.getTime() / 1000) * 1000) / 60_000);
}

/**
 * The instant at which a zone's clocks show the given wall time. A time skipped by a
 * clock change resolves to the instant just after the change; a repeated time
 * resolves to the first of the two.
 */
export function wallTimeToInstant(wall: WallTime, zone: string): Date {
  const naive = asUtcMillis(wall);
  const first = naive - zoneOffsetMinutes(new Date(naive), zone) * 60_000;
  const second = naive - zoneOffsetMinutes(new Date(first), zone) * 60_000;
  const candidates = first === second ? [first] : [Math.min(first, second), Math.max(first, second)];
  for (const candidate of candidates) {
    if (asUtcMillis(wallTimeInZone(new Date(candidate), zone)) === naive) {
      return new Date(candidate);
    }
  }
  return new Date(Math.max(first, second));
}

function pad(value: number, width = 2): string {
  return String(Math.trunc(Math.abs(value))).padStart(width, "0");
}

/** ISO 8601 with the zone's offset, e.g. 2026-12-03T15:00:00+05:30. */
export function formatInZone(instant: Date, zone: string): string {
  const wall = wallTimeInZone(instant, zone);
  const offset = zoneOffsetMinutes(instant, zone);
  const sign = offset < 0 ? "-" : "+";
  return (
    `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

export function formatDate(year: number, month: number, day: number): string {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function validDate(year: number, month: number, day: number): boolean {
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export type ParsedWhen =
  | { kind: "date"; year: number; month: number; day: number }
  | { kind: "instant"; instant: Date };

/**
 * Reads a date ("2026-12-03") or a date and time ("2026-12-03T15:00", with an optional
 * "Z" or "+05:30"). A time without an offset is taken in `zone`.
 */
export function parseWhen(input: string, zone: string): ParsedWhen | undefined {
  const text = String(input ?? "").trim();
  const dateOnly = DATE_ONLY.exec(text);
  if (dateOnly) {
    const [year, month, day] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])];
    return validDate(year, month, day) ? { kind: "date", year, month, day } : undefined;
  }
  const match = DATE_TIME.exec(text);
  if (!match) {
    return undefined;
  }
  const wall: WallTime = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0),
  };
  if (!validDate(wall.year, wall.month, wall.day) || wall.hour > 23 || wall.minute > 59 || wall.second > 59) {
    return undefined;
  }
  const offset = match[7];
  if (!offset) {
    return { kind: "instant", instant: wallTimeToInstant(wall, zone) };
  }
  if (offset.toUpperCase() === "Z") {
    return { kind: "instant", instant: new Date(asUtcMillis(wall)) };
  }
  const sign = offset.startsWith("-") ? -1 : 1;
  const digits = offset.slice(1).replace(":", "");
  const minutes = Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4));
  if (minutes > 14 * 60) {
    return undefined;
  }
  return { kind: "instant", instant: new Date(asUtcMillis(wall) - sign * minutes * 60_000) };
}

/** The first instant of a calendar date in a zone. */
export function startOfDate(year: number, month: number, day: number, zone: string): Date {
  return wallTimeToInstant({ year, month, day, hour: 0, minute: 0, second: 0 }, zone);
}

export function addDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}
