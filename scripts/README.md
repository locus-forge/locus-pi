# Repository scripts

This directory contains the repository’s validation, build and maintenance
tools. Nothing here ships with the npm package — `package.json#files` does
not include `scripts/` — so every script may assume a full development
checkout with devDependencies installed and Git available.

TypeScript scripts run through `tsx`; `.mjs` scripts run on plain `node`.
Each executable script is bound to an npm script in `package.json`.

| Script                           | npm script                                     | Role                                        |
| -------------------------------- | ---------------------------------------------- | ------------------------------------------- |
| `build-public-catalogs.ts`       | `build:catalogs` / `check:generated`           | Writes and verifies the two public catalogs |
| `check-extension-layers.ts`      | `check:layers` (part of `check:fast`)          | `extensions/_shared` layer and import rules |
| `check-extension-manifests.ts`   | `check:manifests` (part of `check:fast`)       | Manifest schema and declared-path contract  |
| `checks/markdown-links.ts`       | `check:links` (part of `check`)                | Internal links in published Markdown        |
| `extension-manifest-sources.ts`  | — (library)                                    | The one reader of the active manifest set   |
| `pi-host/check.mjs`              | `check:pi-host` (part of `check:fast`)         | Pi CLI/SDK version coherence                |
| `checks/repository.ts`           | `check:repository` (part of `check`)           | Tracked-tree hygiene                        |
| `checks/pull-request-policy.ts`  | `check:pull-request`                           | Branch and release policy for PRs           |
| `checks/release-metadata.ts`     | `check:release` (part of `check`)              | Version, changelog, and tag consistency     |
| `check-workflow-source-shape.ts` | `check:workflow-source` (part of `check:fast`) | Packaged workflow source shape              |
| `checks/topology.mjs`            | `check:topology`                               | Direct file counts and Locus line growth    |
| `pi-host/sync.mjs`               | `sync:pi-host` (manual)                        | Moves the Pi dev baseline in one step       |
| `release-candidate.mjs`          | CI direct invocation                           | Packs and verifies exact npm tarball bytes  |
| `release-consumer-smoke.mjs`     | CI direct invocation                           | Loads packed extensions with external Pi    |

The composite gates that bind them together:

- `npm run check:fast` — manifests, layers, workflow source shape, typecheck,
  Pi host version and tests. TypeScript rejects unused locals and parameters.
- `npm run check:workflow-source -- --mode orchestration-only <path>` — apply
  the same orchestration-only validator as `workflow_check_source` to one exact
  workflow path without starting a Pi child session. Omit `--mode` for
  compatibility validation.
- `npm run check` — `check:fast` plus formatting, published Markdown links,
  the generated public catalogs, repository hygiene, and release
  metadata. This deterministic, offline check runs locally and in full CI.
- `npm run check:push` — `check`, the topology size ratchet (`check:topology`),
  and a dry-run pack. The tracked `pre-push` hook runs this. Directory checks run even without the Locus CLI.

## CI gates

Run `npm run hooks:install` after cloning. Check that
`git config --get core.hooksPath` prints `.githooks` and both hooks are executable.
Install Gitleaks and ripgrep on the development machine.

| Trigger                                                     | Checks                                                                                                                                               |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local commit                                                | Block direct commits to `dev` and `main`, format staged files, check whitespace and secrets, run TypeScript                                          |
| Local push                                                  | Block direct pushes to either base branch and run `npm run check:push`                                                                               |
| PR to `dev` or push to `dev`                                | Install locked dependencies without scripts, run `check:fast` and `check:release`, enforce branch policy and topology on PRs                         |
| PR to `main`, push to `main`, manual CI or stable candidate | Run the complete checks, production audit, Pi host check, archive validation and clean consumer installs. Enforce release policy and topology on PRs |

Automatic dev checks do not attest that local hooks ran. For a change made
without hooks, run the full local checks or dispatch the full CI workflow
on the exact branch before merging.

### Release candidate and external consumer

`ci.yml` uses `release-candidate.mjs pack <directory>` to create a real `.tgz`
with `npm pack --ignore-scripts`, then records the npm integrity and a SHA-256
digest in `candidate.json`. `verify` checks both digests and the package
identity inside the tarball. The candidate directory is outside the checkout.

