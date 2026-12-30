# Contributing to Philotic

Use Node 24 and the pnpm version in `package.json`. Start with a clean checkout:

```sh
pnpm install --frozen-lockfile
pnpm verify
```

This runs formatting, type checks, a build, the core and jury tests, and a real npm tarball install in a temporary home. The package check downloads production dependencies from npm. It needs no credentials and does not publish. For an offline test loop after installing dependencies, use `pnpm test` and `pnpm test:demo`.

## What makes a useful change?

- Include a focused regression test. Use synthetic records and temporary directories. Never attach real transcripts, credentials, databases or private host configurations.
- Keep local search usable without a model. Preserve opt-in boundaries for capture, replication, model calls and contacting another session.
- Keep stored provenance and authorization checks intact. Test the wrong principal as well as the intended reader.
- Append migrations; never edit an applied migration. Test local SQLite and D1 semantics when storage changes.
- Update the relevant [documentation](docs/cli.md) and run `pnpm format` before submitting. Include the user-visible change and the tests you ran in your PR.

[Live harness checks](docs/live-harness.md) and [hosted tests](docs/hosted-tests.md) require separate setup and disposable identities. They are not part of the default CI job. Please report security issues [privately](SECURITY.md).

Maintainers: follow the [release checklist](docs/releasing.md).
