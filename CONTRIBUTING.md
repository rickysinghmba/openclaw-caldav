# Contributing

Thanks for helping. Bug reports, test results with other calendar servers, and small focused
changes are all welcome.

## Reporting a bug

Open an issue and say which calendar server you use, the plugin and OpenClaw versions, and the
exact error the agent reported. Remove passwords, server addresses and private event details from
anything you paste.

For a security problem, don't open a public issue. See [SECURITY.md](SECURITY.md).

## Making a change

```bash
npm install --legacy-peer-deps
npm test
```

`npm test` runs the unit tests, which need no calendar server. The live tests run when
`CALDAV_TEST_ENV` points at a file with test accounts (see the top of `test/live.test.js`), and the
end-to-end test also needs `OPENCLAW_BIN`.

- Keep a pull request to one change, and add or update a test for it.
- The password must only ever go to the configured server. Changes that follow redirects to
  other hosts or pass server error text to the agent won't be accepted.
- Tests must not use a real calendar account.
- Update `README.md` when behaviour or settings change, and add a line to `CHANGELOG.md`.
- For anything larger than a bug fix, open an issue first. The [roadmap](ROADMAP.md) shows what
  is planned.

## Using AI tools

AI-assisted changes are fine. Say so in the pull request, and only send code you have run and
understand.

## Conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
