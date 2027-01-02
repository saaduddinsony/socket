# Contributing

Thanks for working on Socket. Small fixes are welcome as a pull request right away. For anything
larger, open a draft pull request early, so that the direction is clear before the work is done.

Everything here is public. Keep keys, passwords, server addresses and people's data out of code,
commits and pull requests. For a security problem, follow [SECURITY.md](SECURITY.md) instead.

## Branches

- `stable` is the newest release. Servers run it, so nothing is merged into it by hand.
- `main` is where pull requests go. It can be ahead of or behind the newest release.

## Pull request titles

A check enforces this format, because the title becomes part of the history:

```
<type>: <subject>
<type>(<scope>): <subject>
```

The types are `feat`, `fix`, `docs`, `test`, `ci`, `build`, `refactor`, `perf`, `chore` and
`revert`. The subject starts with a lowercase letter, and a scope is optional:

```
feat(agent): add reasoning_effort parameter
docs: explain the release flow
```

If the check fails, edit the title on GitHub. It runs again by itself.

## Before you open the pull request

- Run the tests of the repository: `python3 -m pytest tests/`
- Write the title as the release note you would want to read in six months.
- Put the *why* in the description.
- An update must never lose data. Changes to `docker-compose.yml`, the gateway file and the
  database's own tables only add to what is there.

## Releases (maintainers)

Raise the version in `version.txt`, `.release-please-manifest.json`, `docker-compose.yml`, `templates/coolify.yaml` and `contract/version.ts` (the tests fail when they differ), merge, and run the **Release** workflow on `main`. It moves `stable` to the released commit at the end. It builds the Studio image for x86 and ARM under the version number, then publishes a GitHub release with the two files servers download: `socket-release.json` and `socket-stack-<version>.tar.gz`.

A published version never changes. What each
release changed is in [release-notes](release-notes) and on the
[releases page](https://github.com/saaduddinsony/socket/releases).