`release-consumer-smoke.mjs <directory>` installs that same tarball and the
repository's exact Pi development baseline in a new temporary project without
relaxing peer dependencies. Separate child processes load the full package,
Workflows-only without skills, and Workflows-only with bundled skills through
Pi's real resource loader.
The install receives an isolated home and npm config, with credential-like
environment variables removed. No link to the source checkout is used.

### Manual npm releases

Only an explicit dispatch of `publish.yml` on `main` can publish directly.
Configure [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/)
for this repository and workflow with the `npm-production` environment
restricted to the `main` branch. Pushes, merges and tags run no publication.

#### Preview from dev

Prepare an unused `X.Y.Z-next.N` in `package.json` and the lockfile with a
matching dated entry in `CHANGELOG.md`. Verify the commit, run the full local
checks and test the packed candidate before dispatch. Record the current
`latest` version. Keep both branches and npm tags fixed during publication.

```bash
# Run from the tested dev checkout. Publication is public and irreversible.
dev_sha=$(git rev-parse HEAD)
version=$(node -p 'require("./package.json").version')
git fetch origin dev &&
  test "$dev_sha" = "$(git rev-parse origin/dev)" &&
  gh workflow run publish.yml --repo locus-forge/locus-pi --ref main \
    -f channel=next -f version="$version" -f dev_sha="$dev_sha"
```

A read-only job runs the full checks, production audit and clean consumer
installs against the pinned dev commit. It discards the test archive. A fresh
runner then packs the same commit with tooling from `main` for independent
verification before publication. Check the source commit in the run
and compare the public archive with the locally tested dev package.
Install with `npm install @locus-forge/locus-pi@next` in a clean project
and confirm `latest` still points to the recorded stable version.

#### Stable from main

```bash
# This publishes a public stable version as latest. A version cannot be reused.
# Match X.Y.Z, the dated changelog and the annotated vX.Y.Z tag to current main.
gh workflow run publish.yml --repo locus-forge/locus-pi --ref main -f version='<VERSION>'
```

Full CI builds and tests the stable candidate. Keep the release tag and
branch fixed during publication. The separate staging workflow accepts
only stable candidates.

#### Verification and recovery

Both channels verify the candidate in a read-only job. Only the isolated
publication job can request an OIDC token. It uses no checkout or package
hooks. It checks the target, registry and archive again before publishing
with provenance. The concurrency group serializes this workflow only.

The final job checks the registry version, dist-tags, archive integrity
and provenance metadata. Verify signatures with `npm audit signatures`
in a clean install. Confirm that provenance identifies the trusted workflow
run and its commit on `main`.

If any job fails, check the exact version, dist-tags and archive on npm
before retrying. npm can accept an upload several minutes before the file
becomes available. After an accepted upload, retry only the read-only
verification. Never send an accepted version again.

### Persistent commit status

Look for `locus-pi/ci` on the PR head commit. It links to the Actions run
even when a completed manual run drops out of the PR summary. The status
reports the result of `validate`. Only a successful validation reports success.

Pushes, manual runs and same-repository PRs use an isolated job with
`statuses: write` and no checkout. Fork PRs, Dependabot runs and npm staging
or release candidate runs skip that job. If the status is missing, check Actions
for the exact commit.

### check-extension-layers.ts

The steady-state ownership ledger for `extensions/_shared`. Every shared file is classified
into one of the six named layers, and the script mechanically enforces the
rules a reviewer cannot hold in their head across pull requests: no shared
module may import feature code, a layer may only import layers at or below its
own rank, `Symbol.for("locus-pi.…")` registries must match their declared
owning module, declared mutable module state must stay where declared, and
feature-internal modules are reachable from other features only through their
declared facade. The per-file ledger and the full rule list live in the
script's header comment — read it before moving shared modules, and update the
ledger in the same change instead of loosening a rule.

### check-workflow-source-shape.ts

Runs the standard source-shape validator over every workflow example the
package ships (or over explicit paths passed as arguments, which must then
declare the standard profile). Guards that shipped workflows keep passing the
same static checks user-authored workflows go through.

Pass `--mode orchestration-only` before explicit paths to enforce the narrower
workflow-authoring subset. The command reads source text and never imports or
runs the target.

### checks/topology.mjs

