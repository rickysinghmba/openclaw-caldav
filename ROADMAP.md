# Roadmap

Plans, not promises. Order can change with feedback, so please open an issue if something here
matters to you or is missing.

## Shipped

- 0.1: list calendars and events, add and delete events, read-only by default.
- Limits on answer size and on the work one request can cause.

## Ready for the next release

- 0.1.3 hardening, already in this repository: calendar text is parsed in a worker thread that
  is stopped from outside if it overruns, with fixed limits on what one request gathers.

## Now: other servers

- Test against Nextcloud, Fastmail, iCloud and Baïkal, and fix what differs. Only Radicale is
  tested today.

## Next

- Change an event: move it, rename it, or change one occurrence of a repeating event.
- Add repeating events.
- Delete a single occurrence of a repeating event instead of the whole series.
- Follow old repeating series from near the requested range instead of from their start.

## Later

- Invitations: see who is invited and whether they accepted.
- Tasks (VTODO), for servers that keep to-do lists next to calendars.
- Free/busy lookup for finding a time that suits several calendars.
- Several accounts.

## Not planned

- Sending invitations by email. The plugin talks to the calendar server only.
- Following redirects to other hosts, or any way for the agent to choose the server.
