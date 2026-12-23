# Changelog

Notable changes to this project. Versions follow [semantic versioning](https://semver.org).

## 0.2.0 - in this repository, not yet on ClawHub

### Added

- `calendar_get_connection_info` displays the configured server, account name and permitted
  calendar URLs without revealing the password.
- `calendar_next_events` shows events over the next 7 days, capped at 10 entries.

- VTODO task support: `calendar_list_tasks`, `calendar_create_task`,
  `calendar_complete_task` and `calendar_delete_task`.
- Tasks can be assigned or reassigned to an email address, and filtered by assignee, status or
  inclusive due-date range. Assignees are stored as VTODO attendees; no invitations are sent.

## 0.1.3 

### Added
- Task calendars are discovered alongside event calendars and are kept behind the same
  read/create/full access and calendar allowlist settings.

### Security

- Calendar text is now parsed and expanded in a worker thread. The worker is stopped from outside
  when it passes a hard time limit, when the turn is cancelled, or when it exceeds its memory
  limit, so calendar data can't hold up the gateway even if a single parsing step is slow.
- Fixed limits on how much one request gathers: calendar objects, total calendar text, events
  per object, and events collected before sorting.
- A repeating event that runs too long or too often to follow up to the requested range is now
  reported as `incomplete` instead of being silently left out.
- Tests with hostile data: hundreds of decades-old every-second series, a job that ignores its own
  allowance, and cancellation mid-way. Based on ClawHub's scan of 0.1.1.

## 0.1.2 - 2026-11-29

### Security

- Expanding repeating events now has one work allowance per request, shared across every calendar
  and event, limited by step count and by time, and it hands control back to the gateway
  regularly. Before, each repeating event had its own large limit, so a calendar holding many
  long-running series could keep the gateway busy. Found by ClawHub's scan.
- `calendar_list_events` reports `incomplete` when a calendar held more than could be read.

## 0.1.1 - 2026-11-29

### Security

- The size limit on server answers is now enforced while the answer streams in. Before, an answer
  without a declared length was read fully into memory before its size was checked, so a hostile
  or broken calendar server could exhaust the gateway's memory. Found by ClawHub's scan.

## 0.1.0 - 2026-11-29

First release.

- `calendar_list_calendars`, `calendar_list_events`, `calendar_create_event` and
  `calendar_delete_event` tools for any CalDAV server.
- Repeating events are expanded, including skipped and moved occurrences and clock changes.
- Read-only by default. `access` allows adding events (`create`) or also deleting them (`full`).
- `calendars` limits the agent to named calendars.
