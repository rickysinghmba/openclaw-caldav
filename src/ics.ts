import { randomUUID } from "node:crypto";
import ICAL from "ical.js";
import { addDays, formatDate, formatInZone, isValidTimeZone, wallTimeToInstant, type WallTime } from "./time.js";
import { CaldavError } from "./settings.js";

/** Longest text handed to the agent from one field of someone else's event. */
const MAX_TITLE = 300;
const MAX_LOCATION = 300;
const MAX_DESCRIPTION = 1_000;
/** Upper bound on recurrence steps for one event, so a broken rule cannot spin forever. */
const MAX_RECURRENCE_STEPS = 20_000;
/** How many recurrence steps run before control goes back to the event loop. */
const YIELD_EVERY_STEPS = 1_000;
/** Most events read from one calendar object. Real objects hold one event and its exceptions. */
const MAX_EVENTS_PER_OBJECT = 2_000;

/**
 * Work allowance shared by everything one request reads: every calendar, every event.
 * Calendar data comes from a server and from people who send invitations, so the total
 * work it can cause is capped, by step count and by time.
 */
export type WorkBudget = {
  stepsLeft: number;
  deadline: number;
  /** The allowance ran out; nothing further is processed. */
  exhausted: boolean;
  /** Something was skipped or cut short, so the result may be missing events. */
  cutShort: boolean;
  sinceYield: number;
};

export function createWorkBudget(maxSteps = 200_000, maxMillis = 4_000, now: number = Date.now()): WorkBudget {
  return { stepsLeft: maxSteps, deadline: now + maxMillis, exhausted: false, cutShort: false, sinceYield: 0 };
}

/** Spends one step. Returns false once the allowance is used up. Yields to the event loop regularly. */
async function spend(budget: WorkBudget): Promise<boolean> {
  if (budget.exhausted) {
    return false;
  }
  budget.stepsLeft -= 1;
  budget.sinceYield += 1;
  if (budget.sinceYield >= YIELD_EVERY_STEPS) {
    budget.sinceYield = 0;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (Date.now() > budget.deadline) {
      budget.exhausted = true;
      budget.cutShort = true;
      return false;
    }
  }
  if (budget.stepsLeft <= 0) {
    budget.exhausted = true;
    budget.cutShort = true;
    return false;
  }
  return true;
}

export type CalendarEvent = {
  uid: string;
  title: string;
  /** ISO 8601 with offset for timed events; YYYY-MM-DD for all-day events. */
  start: string;
  /** When a timed event ends. For an all-day event, its last day (inclusive). */
  end: string;
  allDay: boolean;
  recurring: boolean;
  location?: string;
  description?: string;
  status?: string;
  /** Sort key: the start as milliseconds since the epoch. */
  startMs: number;
};

export type CalendarTask = {
  uid: string;
  title: string;
  completed: boolean;
  assignees?: string[];
  status?: string;
  percentComplete?: number;
  due?: string;
  dueAllDay?: boolean;
  description?: string;
  priority?: number;
};

