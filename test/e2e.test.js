// End-to-end test in a real OpenClaw, using openclaw-plugin-testkit. It runs when
// OPENCLAW_BIN points at an OpenClaw and CALDAV_TEST_ENV at a test server's accounts.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createSandbox, startStubModel } from "openclaw-plugin-testkit";
import { clearDiscoveryCache, createEvent } from "../dist/calendar.js";
import { davRequest } from "../dist/dav.js";
import { resolveSettings } from "../dist/settings.js";

const pluginDir = join(dirname(fileURLToPath(import.meta.url)), "..");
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
const skip =
  process.env.OPENCLAW_BIN && env.CALDAV_TEST_URL ? false : "set OPENCLAW_BIN and CALDAV_TEST_ENV to run the end-to-end test";

test("an agent turn reads the calendar and adds an event through the plugin's tools", { skip, timeout: 900_000 }, async (t) => {
  const run = Math.random().toString(36).slice(2, 8);
  const name = `E2E ${run}`;
  const config = {
    server: env.CALDAV_TEST_URL,
    username: env.CALDAV_ALICE_USER,
    password: env.CALDAV_ALICE_PASSWORD,
    timezone: "Europe/Berlin",
    access: "create",
    calendars: [name],
  };
  const admin = resolveSettings({ ...config, access: "full" }, {});
  const calendarUrl = new URL(`/${admin.username}/e2e-${run}/`, admin.server);
  const made = await davRequest(admin, {
    method: "MKCALENDAR",
    url: calendarUrl,
    body:
      `<?xml version="1.0"?><c:mkcalendar xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:set><d:prop>` +
      `<d:displayname>${name}</d:displayname></d:prop></d:set></c:mkcalendar>`,
  });
  assert.equal(made.status, 201);
  clearDiscoveryCache();
  await createEvent(admin, { title: "Dentist appointment", start: "2026-12-03T15:00", calendar: name });

  // OpenClaw does not hand plugin tools to the model directly: the model finds them with
  // tool_search and calls them with dispatch_action. The stub follows that flow.
  const stub = await startStubModel({
    reply: (request) => {
      switch (request.toolResults.length) {
        case 0:
          return { toolCalls: [{ name: "tool_search", arguments: { query: "list events on my calendar" } }] };
        case 1:
          return {
            toolCalls: [
              { name: "dispatch_action", arguments: { id: "calendar_list_events", args: { start: "2026-12-01", end: "2026-12-07" } } },
            ],
          };
        case 2:
          return {
            toolCalls: [
              {
                name: "dispatch_action",
                arguments: { id: "calendar_create_event", args: { title: "Pick up prescription", start: "2026-12-03T16:00", durationMinutes: 30 } },
              },
            ],
          };
        case 3:
          return { toolCalls: [{ name: "dispatch_action", arguments: { id: "calendar_delete_event", args: { uid: "anything" } } }] };
        default:
          return "You have a dentist appointment on Thursday, and I added the prescription pickup.";
      }
    },
  });
  const sandbox = await createSandbox();
  t.after(async () => {
    await stub.close();
    await sandbox.cleanup();
    await davRequest(admin, { method: "DELETE", url: calendarUrl }).catch(() => undefined);
  });

  const { id } = await sandbox.installPlugin(pluginDir);
  assert.equal(id, "caldav");
  await sandbox.assertPluginLoaded("caldav");
  await sandbox.setConfig("plugins.entries.caldav.config", config);
  await sandbox.useStubModel(stub);

  const turn = await sandbox.agentTurn("What is on my calendar this week? Also add a prescription pickup on Thursday at 4.");
  assert.match(turn.text, /dentist appointment/);

  const last = stub.requests.at(-1);
  const results = last.toolResults.map((result) => (typeof result === "string" ? result : JSON.stringify(result)));
  assert.match(results[0], /calendar_list_events/, "a plain-English search finds the tool");
  assert.match(results[1], /Dentist appointment/);
  assert.match(results[1], /2026-12-03T15:00:00\+01:00/);
  assert.match(results[2], /Pick up prescription/);
  assert.match(results[3], /Deleting events is turned off/);

  clearDiscoveryCache();
  const { listEvents } = await import("../dist/calendar.js");
  const after = await listEvents(admin, { start: "2026-12-03", end: "2026-12-03", calendar: name });
  assert.deepEqual(
    after.events.map((event) => [event.title, event.start]),
    [
      ["Dentist appointment", "2026-12-03T15:00:00+01:00"],
      ["Pick up prescription", "2026-12-03T16:00:00+01:00"],
    ],
  );
});
