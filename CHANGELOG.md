# Changelog

Notable changes to this project. Versions follow [semantic versioning](https://semver.org).

## 0.1.0 - 2026-11-29

First release.

- `calendar_list_calendars`, `calendar_list_events`, `calendar_create_event` and
  `calendar_delete_event` tools for any CalDAV server.
- Repeating events are expanded, including skipped and moved occurrences and clock changes.
- Read-only by default. `access` allows adding events (`create`) or also deleting them (`full`).
- `calendars` limits the agent to named calendars.
