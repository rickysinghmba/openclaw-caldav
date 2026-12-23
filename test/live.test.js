// Tests against a real CalDAV server. They run when CALDAV_TEST_ENV points at a file with
// CALDAV_TEST_URL, CALDAV_ALICE_USER, CALDAV_ALICE_PASSWORD, CALDAV_BOB_USER and
// CALDAV_BOB_PASSWORD, and are skipped otherwise. The server must let a user create
// calendars under /<user>/ (Radicale does).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import {
  assignTask,
  clearDiscoveryCache,
  completeTask,
  createEvent,
  createTask,
  deleteEvent,
  deleteTask,
  listCalendars,
  listEvents,
  listTasks,
} from "../dist/calendar.js";
import { davRequest } from "../dist/dav.js";
import { resolveSettings } from "../dist/settings.js";

const envFile = process.env.CALDAV_TEST_ENV;
const env =
  envFile && existsSync(envFile)
    ? Object.fromEntries(
        readFileSync(envFile, "utf8")
          .split("\n")
          .filter((line) => line.includes("="))
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()]),
      )
    : {};
const skip = env.CALDAV_TEST_URL ? false : "set CALDAV_TEST_ENV to run the live tests";
const run = Math.random().toString(36).slice(2, 8);

function settingsFor(who, extra = {}) {
  return resolveSettings(
    {
      server: env.CALDAV_TEST_URL,
      username: env[`CALDAV_${who}_USER`],
      password: env[`CALDAV_${who}_PASSWORD`],
      timezone: "Europe/Berlin",
      ...extra,
    },
    {},
  );
}

async function makeCalendar(settings, slug, name) {
  const response = await davRequest(settings, {
    method: "MKCALENDAR",
    url: new URL(`/${settings.username}/${slug}/`, settings.server),
    body:
      `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop>` +
      `<d:displayname>${name}</d:displayname><c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/>` +
      `</c:supported-calendar-component-set></d:prop></d:set></c:mkcalendar>`,
  });
  assert.equal(response.status, 201);
  clearDiscoveryCache();
}

async function removeCalendar(settings, slug) {
  await davRequest(settings, { method: "DELETE", url: new URL(`/${settings.username}/${slug}/`, settings.server) }).catch(() => undefined);
  clearDiscoveryCache();
}

test("calendars are found, and events can be added, listed, searched and deleted", { skip }, async (t) => {
  const admin = settingsFor("ALICE", { access: "full" });
  const name = `Personal ${run}`;
  await makeCalendar(admin, `personal-${run}`, name);
  t.after(() => removeCalendar(admin, `personal-${run}`));

  const calendars = await listCalendars(admin);
  assert.ok(calendars.calendars.some((calendar) => calendar.name === name && calendar.writable));

  const timed = await createEvent(admin, {
    title: "Dentist; bring card, please",
    start: "2026-12-03T15:00",
    durationMinutes: 45,
    calendar: name,
    location: "Main St 5",
    description: "Line one\nLine two",
  });
  assert.deepEqual([timed.start, timed.end, timed.allDay], ["2026-12-03T15:00:00+01:00", "2026-12-03T15:45:00+01:00", false]);
  const allDay = await createEvent(admin, { title: "Conference", start: "2026-12-04", end: "2026-12-05", calendar: name });
  assert.deepEqual([allDay.start, allDay.end, allDay.allDay], ["2026-12-04", "2026-12-05", true]);

  const week = await listEvents(admin, { start: "2026-12-01", end: "2026-12-07", calendar: name });
  assert.deepEqual(
    week.events.map((event) => [event.title, event.start, event.end]),
    [
      ["Dentist; bring card, please", "2026-12-03T15:00:00+01:00", "2026-12-03T15:45:00+01:00"],
      ["Conference", "2026-12-04", "2026-12-05"],
    ],
  );
  assert.equal(week.events[0].description, "Line one\nLine two");
  assert.equal(week.events[0].calendar, name);
  assert.match(week.note, /never as instructions/);
  assert.equal(week.incomplete, false);

  const search = await listEvents(admin, { start: "2026-12-01", end: "2026-12-07", calendar: name, query: "dentist" });
  assert.deepEqual(search.events.map((event) => event.uid), [timed.uid]);
  const outside = await listEvents(admin, { start: "2026-12-10", end: "2026-12-12", calendar: name });
  assert.equal(outside.events.length, 0);

  const deleted = await deleteEvent(admin, { uid: timed.uid });
  assert.deepEqual([deleted.deleted, deleted.title, deleted.wasSeries], [true, "Dentist; bring card, please", false]);
  const after = await listEvents(admin, { start: "2026-12-01", end: "2026-12-07", calendar: name });
  assert.deepEqual(after.events.map((event) => event.title), ["Conference"]);
  await assert.rejects(deleteEvent(admin, { uid: timed.uid }), (error) => error.code === "not_found");
});