/** Calendar text is written by other people. Keep it as plain, bounded data. */
export function cleanText(value: unknown, max: number): string {
  const text = String(value ?? "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

type IcalTime = InstanceType<typeof ICAL.Time>;
type IcalComponent = InstanceType<typeof ICAL.Component>;

function wallOf(time: IcalTime): WallTime {
  return { year: time.year, month: time.month, day: time.day, hour: time.hour, minute: time.minute, second: time.second };
}

/** The zone a property's wall-clock time is written in: "UTC", an IANA name, or the fallback. */
function zoneOfProperty(component: IcalComponent, name: string, fallback: string): string {
  const property = component.getFirstProperty(name);
  if (!property) {
    return fallback;
  }
  const value = property.getFirstValue() as IcalTime | null;
  if (value && typeof value === "object" && value.zone?.tzid === "UTC") {
    return "UTC";
  }
  const tzid = property.getParameter("tzid");
  const name0 = Array.isArray(tzid) ? tzid[0] : tzid;
  return isValidTimeZone(name0) ? name0 : fallback;
}

function toInstant(time: IcalTime, zone: string): Date {
  return wallTimeToInstant(wallOf(time), zone);
}

function buildOccurrence(params: {
  component: IcalComponent;
  uid: string;
  start: IcalTime;
  end: IcalTime;
  startZone: string;
  endZone: string;
  displayZone: string;
  recurring: boolean;
}): CalendarEvent {
  const { component, start, end } = params;
  const title = cleanText(component.getFirstPropertyValue("summary"), MAX_TITLE) || "(no title)";
  const location = cleanText(component.getFirstPropertyValue("location"), MAX_LOCATION);
  const description = cleanText(component.getFirstPropertyValue("description"), MAX_DESCRIPTION);
  const status = cleanText(component.getFirstPropertyValue("status"), 20).toLowerCase();
  const shared = {
    uid: params.uid,
    title,
    recurring: params.recurring,
    ...(location ? { location } : {}),
    ...(description ? { description } : {}),
    ...(status ? { status } : {}),
  };
  if (start.isDate) {
    // An all-day event belongs to a date, not an instant. Sort it at that date in the display zone.
    let endDate = { year: end.year, month: end.month, day: end.day };
    if (formatDate(endDate.year, endDate.month, endDate.day) <= formatDate(start.year, start.month, start.day)) {
      endDate = addDays(start.year, start.month, start.day, 1);
    }
    // Calendar files store the day after the last day; people expect the last day itself.
    const lastDay = addDays(endDate.year, endDate.month, endDate.day, -1);
    return {
      ...shared,
      start: formatDate(start.year, start.month, start.day),
      end: formatDate(lastDay.year, lastDay.month, lastDay.day),
      allDay: true,
      startMs: wallTimeToInstant(
        { year: start.year, month: start.month, day: start.day, hour: 0, minute: 0, second: 0 },
        params.displayZone,
      ).getTime(),
    };
  }
  const startInstant = toInstant(start, params.startZone);
  let endInstant = toInstant(end, params.endZone);
  if (endInstant.getTime() < startInstant.getTime()) {
    endInstant = startInstant;
  }
  return {
    ...shared,
    start: formatInZone(startInstant, params.displayZone),
    end: formatInZone(endInstant, params.displayZone),
    allDay: false,
    startMs: startInstant.getTime(),
  };
}

function endMs(event: CalendarEvent, displayZone: string): number {
  if (!event.allDay) {
    return new Date(event.end).getTime();
  }
  const [year, month, day] = event.end.split("-").map(Number) as [number, number, number];
  const after = addDays(year, month, day, 1);
  return wallTimeToInstant({ ...after, hour: 0, minute: 0, second: 0 }, displayZone).getTime();
}

/**
 * Reads one calendar object (the text of an .ics resource) and returns the events
 * that overlap the range, with repeating events expanded into single occurrences.
 */
export async function eventsInRange(
  icsText: string,
  options: { rangeStart: Date; rangeEnd: Date; displayZone: string; maxOccurrences: number; budget?: WorkBudget },
): Promise<CalendarEvent[]> {
  const budget = options.budget ?? createWorkBudget();
  if (budget.exhausted) {
    return [];
  }
  let root: IcalComponent;
  try {
    root = new ICAL.Component(ICAL.parse(icsText));
  } catch {
    return [];
  }
  const byUid = new Map<string, { master?: IcalComponent; exceptions: IcalComponent[] }>();
  let vevents = root.getAllSubcomponents("vevent");
  if (vevents.length > MAX_EVENTS_PER_OBJECT) {
    vevents = vevents.slice(0, MAX_EVENTS_PER_OBJECT);
    budget.cutShort = true;
  }
  for (const vevent of vevents) {
    const uid = cleanText(vevent.getFirstPropertyValue("uid"), 500);
    if (!uid) {
      continue;
    }
    const entry = byUid.get(uid) ?? { exceptions: [] };
    if (vevent.hasProperty("recurrence-id")) {
      entry.exceptions.push(vevent);
    } else {
      entry.master = vevent;
    }
    byUid.set(uid, entry);
  }

  const results: CalendarEvent[] = [];
  const rangeStart = options.rangeStart.getTime();
  const rangeEnd = options.rangeEnd.getTime();
  const overlaps = (event: CalendarEvent) =>
    event.startMs < rangeEnd && Math.max(endMs(event, options.displayZone), event.startMs + 1) > rangeStart;

  for (const [uid, entry] of byUid) {
    if (results.length >= options.maxOccurrences || !(await spend(budget))) {
      break;
    }
    try {
      if (!entry.master) {
        // Only changed occurrences were returned (the series itself is elsewhere): show them as they are.
        for (const exception of entry.exceptions) {
          const event = new ICAL.Event(exception);
          const occurrence = buildOccurrence({
            component: exception,
            uid,
            start: event.startDate,
            end: event.endDate,
            startZone: zoneOfProperty(exception, "dtstart", options.displayZone),
            endZone: zoneOfProperty(exception, exception.hasProperty("dtend") ? "dtend" : "dtstart", options.displayZone),
            displayZone: options.displayZone,
            recurring: true,
          });
          if (overlaps(occurrence)) {
            results.push(occurrence);
          }
        }
        continue;
      }
      const master = entry.master;
      const event = new ICAL.Event(master, { exceptions: entry.exceptions, strictExceptions: false });
      if (!event.startDate) {
        continue;
      }
      const startZone = zoneOfProperty(master, "dtstart", options.displayZone);
      const endZone = zoneOfProperty(master, master.hasProperty("dtend") ? "dtend" : "dtstart", options.displayZone);
      if (!event.isRecurring()) {
        const occurrence = buildOccurrence({
          component: master,
          uid,
          start: event.startDate,
          end: event.endDate,
          startZone,
          endZone,
          displayZone: options.displayZone,
          recurring: false,
        });
        if (overlaps(occurrence)) {
          results.push(occurrence);
        }
        continue;
      }
      const iterator = event.iterator();
      for (let step = 0; results.length < options.maxOccurrences; step += 1) {
        if (step >= MAX_RECURRENCE_STEPS) {
          // The series runs too long (or too often) to follow up to the range: say so
          // rather than silently show nothing for it.
          budget.cutShort = true;
          break;
        }
        if (!(await spend(budget))) {
          break;
        }
        const next = iterator.next();
        if (!next) {
          break;
        }
        const details = event.getOccurrenceDetails(next);
        const item = details.item.component;
        const changed = item !== master;
        const occurrence = buildOccurrence({
          component: item,
          uid,
          start: details.startDate,
          end: details.endDate,
          startZone: changed ? zoneOfProperty(item, "dtstart", options.displayZone) : startZone,
          endZone: changed
            ? zoneOfProperty(item, item.hasProperty("dtend") ? "dtend" : "dtstart", options.displayZone)
            : endZone,
          displayZone: options.displayZone,
          recurring: true,
        });
        // Occurrences come in the order of the original series; one moved by an exception can
        // land anywhere, so only an unchanged occurrence past the range ends the walk.
        if (!changed && occurrence.startMs >= rangeEnd) {
          break;
        }
        if (overlaps(occurrence)) {
          results.push(occurrence);
        }
      }
    } catch {
      // One unreadable event must not hide the rest of the calendar.
      continue;
    }
  }
  return results;
}

export type ExpandRequest = {
  objects: Array<{ ics: string; calendar: string }>;
  rangeStartMs: number;
  rangeEndMs: number;
  displayZone: string;
  /** Lower-cased text to look for in title, location and description. */
  needle?: string;
  /** Most events collected before the result is marked incomplete. */
  maxEvents: number;
  maxSteps?: number;
  maxMillis?: number;
};

export type ExpandResult = { events: Array<CalendarEvent & { calendar: string }>; incomplete: boolean };

/** Expands every calendar object of one request under a single work allowance. */
export async function expandObjects(request: ExpandRequest): Promise<ExpandResult> {
  const budget = createWorkBudget(request.maxSteps, request.maxMillis);
  const events: ExpandResult["events"] = [];
  let incomplete = false;
  for (const object of request.objects) {
    if (budget.exhausted) {
      incomplete = true;
      break;
    }
    const found = await eventsInRange(object.ics, {
      rangeStart: new Date(request.rangeStartMs),
      rangeEnd: new Date(request.rangeEndMs),
      displayZone: request.displayZone,
      maxOccurrences: request.maxEvents - events.length + 1,
      budget,
    });
    for (const event of found) {
      if (
        request.needle &&
        ![event.title, event.location ?? "", event.description ?? ""].some((text) => text.toLowerCase().includes(request.needle as string))
      ) {
        continue;
      }
      if (events.length >= request.maxEvents) {
        incomplete = true;
        break;
      }
      events.push({ ...event, calendar: object.calendar });
    }
    if (events.length >= request.maxEvents && incomplete) {
      break;
    }
  }
  return { events, incomplete: incomplete || budget.cutShort };
}

export type TaskRequest = {
  objects: Array<{ ics: string; calendar: string }>;
  displayZone: string;
  needle?: string;
  assignee?: string;
  status?: string;
  dueAfter?: string;
  dueBefore?: string;
  includeCompleted: boolean;
  maxTasks: number;
};

export type TaskResult = { tasks: Array<CalendarTask & { calendar: string }>; incomplete: boolean };

/** Reads VTODO components and returns bounded task data, without executing any of their text. */
export function expandTasks(request: TaskRequest): TaskResult {
  const tasks: TaskResult["tasks"] = [];
  let incomplete = false;
  for (const object of request.objects) {
    let root: IcalComponent;
    try {
      root = new ICAL.Component(ICAL.parse(object.ics));
    } catch {
      continue;
    }
    for (const vtodo of root.getAllSubcomponents("vtodo")) {
      const uid = cleanText(vtodo.getFirstPropertyValue("uid"), 500);
      if (!uid) {
        continue;
      }
      const title = cleanText(vtodo.getFirstPropertyValue("summary"), MAX_TITLE) || "(no title)";
      const status = cleanText(vtodo.getFirstPropertyValue("status"), 20).toUpperCase();
      const percentValue = vtodo.getFirstPropertyValue("percent-complete");
      const percent = typeof percentValue === "number" ? Math.min(100, Math.max(0, Math.trunc(percentValue))) : undefined;
      const completed = status === "COMPLETED" || percent === 100;
      const effectiveStatus = completed ? "COMPLETED" : status || "NEEDS-ACTION";
      if (completed && !request.includeCompleted && request.status !== "COMPLETED") {
        continue;
      }
      if (request.status && effectiveStatus !== request.status) {
        continue;
      }
      const description = cleanText(vtodo.getFirstPropertyValue("description"), MAX_DESCRIPTION);
      const priorityValue = vtodo.getFirstPropertyValue("priority");
      const priority = typeof priorityValue === "number" ? priorityValue : undefined;
      const assignees = [...new Set(
        vtodo
          .getAllProperties("attendee")
          .slice(0, 50)
          .map((property) => taskAttendeeAddress(property.getFirstValue()))
          .filter((assignee): assignee is string => Boolean(assignee)),
      )];
      if (request.assignee && !assignees.some((assignee) => assignee.toLowerCase() === request.assignee?.toLowerCase())) {
        continue;
      }
      const dueProperty = vtodo.getFirstProperty("due");
      let due: string | undefined;
      let dueAllDay: boolean | undefined;
      if (dueProperty) {
        const value = dueProperty.getFirstValue() as IcalTime | null;
        if (value) {
          dueAllDay = value.isDate;
          due = value.isDate
            ? formatDate(value.year, value.month, value.day)
            : formatInZone(toInstant(value, zoneOfProperty(vtodo, "due", request.displayZone)), request.displayZone);
        }
      }
      const dueDate = due?.slice(0, 10);
      if ((request.dueAfter || request.dueBefore) && !dueDate) {
        continue;
      }
      if (request.dueAfter && dueDate! < request.dueAfter) {
        continue;
      }
      if (request.dueBefore && dueDate! > request.dueBefore) {
        continue;
      }
      if (
        request.needle &&
        ![title, description].some((text) => text.toLowerCase().includes(request.needle as string))
      ) {
        continue;
      }
      if (tasks.length >= request.maxTasks) {
        incomplete = true;
        break;
      }
      tasks.push({
        uid,
        title,
        completed,
        ...(assignees.length ? { assignees } : {}),
        ...(status ? { status } : {}),
        ...(percent !== undefined ? { percentComplete: percent } : {}),
        ...(due ? { due, dueAllDay } : {}),
        ...(description ? { description } : {}),
        ...(priority !== undefined ? { priority } : {}),
        calendar: object.calendar,
      });
    }
    if (incomplete) {
      break;
    }
  }
  return { tasks, incomplete };
}

/** What a delete needs to know about a calendar object. */
export function inspectObject(icsText: string): { title: string; series: boolean } {
  return { title: firstEventTitle(icsText), series: isSeries(icsText) };
}

/** The title of the first event in a calendar object, for confirmations. */
export function firstEventTitle(icsText: string): string {
  try {
    const root = new ICAL.Component(ICAL.parse(icsText));
    const vevents = root.getAllSubcomponents("vevent");
    const master = vevents.find((vevent) => !vevent.hasProperty("recurrence-id")) ?? vevents[0];
    return cleanText(master?.getFirstPropertyValue("summary"), MAX_TITLE) || "(no title)";
  } catch {
    return "(no title)";
  }
}

/** True when the calendar object holds a repeating event or a changed occurrence of one. */
export function isSeries(icsText: string): boolean {
  try {
    const root = new ICAL.Component(ICAL.parse(icsText));
    return root
      .getAllSubcomponents("vevent")
      .some((vevent) => vevent.hasProperty("rrule") || vevent.hasProperty("rdate") || vevent.hasProperty("recurrence-id"));
  } catch {
    return true; // unreadable: ask for confirmation rather than assume it is a single event
  }
}

function escapeText(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/;/g, "\;").replace(/,/g, "\\,");
}

/** Folds a content line at 75 octets, as RFC 5545 requires. */
function foldLine(line: string): string {
  const bytes = Buffer.from(line, "utf8");
  if (bytes.length <= 75) {
    return line;
  }
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const charSize = Buffer.byteLength(char, "utf8");
    const limit = parts.length === 0 ? 75 : 74;
    if (size + charSize > limit) {
      parts.push(current);
      current = char;
      size = charSize;
    } else {
      current += char;
      size += charSize;
    }
  }
  parts.push(current);
  return parts.join("\r\n ");
}

