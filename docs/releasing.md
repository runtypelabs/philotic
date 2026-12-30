# Release checklist

## Before opening a repository

- [ ] Confirm rights to distribute the source and artwork. Choose a license, add its text to `LICENSE`, and match the SPDX identifier in `package.json`. Do not release with `UNLICENSED`.
- [ ] Review the source tree, history, authors, tags, branches, PRs, issues, old releases and attached files. A clean default branch alone is not a clean repository. Do not expose private development material.
- [ ] Scan a clean checkout and the unpacked release for secrets. Inspect examples and screenshots manually for identifiers and private records.
- [ ] Verify the intended repository and npm scope, registry login, two-factor authentication and publish rights. Do not use the unscoped npm package.
- [ ] Confirm permission to change visibility. After opening the project, enable private vulnerability reporting and check the link in `SECURITY.md`. Upload [the social card](assets/social-preview.png) in **Settings → General → Social preview**. GitHub [requires a public repository for the first upload](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview).

## Every release

- [ ] Choose an unused version. Update the manifest and release notes. Confirm that the installation instructions match the distribution channel.
- [ ] On a clean checkout of the reviewed commit, run:

  ```sh
  pnpm install --frozen-lockfile
  pnpm verify
  mkdir -p release
  node scripts/check-package.mjs --keep
  pnpm demo:export
  ```

  The check stages the validated tarball under `release/` without overwriting an existing one. It checks the complete file list, installs the tarball in a throwaway home, exercises SQLite and the installer, then calls npm in dry-run mode. The standalone demo is a separate GitHub asset.

- [ ] Review the npm archive, compare file contents with the clean build, and save checksums. Verify CI is green, including the minimum supported Node release. Rehearse affected [live integrations](live-harness.md) using synthetic inputs only.
- [ ] After release approval, confirm that the reviewed commit is the tip of `main`. From **Actions → Publish to npm → Run workflow**, select `main` and enter its exact package version without a `v` prefix. Alternatively:

  ```sh
  gh workflow run publish.yml --repo runtypelabs/philotic --ref main -f version="$(node -p 'require("./package.json").version')"
  ```

  The [workflow](../.github/workflows/publish.yml) builds and checks a fresh archive, then publishes only that artifact in a separate job. Only the publish job can request an OIDC token. The package is public on npm; this does not change repository visibility. The private repository does not generate public provenance.

- [ ] Compare the run's `checked-package` artifact with registry integrity and a clean `npx` install pinned to the exact version. Registry metadata and downloads can take time to appear. Check both before retrying a failed run. Never republish an existing version.
- [ ] Tag the reviewed commit and attach the checked artifacts and hashes to the matching GitHub release. Never retarget a released version.

## Trusted publisher settings

Keep the GitHub environment `npm` restricted to the `main` branch. On npm, the [trusted publisher](https://docs.npmjs.com/trusted-publishers/) for `@runtypelabs/philotic` must match GitHub repository `runtypelabs/philotic`, workflow filename `publish.yml`, environment `npm`, and allow direct publishing. No npm token secret is required.