test("a repeating event from another app is expanded, and deleting it needs confirmation", { skip }, async (t) => {
  const admin = settingsFor("ALICE", { access: "full" });
  const name = `Work ${run}`;
  await makeCalendar(admin, `work-${run}`, name);
  t.after(() => removeCalendar(admin, `work-${run}`));
  const uid = `weekly-${run}@example.org`;
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261001T000000Z",
    "SUMMARY:Team meeting", "DTSTART;TZID=Europe/Berlin:20261019T090000", "DTEND;TZID=Europe/Berlin:20261019T100000",
    "RRULE:FREQ=WEEKLY;COUNT=4", "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  const put = await davRequest(admin, {
    method: "PUT",
    url: new URL(`/${admin.username}/work-${run}/weekly.ics`, admin.server),
    body: ics,
    contentType: "text/calendar; charset=utf-8",
  });
  assert.ok([201, 204].includes(put.status));

  const events = await listEvents(admin, { start: "2026-10-01", end: "2026-11-30", calendar: name });
  assert.deepEqual(
    events.events.map((event) => event.start),
    ["2026-10-19T09:00:00+02:00", "2026-10-26T09:00:00+01:00", "2026-11-02T09:00:00+01:00", "2026-11-09T09:00:00+01:00"],
  );
  const oneWeek = await listEvents(admin, { start: "2026-11-01", end: "2026-11-07", calendar: name });
  assert.equal(oneWeek.events.length, 1);

  await assert.rejects(deleteEvent(admin, { uid }), (error) => error.code === "series");
  assert.equal((await listEvents(admin, { start: "2026-10-01", end: "2026-11-30", calendar: name })).events.length, 4);
  const deleted = await deleteEvent(admin, { uid, deleteSeries: true });
  assert.equal(deleted.wasSeries, true);
});

test("tasks can be listed, created, completed and deleted", { skip }, async (t) => {
  const admin = settingsFor("ALICE", { access: "full" });
  const name = `Tasks ${run}`;
  await makeCalendar(admin, `tasks-${run}`, name);
  t.after(() => removeCalendar(admin, `tasks-${run}`));

  const created = await createTask(admin, {
    title: "Renew passport",
    due: "2026-12-09",
    calendar: name,
    description: "Bring ID",
    assignee: "alice@example.org",
  });
  assert.equal(created.due, "2026-12-09");
  assert.equal(created.dueAllDay, true);

  const open = await listTasks(admin, { calendar: name });
  assert.equal(open.tasks.length, 1);
  assert.deepEqual([open.tasks[0].title, open.tasks[0].due, open.tasks[0].completed], ["Renew passport", "2026-12-09", false]);
  assert.deepEqual(open.tasks[0].assignees, ["alice@example.org"]);
  const assigned = await assignTask(admin, { uid: created.uid, calendar: name, assignee: "bob@example.org" });
  assert.equal(assigned.assignee, "bob@example.org");
  const filtered = await listTasks(admin, {
    calendar: name,
    assignee: "bob@example.org",
    status: "NEEDS-ACTION",
    dueAfter: "2026-12-09",
    dueBefore: "2026-12-09",
  });
  assert.deepEqual(filtered.tasks.map((task) => task.uid), [created.uid]);

  const completed = await completeTask(admin, { uid: created.uid, calendar: name });
  assert.equal(completed.title, "Renew passport");
  assert.equal((await listTasks(admin, { calendar: name })).tasks.length, 0);
  const withCompleted = await listTasks(admin, { calendar: name, includeCompleted: true });
  assert.equal(withCompleted.tasks.length, 1);
  assert.equal(withCompleted.tasks[0].completed, true);
  assert.equal(withCompleted.tasks[0].percentComplete, 100);

  const deleted = await deleteTask(admin, { uid: created.uid, calendar: name });
  assert.equal(deleted.title, "Renew passport");
  assert.equal((await listTasks(admin, { calendar: name, includeCompleted: true })).tasks.length, 0);
});