function utcStamp(instant: Date): string {
  return instant.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export type NewEvent = {
  title: string;
  description?: string;
  location?: string;
} & (
  | { allDay: true; startDate: { year: number; month: number; day: number }; endDate: { year: number; month: number; day: number } }
  | { allDay: false; start: Date; end: Date }
);

/** Builds the text of a new single event. Times are written in UTC, so no zone data is needed. */
export function buildEventIcs(event: NewEvent, now: Date = new Date()): { uid: string; ics: string } {
  const uid = `${randomUUID()}@openclaw-caldav`;
  const compact = (date: { year: number; month: number; day: number }) =>
    formatDate(date.year, date.month, date.day).replace(/-/g, "");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//openclaw-caldav//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(now)}`,
    ...(event.allDay
      ? [`DTSTART;VALUE=DATE:${compact(event.startDate)}`, `DTEND;VALUE=DATE:${compact(event.endDate)}`]
      : [`DTSTART:${utcStamp(event.start)}`, `DTEND:${utcStamp(event.end)}`]),
    `SUMMARY:${escapeText(cleanText(event.title, MAX_TITLE))}`,
    ...(event.location ? [`LOCATION:${escapeText(cleanText(event.location, MAX_LOCATION))}`] : []),
    ...(event.description ? [`DESCRIPTION:${escapeText(cleanText(event.description, 4_000))}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return { uid, ics: `${lines.map(foldLine).join("\r\n")}\r\n` };
}

export type NewTask = {
  title: string;
  description?: string;
  assignee?: string;
  due?: { instant?: Date; date?: { year: number; month: number; day: number } };
};

const TASK_ASSIGNEE_PATTERN =
  /^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?(?:\.[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?)*$/i;

export function normalizeTaskAssignee(value: string): string {
  const assignee = String(value ?? "").trim();
  const localPart = assignee.split("@")[0] ?? "";
  if (
    assignee.length > 254 ||
    !TASK_ASSIGNEE_PATTERN.test(assignee) ||
    localPart.startsWith(".") ||
    localPart.endsWith(".") ||
    localPart.includes("..")
  ) {
    throw new CaldavError("bad_task", "Give a valid email address for the task assignee.");
  }
  return assignee;
}

function taskAttendeeAddress(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.toLowerCase().startsWith("mailto:")) {
    return undefined;
  }
  let address: string;
  try {
    address = decodeURIComponent(value.slice("mailto:".length));
  } catch (error) {
    if (error instanceof URIError) {
      return undefined;
    }
    throw error;
  }
  try {
    return normalizeTaskAssignee(address);
  } catch (error) {
    if (error instanceof CaldavError && error.code === "bad_task") {
      return undefined;
    }
    throw error;
  }
}

function taskAttendeeProperty(assignee: string): InstanceType<typeof ICAL.Property> {
  const encodedAddress = assignee
    .split("@")
    .map((part) =>
      encodeURIComponent(part).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join("@");
  const attendee = new ICAL.Property("attendee");
  attendee.setValue(`mailto:${encodedAddress}`);
  attendee.setParameter("partstat", "NEEDS-ACTION");
  attendee.setParameter("role", "REQ-PARTICIPANT");
  return attendee;
}

function serializeCalendar(root: IcalComponent): string {
  const unfolded = root.toString().replace(/\r\n/g, "\n").replace(/\n$/, "");
  return `${unfolded.split("\n").map(foldLine).join("\r\n")}\r\n`;
}

/** Builds the text of a new task in a calendar collection. */
export function buildTaskIcs(task: NewTask, now: Date = new Date()): { uid: string; ics: string } {
  const uid = `${randomUUID()}@openclaw-caldav`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//openclaw-caldav//EN",
    "CALSCALE:GREGORIAN",
    "BEGIN:VTODO",
    `UID:${uid}`,
    `DTSTAMP:${utcStamp(now)}`,
    `SUMMARY:${escapeText(cleanText(task.title, MAX_TITLE))}`,
    "STATUS:NEEDS-ACTION",
    "PERCENT-COMPLETE:0",
  ];
  if (task.description) {
    lines.push(`DESCRIPTION:${escapeText(cleanText(task.description, 4_000))}`);
  }
  if (task.due?.date) {
    const date = task.due.date;
    lines.push(`DUE;VALUE=DATE:${formatDate(date.year, date.month, date.day).replace(/-/g, "")}`);
  } else if (task.due?.instant) {
    lines.push(`DUE:${utcStamp(task.due.instant)}`);
  }
  if (task.assignee) {
    const assignee = normalizeTaskAssignee(task.assignee);
    const attendee = taskAttendeeProperty(assignee);
    lines.push(attendee.toICALString());
  }
  lines.push("END:VTODO", "END:VCALENDAR");
  return { uid, ics: `${lines.map(foldLine).join("\r\n")}\r\n` };
}

/** Replaces the VTODO's attendee list with one assignee, preserving unrelated task data. */
export function assignTaskIcs(
  icsText: string,
  uid: string,
  assigneeInput: string,
  now: Date = new Date(),
): { ics: string; title: string; assignee: string } {
  let root: IcalComponent;
  try {
    root = new ICAL.Component(ICAL.parse(icsText));
  } catch {
    throw new CaldavError("bad_response", "The task data could not be read.");
  }
  const vtodo = root.getAllSubcomponents("vtodo").find((item) => cleanText(item.getFirstPropertyValue("uid"), 500) === uid);
  if (!vtodo) {
    throw new CaldavError("bad_response", "The task data did not contain the requested task.");
  }
  const assignee = normalizeTaskAssignee(assigneeInput);
  const title = cleanText(vtodo.getFirstPropertyValue("summary"), MAX_TITLE) || "(no title)";
  vtodo.removeAllProperties("attendee");
  vtodo.addProperty(taskAttendeeProperty(assignee));
  vtodo.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(now, true));
  return { ics: serializeCalendar(root), title, assignee };
}

/** Returns task text with completion properties updated, while preserving unrelated properties. */
export function completeTaskIcs(icsText: string, now: Date = new Date()):
  { ics: string; title: string } {
  let title = "(no title)";
  let root: IcalComponent;
  try {
    root = new ICAL.Component(ICAL.parse(icsText));
    const vtodo = root.getAllSubcomponents("vtodo")[0];
    title = cleanText(vtodo?.getFirstPropertyValue("summary"), MAX_TITLE) || "(no title)";
  } catch {
    throw new CaldavError("bad_response", "The task data could not be read.");
  }
  const unfolded = icsText
    .replace(/\r\n[ \t]/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]/g, "")
    .replace(/\r/g, "\n");
  const lines = unfolded.split("\n");
  const out: string[] = [];
  let inside = false;
  let inserted = false;
  for (const line of lines) {
    if (/^BEGIN:VTODO/i.test(line)) {
      inside = true;
      inserted = false;
      out.push(line);
      continue;
    }
    if (/^END:VTODO/i.test(line)) {
      if (!inserted) {
        out.push("STATUS:COMPLETED", "PERCENT-COMPLETE:100", `COMPLETED:${utcStamp(now)}`);
      }
      out.push(line);
      inside = false;
      continue;
    }
    if (inside && /^(STATUS|PERCENT-COMPLETE|COMPLETED)(?:;[^:]*)?:/i.test(line)) {
      continue;
    }
    if (inside && /^DTSTAMP(?:;[^:]*)?:/i.test(line)) {
      out.push(line);
      if (!inserted) {
        out.push("STATUS:COMPLETED", "PERCENT-COMPLETE:100", `COMPLETED:${utcStamp(now)}`);
        inserted = true;
      }
      continue;
    }
    out.push(line);
  }
  return { title, ics: `${out.map(foldLine).join("\r\n")}\r\n` };
}
