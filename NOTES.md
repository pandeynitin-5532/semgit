# SemGit Notes

## Phase 1: Core

- Repository metadata lives in `.semgit/`; the `HEAD` file points to the
  initial `main` branch reference.
- Blobs, trees, and commits use SHA-256 IDs computed over a type/length header
  and payload, then are stored with zlib compression.
- The JSON index maps repository-relative file paths to blob IDs and modes.
- `add` stages regular files and tracked deletions. `status` compares the
  index, current commit tree, and working files. `log` follows parent commits.
- `.semgitignore` controls discovery of untracked files during `add` and
  `status`. Already tracked files remain visible regardless of ignore rules.
- File content is hashed and compressed on disk; object IDs are deterministic
  for equal type and content. Commit timestamps are metadata and therefore
  distinct commits may have different IDs.
- `add` and status walk the selected working-tree paths (O(number of files and
  bytes read)); index lookup is hash-map based. Tree creation and log traversal
  are O(number of staged entries) and O(number of commits), respectively.

## Phase 2: History

- Branches and lightweight tags are files under `.semgit/refs/heads/` and
  `.semgit/refs/tags/`; `HEAD` either points to a branch or stores a detached
  commit ID.
- `switch` and branch-style `checkout` require staged and tracked working-tree
  changes to be clean. They preserve unrelated untracked files and block an
  update that would overwrite one. Commit/tag checkout detaches `HEAD`.
- Reset defaults to `mixed`; `soft` moves only the current ref, `mixed` also
  restores the index, and `hard` also updates tracked working files and removes
  staged additions while protecting unrelated untracked files.
- Commits continue to use their existing `parent` field. DAG traversal also
  accepts a `parents` array, so it can find ancestors in merge commits created
  by a later phase.
- Branch/tag lookup and ref listing are proportional to the reference paths;
  switching/checkout/reset walk the affected files and bytes. `merge-base`
  traverses each reachable commit and parent edge in O(commits + edges), then
  ranks common ancestors by distance from both inputs.

## Phase 3: Diff and merge

- `src/diff.js` implements Myers' shortest edit script over preserved text
  lines. The diff CLI compares either the index to the working tree or the
  current commit to the index.
- `src/merge.js` converts edit scripts into base-relative hunks. Disjoint
  changes are combined; overlapping changes are written with explicit
  `<<<<<<<`, `=======`, and `>>>>>>>` markers. Identical edits are deduplicated.
- A fast-forward updates the current ref and index after checking overwrite
  safety. A clean three-way merge creates a commit with both parent IDs.
  Conflicts are recorded in `.semgit/MERGE_STATE`; users resolve, stage, then
  commit. Unresolved markers block the merge commit. `merge --abort` restores
  the original committed tree and index.
- A binary file changed on both sides is rejected before the worktree is
  updated; SemGit does not attempt to decode or combine binary data.
- Myers diff runs in O((N + M)D) time for N/M input lines and edit distance D;
  its trace uses O(D²) space. Three-way hunk matching currently checks pairs
  of edits (O(H²) for H hunks), then renders the combined lines. Repository
  tree updates are proportional to affected files and bytes.

Phase 3 does not implement semantic JavaScript merge, benchmark proof, or
stretch features.

## Phase 4: Semantic JavaScript merge

- `src/semantic-merge.js` parses JavaScript with `@babel/parser` 7.x and
  identifies named top-level function/class declarations, function-valued
  variables, and imports by module source.
- Independent declaration edits are selected by stable name, not line
  position. Statement order is reconciled separately, so a moved function can
  retain its new position while another branch's edit to a different function
  is applied.
- Imports from the same source merge by imported binding. Conflicting binding
  edits, ambiguous source replacements, modified non-function statements,
  parse errors, and unsupported constructs return to the tested line merge.
  Comments inside declarations travel with those declarations; comments in
  ambiguous top-level gaps trigger the fallback rather than being dropped.