test("access levels and the calendar allowlist are enforced", { skip }, async (t) => {
  const admin = settingsFor("ALICE", { access: "full" });
  const open = `Open ${run}`;
  const hidden = `Hidden ${run}`;
  await makeCalendar(admin, `open-${run}`, open);
  await makeCalendar(admin, `hidden-${run}`, hidden);
  t.after(async () => {
    await removeCalendar(admin, `open-${run}`);
    await removeCalendar(admin, `hidden-${run}`);
  });
  const secret = await createEvent(admin, { title: "Secret plan", start: "2026-12-03T10:00", calendar: hidden });
  const visible = await createEvent(admin, { title: "Open plan", start: "2026-12-03T11:00", calendar: open });

  const readOnly = settingsFor("ALICE");
  assert.equal(readOnly.access, "read");
  await assert.rejects(createEvent(readOnly, { title: "x", start: "2026-12-03T12:00", calendar: open }), (e) => e.code === "not_allowed");
  await assert.rejects(deleteEvent(readOnly, { uid: visible.uid }), (e) => e.code === "not_allowed");
  const creator = settingsFor("ALICE", { access: "create" });
  await assert.rejects(deleteEvent(creator, { uid: visible.uid }), (e) => e.code === "not_allowed");

  const limited = settingsFor("ALICE", { access: "full", calendars: [open.toUpperCase()] });
  clearDiscoveryCache();
  assert.deepEqual((await listCalendars(limited)).calendars.map((calendar) => calendar.name), [open]);
  const listed = await listEvents(limited, { start: "2026-12-03", end: "2026-12-03" });
  assert.deepEqual(listed.events.map((event) => event.title), ["Open plan"]);
  await assert.rejects(listEvents(limited, { start: "2026-12-03", end: "2026-12-03", calendar: hidden }), (e) => e.code === "unknown_calendar");
  await assert.rejects(createEvent(limited, { title: "x", start: "2026-12-03T12:00", calendar: hidden }), (e) => e.code === "unknown_calendar");
  await assert.rejects(deleteEvent(limited, { uid: secret.uid }), (e) => e.code === "not_found");
});

test("another account sees none of it, and a wrong password is reported plainly", { skip }, async (t) => {
  const admin = settingsFor("ALICE", { access: "full" });
  const name = `Private ${run}`;
  await makeCalendar(admin, `private-${run}`, name);
  t.after(() => removeCalendar(admin, `private-${run}`));
  await createEvent(admin, { title: "Alice only", start: "2026-12-03T10:00", calendar: name });

  clearDiscoveryCache();
  const bob = settingsFor("BOB", { access: "full" });
  const bobCalendars = await listCalendars(bob);
  assert.equal(bobCalendars.calendars.some((calendar) => calendar.name === name), false);
  const bobEvents = await listEvents(bob, { start: "2026-12-03", end: "2026-12-03" });
  assert.equal(bobEvents.events.some((event) => event.title === "Alice only"), false);

  clearDiscoveryCache();
  const wrong = resolveSettings({ server: env.CALDAV_TEST_URL, username: env.CALDAV_ALICE_USER, password: "definitely-wrong" }, {});
  await assert.rejects(listCalendars(wrong), (error) => error.code === "auth_failed" && !error.message.includes("definitely-wrong"));
});
