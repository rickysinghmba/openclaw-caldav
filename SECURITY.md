# Security

## Supported versions

Only the latest release gets security fixes. Please update before reporting.

## Reporting a vulnerability

Report it privately with GitHub's form:
https://github.com/rickysinghmba/openclaw-caldav/security/advisories/new

Please don't open a public issue for a vulnerability, and leave real passwords, server addresses
and calendar contents out of the report.

## What the plugin is meant to guarantee

- The calendar password is sent only to the configured server, over https (or to a server on this
  machine). Redirects to another host are refused.
- The agent can only do what `access` allows, and only in the calendars it is allowed to use.
- Nothing the server writes in an error message reaches the agent.
- A server cannot make the gateway hold more than a fixed amount of its answer in memory, or
  spend more than a fixed amount of work on one request. Calendar text is parsed off the main
  thread and stopped from outside if it overruns.
- Text from events is passed to the agent as bounded data, with a note that it is not instructions.

A report that breaks one of these is in scope.

You should get a reply within a week. Fixes are released as a new version, with a note in
[CHANGELOG.md](CHANGELOG.md) and the release notes.
