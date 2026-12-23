# SemGit

SemGit is a small version control system written in JavaScript. It is being
built in phases; this release implements the core and local history operations
using Node.js built-ins only. It does not invoke Git or use a Git library.

## Requirements

- Node.js 18 or newer

## Commands

Run commands in the directory you want SemGit to manage:

```text
node C:\path\to\SemGit\bin\semgit.js init
node C:\path\to\SemGit\bin\semgit.js add .
node C:\path\to\SemGit\bin\semgit.js commit -m "describe the change"
node C:\path\to\SemGit\bin\semgit.js status
node C:\path\to\SemGit\bin\semgit.js log
node C:\path\to\SemGit\bin\semgit.js diff [--staged] [path...]
node C:\path\to\SemGit\bin\semgit.js branch [name]
node C:\path\to\SemGit\bin\semgit.js switch <branch>
node C:\path\to\SemGit\bin\semgit.js checkout <branch|commit|tag>
node C:\path\to\SemGit\bin\semgit.js tag [name [commit|branch|tag]]
node C:\path\to\SemGit\bin\semgit.js reset [--soft|--mixed|--hard] [commit|tag|branch]
node C:\path\to\SemGit\bin\semgit.js merge-base <commit|branch|tag> <commit|branch|tag>
node C:\path\to\SemGit\bin\semgit.js merge <branch|commit|tag>
node C:\path\to\SemGit\bin\semgit.js merge --abort
```

The CLI can also be installed locally with `npm link` if desired. The
repository data is stored in `.semgit/`. `.semgitignore` supports blank lines,
`#` comments, `*`, `?`, `**`, directory suffixes, and `!` negation.
Symbolic links are not supported in this phase.

Branches and tags are local references to commits; tags are lightweight and
cannot be overwritten. `checkout` accepts a branch or checks out a commit/tag
with a detached `HEAD`. `switch` accepts an existing branch. Switching or
checking out refuses to discard staged or unstaged changes and refuses to
overwrite untracked files. `reset` defaults to `--mixed`: `--soft` moves the
current branch/HEAD without changing the index, `--mixed` also resets the
index, and `--hard` resets the working files as well (but protects unrelated
untracked files). `merge-base` returns the nearest shared ancestor or reports
that none exists.

`diff` uses a Myers shortest-edit-script algorithm to compare the working tree
with the index; `diff --staged` compares the index with the current commit.
`merge` fast-forwards when possible and otherwise performs a line-based
three-way merge from the nearest common ancestor. Clean three-way merges are
committed with both parents. Overlapping edits leave conflict markers in the
working file; resolve them, stage the result with `add`, then use `commit`.
`merge --abort` restores the pre-merge tree and index. Binary files that need
both-side merging are rejected without changing the working tree.

For `.js`, `.jsx`, `.mjs`, and `.cjs` files, SemGit first uses Babel's parser
to merge named top-level functions, classes, and import specifiers by identity.
This handles independent edits in same-line declarations and moved functions.
If the syntax or edits are ambiguous, it falls back to the line-based merge.
The parser dependency is `@babel/parser` 7.x, compatible with the project's
Node.js 18 minimum.

## Benchmark

Run `npm run benchmark` to compare SemGit and Git across 32 deterministic
temporary-repository cases. The benchmark's expected outcomes are defined by
the case fixtures; Git is a comparison point, not the sole oracle, because
line-based Git is expected to conflict on some independent same-line
JavaScript edits.

Latest run: SemGit matched all 32 fixture expectations: 24 clean merges, 8
conflicts, 0 false merges, and 0 avoidable conflicts. Git produced 8 clean
merges and 24 conflicts; 16 of those conflicts were on fixtures expected to
merge cleanly at the semantic level. The runner prints those differing cases
individually. These results describe only this fixed case set, not general
merge accuracy.

## Current scope

The project has completed Phases 1–4 (core, local history, line-based
diff/merge, conservative semantic JavaScript merge, and a 32-case benchmark).
Stretch features are not implemented yet.

## Tests

```text
npm test
```

Tests create and clean up their own temporary repositories inside this project.