Run `npm run check:topology` to check the working tree. The file count limit
applies even if the base commit already contains too many files. Pull requests
check the merge result. File length uses the merge base with `origin/dev`
locally and the event base in CI. Set `LOCUS_TOPOLOGY_BASE` for a stacked branch.

Keep at most seven nonempty, non-Markdown files directly in a directory.
Subdirectories have their own counts. The repository root, symlinks and
excluded paths do not count. The published `post-code-review` example keeps
eight workflow entrypoints and their diagram together for folder copying.
Deletions and visible untracked files both affect the count.

With Locus installed, the command also runs `locus topology check --base <ref>`.
It catches growth beyond 500 physical lines and respects the owned line
exceptions in `.locus-topology.toml`. Stage both sides of a rename before
checking a large file. Use `locus topology scan` for the full inventory,
including unchanged debt. A missing CLI only skips the line check.

### checks/markdown-links.ts

Resolves every relative link and heading anchor in tracked repository Markdown.
`http(s)` links are deliberately out of scope because checking them needs the
network. The same parser is shared with
`tests/integration/package-boundary.test.ts`, which applies the same rule to a
real `npm pack` result. `tests/integration/checks/markdown-links.test.ts` proves the
gate rejects a broken link and a broken anchor.

### pi-host/check.mjs

Verifies the Pi development baseline is coherent: the four
`@earendil-works/pi-*` packages are installed at one identical version, that
version matches the exact devDependency pins and sits at or above the
peerDependencies floor, and the `pi` binary (local install, or `PI_BIN`)
reports the same version as the installed SDK. Extensions are loaded by the
user's Pi installation at runtime, so a CLI/SDK skew would invalidate local
test evidence.

### checks/pull-request-policy.ts

Enforces branch and release policy on pull requests, reading the `GITHUB_*`
environment CI provides. Pull requests into `dev` must come from a task
branch; they do not require a `CHANGELOG.md` entry. Pull requests into `main`
must come from `dev`, bump the package version, and carry a dated changelog
heading. No other target branch is accepted.

### checks/release-metadata.ts

Verifies the package version is valid semver, `CHANGELOG.md` has a dated
`## [x.y.z] - YYYY-MM-DD` heading for it, and — on tag builds — the git tag
matches `v<version>`. The changelog-heading check is shared with the
pull-request policy script.

### extension-manifest-sources.ts

The one resolver of the active extension manifest set — exactly the manifests
`package.json#pi.extensions` declares. `check-extension-manifests.ts` and
`build-public-catalogs.ts` both read it, so the validating gate and the
generator can never disagree about which files are in the set. It classifies
each entry instead of throwing, because the checker reports every finding
while the generator must stop at the first unreadable file.

## Build

### build-public-catalogs.ts

Two enumerable public sets — the extensions `package.json#pi.extensions`
activates and the workflow names `examples/workflows/` resolves —
were transcribed by hand into two documentation pages and two contract
tests, and each copy could drift on its own. This script resolves both from
the readers that own them (`extension-manifest-sources.ts`, and the packaged
workflow discovery the registry itself uses) and writes them once, into
`dist/public-catalogs.json` and into the fenced `<!-- locus:…:start -->`
regions of `docs/extensions.md` and `examples/workflows/README.md`.

`npm run build:catalogs` writes; `npm run check:generated` re-renders into
memory and fails on any committed byte that differs, naming the write command.
The output is formatted with the repository Prettier config, so a regenerated
table cannot be correct and still fail `format:check`. It never imports a
workflow module: names come from the same directory scan the registry uses,
and each purpose line from a bounded static parse of the source text.

The catalog artifact is committed: contract tests read it, so a fresh clone
must have it before anything is built.

## Repository hygiene

### checks/repository.ts

Uses Git as the repository inventory. It scans tracked files and visible
untracked files, while respecting `.gitignore`. The check rejects forbidden
internal paths, symlinks, absolute workstation paths, private keys, and npm
authentication data.

## Maintenance

### pi-host/sync.mjs

The maintenance counterpart to `pi-host/check.mjs`: reads the version
of the resolved `pi` binary, refuses versions below the peer floor, installs
all four Pi packages at exactly that version with `--save-dev --save-exact`,
and re-runs the check. Use it to move the Pi development baseline in one
step, then run `npm run check` before committing `package.json` and
`package-lock.json`.
