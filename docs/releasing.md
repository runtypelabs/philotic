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
- [ ] Check the package name, version and destination again. From a fresh release directory with one tarball:

  ```sh
  npm whoami --registry=https://registry.npmjs.org/
  npm publish ./release/*.tgz --access public --dry-run
  ```

- [ ] Only after approval, publish **that exact archive** with the dry-run flag removed. See [npm's scoped package guide](https://docs.npmjs.com/creating-and-publishing-scoped-public-packages/). For later automation, prefer [trusted publishing](https://docs.npmjs.com/trusted-publishers/) over a stored write token.
- [ ] Verify registry integrity and a fresh version-pinned install. Tag the reviewed commit and attach the checked artifacts and hashes to the matching GitHub release. Never retarget a released version.