- The merged JavaScript is parsed again before semantic output is accepted.
  Binary files still fail explicitly when both branches change them.
- Parsing is O(source bytes). Reconciliation and ordering currently take
  O(U² + I²) in the worst case for U top-level units and I import specifiers;
  this favors conservative, easy-to-audit merging over a more complex planner.

## Phase 5: Benchmark proof

- `benchmark/merge-benchmark.js` constructs paired temporary repositories for
  SemGit and real Git and runs 32 deterministic divergent-branch merges:
  8 disjoint text-line edits, 8 independent same-line function edits, 8
  same-function conflicts, and 8 independent import-specifier edits.
- Expected clean outputs/conflicts are fixed by the fixtures. Git's result is
  reported for comparison, not treated as the only oracle: a line-based Git
  conflict can be a valid conservative result when the semantic fixture is
  independently mergeable.
- Latest measured run: SemGit matched 32/32 fixture outcomes (24 clean, 8
  conflicts, 0 false merges, 0 avoidable conflicts). Git produced 8 clean
  merges and 24 conflicts; 16 conflicts were on fixture cases expected to
  merge cleanly semantically. The runner names each differing case.
- Run `npm run benchmark` to reproduce the measurements. Each repository is
  created under a unique project-local temporary directory and removed after
  the case.

Phase 5 does not implement stretch features.

## Phase 6: Selected local history tools

- Cherry-pick reuses the same base-relative tree merger as branch merge, using
  the source commit's first parent as the base and the current `HEAD` as ours.
  A successful pick creates a new ordinary one-parent commit; merge commits are
  rejected because a mainline parent-selection option is not implemented.
  Conflicts are stored in `.semgit/CHERRY_PICK_STATE`, can be staged and
  committed after resolution, and can be restored with `cherry-pick --abort`.
  Pending operations block reset so their recovery state cannot be invalidated.
- Tree comparison is O(F) across the union of paths, in addition to the
  existing text/semantic merge work for changed files. Commit and tree writes
  are proportional to the staged file set and bytes.
- Blame reads the committed file at `HEAD`, then walks its first-parent chain.
  At each commit it runs Myers diff between that version and its first parent
  and assigns newly introduced lines to that commit. It ignores working-copy
  edits, does not detect renames, rejects binary content in the file history,
  and may make a best line-match choice for repeated identical lines. For C
  commits and per-commit line counts N_i/M_i with edit distance D_i, time is
  O(sum(tree reconstruction_i + (N_i + M_i)D_i)); the current implementation
  reconstructs file maps while traversing history. Output and pending line
  mappings use O(current file lines + C) additional memory.
- `commitGraph` walks every commit reachable from branch, tag, or detached-HEAD
  refs, preserving all parent edges and annotating ref labels. A topological
  ordering puts children before parents. Traversal and ordering take O(V + E)
  time plus sorting the initial heads; the graph data uses O(V + E) memory.
  The viewer is a Node HTTP server bound by the CLI to `127.0.0.1`; its static
  UI renders commit-controlled values with `textContent`, and its endpoint
  returns JSON only.
- Phase 6 tests cover clean and conflicting cherry-picks, resolution, abort,
  empty picks, merge-commit rejection, dirty/untracked overwrite protection,
  blame edits/additions/deletions/repeated lines/merge first-parent behavior,
  binary/missing-file rejection, graph DAG refs, safe UI rendering, HTTP
  errors, and the graph CLI startup.
- Final validation: `npm test` passed 52/52 tests. `npm run benchmark` again
  matched all 32 fixture expectations: 24 clean merges, 8 conflicts, no false
  merges, and no avoidable conflicts. Real Git had 8 clean merges and 24
  conflicts, including 16 conflicts on fixtures expected to merge semantically.

The remaining stretch items—stash, local clone/push/pull, garbage collection,
and optional AI conflict suggestions—are outside the selected Phase 6 scope.
