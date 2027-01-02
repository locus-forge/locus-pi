# Structural editing for Pi

Find and rewrite JavaScript, TypeScript, JSX, TSX and Python code by syntax.
This optional extension works independently of the core locus-pi package.
It requires Node.js 22.19.0 or later and Pi 1.3.0 or later.

## Install

From a locus-pi checkout, run these commands at the repository root.

```bash
npm ci --ignore-scripts
pi install ./packages/ast-structural-edit
pi list
```

Once published, you can install the package directly.

```bash
pi install npm:@locus-forge/locus-pi-ast-edit
```

Use one installation source. If you previously loaded the bundled extension,
upgrade core and remove its old entry from any extension filters first.
Start a fresh Pi session after installation.

## Preview and apply

1. Search with `ast_grep`. For example, use `greet($A)` to find calls with one argument.
2. Pass `[{"pat":"greet($A)","out":"hello($A)"}]` as `ops` to `ast_edit` with the same `paths`. It returns a preview ID and replacement counts without writing files. Captures are substituted once.
3. Call `resolve` with a `reason` and an `action` of `apply` or `discard`. Set `extra.previewId` to select a preview. By default the tool selects the newest pending preview for this project.

Apply requests write approval from Pi. It checks all source bytes before staging any
changes. If a file has changed, create a fresh preview. Each rename is atomic.
On a failure or cancellation, the tool attempts to restore the original bytes and
modes of files already replaced. Other programs can see intermediate changes.
A process crash or a failed restore can leave a partial batch.

## Limits

- Paths stay under the project root. The tools exclude symbolic links and `.git` directories, and skip non-UTF-8 files, files containing NUL bytes and files larger than 2 MiB.
- Directory searches skip `node_modules` and `dist`. Globs select the directory tree before the first wildcard. Search stops at 500 files or 500 matches. Preview processes up to 200 files.
- The in-memory cache retains at most 32 previews and 32 MiB of source and replacement text. It evicts the least recently used previews first. Restarting Pi clears the cache.
