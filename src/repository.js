'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { isIgnored, readIgnoreRules } = require('./ignore');
const { hashObject, readObject, writeObject } = require('./objects');
const { myersDiff, splitLines } = require('./diff');
const { mergeText } = require('./merge');
const { semanticMerge } = require('./semantic-merge');

const METADATA_DIR = '.semgit';
const INDEX_FILE = 'index';
const MERGE_STATE_FILE = 'MERGE_STATE';
const CHERRY_PICK_STATE_FILE = 'CHERRY_PICK_STATE';

function repositoryPath(root) {
  return path.join(path.resolve(root), METADATA_DIR);
}

function requireRepository(root) {
  const repoPath = repositoryPath(root);
  if (!fs.existsSync(path.join(repoPath, 'HEAD'))) {
    throw new Error('Not a SemGit repository (run "semgit init" first)');
  }
  return repoPath;
}

function init(root) {
  const absoluteRoot = path.resolve(root);
  const repoPath = repositoryPath(absoluteRoot);
  if (fs.existsSync(repoPath)) {
    throw new Error(`SemGit repository already exists: ${repoPath}`);
  }
  fs.mkdirSync(path.join(repoPath, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, 'refs', 'heads'), { recursive: true });
  fs.mkdirSync(path.join(repoPath, 'refs', 'tags'), { recursive: true });
  fs.writeFileSync(path.join(repoPath, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(repoPath, INDEX_FILE), '[]\n', 'utf8');
  return repoPath;
}

function loadIndex(repoPath) {
  const indexPath = path.join(repoPath, INDEX_FILE);
  const entries = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  if (!Array.isArray(entries)) {
    throw new Error('Corrupt index: expected an array');
  }
  return new Map(entries.map((entry) => [entry.path, { hash: entry.hash, mode: entry.mode }]));
}

function saveIndex(repoPath, index) {
  const entries = [...index.entries()]
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([entryPath, entry]) => ({ path: entryPath, hash: entry.hash, mode: entry.mode }));
  const indexPath = path.join(repoPath, INDEX_FILE);
  const temporaryPath = `${indexPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporaryPath, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  fs.renameSync(temporaryPath, indexPath);
}

function currentHead(repoPath) {
  const head = fs.readFileSync(path.join(repoPath, 'HEAD'), 'utf8').trim();
  if (head.startsWith('ref: ')) {
    const refName = head.slice(5);
    const branchName = refName.slice('refs/heads/'.length);
    if (!refName.startsWith('refs/heads/') || !isValidRefName(branchName)) {
      throw new Error(`Invalid HEAD reference: ${refName}`);
    }
    const refPath = path.join(repoPath, ...refName.split('/'));
    if (!fs.existsSync(refPath)) {
      return null;
    }
    return fs.readFileSync(refPath, 'utf8').trim() || null;
  }
  return head || null;
}

function readCommit(repoPath, hash) {
  const object = readObject(repoPath, hash);
  if (object.type !== 'commit') {
    throw new Error(`Expected a commit object: ${hash}`);
  }
  return JSON.parse(object.content.toString('utf8'));
}

function mergeStatePath(repoPath) {
  return path.join(repoPath, MERGE_STATE_FILE);
}

function readMergeState(repoPath) {
  const filePath = mergeStatePath(repoPath);
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
}

function writeMergeState(repoPath, state) {
  fs.writeFileSync(mergeStatePath(repoPath), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function cherryPickStatePath(repoPath) {
  return path.join(repoPath, CHERRY_PICK_STATE_FILE);
}

function readCherryPickState(repoPath) {
  const filePath = cherryPickStatePath(repoPath);
  return fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, 'utf8')) : null;
}

function writeCherryPickState(repoPath, state) {
  fs.writeFileSync(cherryPickStatePath(repoPath), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function updatePendingConflicts(root, repoPath, selected) {
  const absoluteRoot = path.resolve(root);
  const pending = [
    { state: readMergeState(repoPath), write: writeMergeState },
    { state: readCherryPickState(repoPath), write: writeCherryPickState },
  ];
  for (const operation of pending) {
    if (!operation.state || !operation.state.conflicts.length) {
      continue;
    }
    operation.state.conflicts = operation.state.conflicts.filter((filePath) => {
      if (!selected.has(filePath)) {
        return true;
      }
      const absolute = path.join(absoluteRoot, filePath);
      if (!fs.existsSync(absolute)) {
        return false;
      }
      return containsConflictMarkers(fs.readFileSync(absolute, 'utf8'));
    });
    operation.write(repoPath, operation.state);
  }
}

function containsConflictMarkers(content) {
  return /^(<<<<<<< .+|=======|>>>>>>> .+)$/m.test(content);
}

function listRefs(refRoot, prefix = '') {
  if (!fs.existsSync(refRoot)) {
    return [];
  }
  const refs = [];
  for (const entry of fs.readdirSync(refRoot, { withFileTypes: true })) {
    const entryPath = path.join(refRoot, entry.name);
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      refs.push(...listRefs(entryPath, name));
    } else if (entry.isFile()) {
      refs.push(name);
    }
  }
  return refs;
}

function commitParents(commitData) {
  if (Array.isArray(commitData.parents)) {
    return commitData.parents.filter(Boolean);
  }
  return commitData.parent ? [commitData.parent] : [];
}

function isValidRefName(name) {
  return typeof name === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name)
    && !name.includes('..')
    && !name.includes('//')
    && !name.endsWith('/')
    && !name.endsWith('.')
    && !name.split('/').some((part) => part.startsWith('.'));
}

function resolveCommit(repoPath, target) {
  if (typeof target !== 'string' || !target) {
    throw new Error('A commit, branch, or tag name is required');
  }
  let hash = target;
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    if (!isValidRefName(target)) {
      throw new Error(`Invalid reference name: ${target}`);
    }
    const tagPath = path.join(repoPath, 'refs', 'tags', ...target.split('/'));
    const branchPath = path.join(repoPath, 'refs', 'heads', ...target.split('/'));
    if (fs.existsSync(tagPath)) {
      hash = fs.readFileSync(tagPath, 'utf8').trim();
    } else if (fs.existsSync(branchPath)) {
      hash = fs.readFileSync(branchPath, 'utf8').trim();
    } else {
      throw new Error(`Unknown commit, branch, or tag: ${target}`);
    }
  }
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error(`Reference does not point to a commit: ${target}`);
  }
  readCommit(repoPath, hash);
  return hash;
}

function treeFiles(repoPath, commitHash) {
  return flattenTree(repoPath, readCommit(repoPath, commitHash).tree, '', new Map());
}

function flattenTree(repoPath, treeHash, prefix, files) {
  const object = readObject(repoPath, treeHash);
  if (object.type !== 'tree') {
    throw new Error(`Expected a tree object: ${treeHash}`);
  }
  const entries = JSON.parse(object.content.toString('utf8'));
  for (const entry of entries) {
    const entryPath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.type === 'tree') {
      flattenTree(repoPath, entry.hash, entryPath, files);
    } else if (entry.type === 'blob') {
      files.set(entryPath, { hash: entry.hash, mode: entry.mode });
    } else {
      throw new Error(`Invalid tree entry type: ${entry.type}`);
    }
  }
  return files;
}

function headFiles(repoPath) {
  const hash = currentHead(repoPath);
  if (!hash) {
    return new Map();
  }
  return flattenTree(repoPath, readCommit(repoPath, hash).tree, '', new Map());
}

function toRepositoryRelative(root, absolutePath) {
  const relative = path.relative(root, absolutePath);
  if (!relative || relative === '.') {
    return '';
  }
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Path is outside the repository: ${absolutePath}`);
  }
  const normalized = relative.split(path.sep).join('/');
  if (normalized === METADATA_DIR || normalized.startsWith(`${METADATA_DIR}/`)) {
    throw new Error(`${METADATA_DIR} is internal repository data`);
  }
  return normalized;
}

function selectedPaths(root, requestedPath, rules) {
  const absolutePath = path.resolve(root, requestedPath);
  const relative = toRepositoryRelative(root, absolutePath);
  if (!relative) {
    return walkFiles(root, '', rules);
  }
  if (!fs.existsSync(absolutePath)) {
    return [relative];
  }
  const stat = fs.lstatSync(absolutePath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Symbolic links are not supported: ${relative}`);
  }
  if (stat.isFile()) {
    return [relative];
  }
  if (!stat.isDirectory()) {
    throw new Error(`Unsupported file type: ${relative}`);
  }
  return walkFiles(root, relative, rules);
}

function walkFiles(root, relativeDirectory, rules) {
  const absoluteDirectory = path.join(root, relativeDirectory);
  const files = [];
  for (const entry of fs.readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relative = relativeDirectory
      ? `${relativeDirectory}/${entry.name}`
      : entry.name;
    if (relative === METADATA_DIR || relative.startsWith(`${METADATA_DIR}/`)) {
      continue;
    }
    const absolute = path.join(root, relative);
    if (entry.isSymbolicLink()) {
      continue;
    }
    if (entry.isDirectory()) {
      files.push(...walkFiles(root, relative, rules));
    } else if (entry.isFile() && !isIgnored(relative, false, rules)) {
      files.push(relative);
    }
  }
  return files;
}

function add(root, requestedPaths = ['.']) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const index = loadIndex(repoPath);
  const tracked = headFiles(repoPath);
  const rules = readIgnoreRules(absoluteRoot);
  const selected = new Set();
  for (const requestedPath of requestedPaths) {
    for (const relative of selectedPaths(absoluteRoot, requestedPath, rules)) {
      selected.add(relative);
    }
  }

  for (const [trackedPath] of index) {
    if ([...requestedPaths].some((requestedPath) => {
      const absolute = path.resolve(absoluteRoot, requestedPath);
      const relative = toRepositoryRelative(absoluteRoot, absolute);
      return !relative || trackedPath === relative || trackedPath.startsWith(`${relative}/`);
    }) && !fs.existsSync(path.join(absoluteRoot, trackedPath))) {
      selected.add(trackedPath);
    }
  }
  for (const [trackedPath] of tracked) {
    if ([...requestedPaths].some((requestedPath) => {
      const absolute = path.resolve(absoluteRoot, requestedPath);
      const relative = toRepositoryRelative(absoluteRoot, absolute);
      return !relative || trackedPath === relative || trackedPath.startsWith(`${relative}/`);
    }) && !fs.existsSync(path.join(absoluteRoot, trackedPath))) {
      selected.add(trackedPath);
    }
  }

  for (const relative of selected) {
    const absolute = path.join(absoluteRoot, relative);
    if (!fs.existsSync(absolute)) {
      if (!index.has(relative) && !tracked.has(relative)) {
        throw new Error(`Path does not exist: ${relative}`);
      }
      index.delete(relative);
      continue;
    }
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Expected a regular file: ${relative}`);
    }
    const content = fs.readFileSync(absolute);
    index.set(relative, {
      hash: writeObject(repoPath, 'blob', content),
      mode: '100644',
    });
  }
  saveIndex(repoPath, index);
  updatePendingConflicts(absoluteRoot, repoPath, selected);
  return selected.size;
}

function createTree(repoPath, index) {
  const root = { entries: new Map() };
  for (const [filePath, file] of index) {
    const parts = filePath.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      if (!node.entries.has(part)) {
        node.entries.set(part, { type: 'tree', entries: new Map() });
      }
      node = node.entries.get(part);
      if (node.type !== 'tree') {
        throw new Error(`File and directory path conflict: ${filePath}`);
      }
    }
    const name = parts[parts.length - 1];
    if (node.entries.has(name)) {
      throw new Error(`File and directory path conflict: ${filePath}`);
    }
    node.entries.set(name, { type: 'blob', hash: file.hash, mode: file.mode });
  }

  function writeTree(node) {
    const entries = [...node.entries.entries()]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([name, entry]) => {
        if (entry.type === 'tree') {
          return { name, type: 'tree', mode: '40000', hash: writeTree(entry) };
        }
        return { name, type: 'blob', mode: entry.mode, hash: entry.hash };
      });
    return writeObject(repoPath, 'tree', JSON.stringify(entries));
  }

  return writeTree(root);
}

function commit(root, message) {
  if (typeof message !== 'string' || !message.trim()) {
    throw new Error('Commit message must not be empty');
  }
  const repoPath = requireRepository(root);
  const index = loadIndex(repoPath);
  const previous = currentHead(repoPath);
  const mergeState = readMergeState(repoPath);
  const cherryState = readCherryPickState(repoPath);
  if (mergeState && cherryState) {
    throw new Error('Repository has conflicting merge operation state');
  }
  const pendingState = mergeState || cherryState;
  if (pendingState) {
    const expectedHead = mergeState ? mergeState.ours : cherryState.originalHead;
    if (previous !== expectedHead) {
      throw new Error(mergeState
        ? 'Merge state does not match HEAD; use "semgit merge --abort"'
        : 'Cherry-pick state does not match HEAD; use "semgit cherry-pick --abort"');
    }
    if (pendingState.conflicts.length) {
      throw new Error(`Unresolved merge conflicts: ${pendingState.conflicts.join(', ')}`);
    }
    if (status(root).unstaged.length) {
      throw new Error('Stage all operation resolutions before committing');
    }
  }
  const before = headFiles(repoPath);
  const unchanged = index.size === before.size
    && [...index].every(([filePath, file]) => before.get(filePath)?.hash === file.hash);
  if (unchanged && !pendingState) {
    throw new Error('Nothing to commit');
  }
  const tree = createTree(repoPath, index);
  const author = process.env.SEMGIT_AUTHOR || process.env.USERNAME || 'SemGit User';
  const commitData = {
    tree,
    parent: previous,
    author,
    timestamp: new Date().toISOString(),
    message: message.trim(),
  };
  if (mergeState) {
    commitData.parents = [previous, mergeState.theirs];
  }
  const hash = writeObject(repoPath, 'commit', JSON.stringify(commitData));
  const head = fs.readFileSync(path.join(repoPath, 'HEAD'), 'utf8').trim();
  if (head.startsWith('ref: ')) {
    const refName = head.slice(5);
    if (!refName.startsWith('refs/heads/')) {
      throw new Error(`Invalid HEAD reference: ${refName}`);
    }
    const refPath = path.join(repoPath, ...refName.split('/'));
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    fs.writeFileSync(refPath, `${hash}\n`, 'utf8');
  } else {
    fs.writeFileSync(path.join(repoPath, 'HEAD'), `${hash}\n`, 'utf8');
  }
  if (pendingState) {
    if (mergeState) {
      fs.unlinkSync(mergeStatePath(repoPath));
    } else {
      fs.unlinkSync(cherryPickStatePath(repoPath));
    }
  }
  return hash;
}

function status(root) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const index = loadIndex(repoPath);
  const tracked = headFiles(repoPath);
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const allPaths = new Set([...index.keys(), ...tracked.keys()]);

  for (const filePath of allPaths) {
    const headEntry = tracked.get(filePath);
    const indexEntry = index.get(filePath);
    if (!headEntry && indexEntry) {
      staged.push({ path: filePath, status: 'added' });
    } else if (headEntry && !indexEntry) {
      staged.push({ path: filePath, status: 'deleted' });
    } else if (headEntry && indexEntry && headEntry.hash !== indexEntry.hash) {
      staged.push({ path: filePath, status: 'modified' });
    }

    if (!indexEntry) {
      continue;
    }
    const absolute = path.join(absoluteRoot, filePath);
    if (!fs.existsSync(absolute)) {
      unstaged.push({ path: filePath, status: 'deleted' });
    } else {
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        unstaged.push({ path: filePath, status: 'modified' });
      } else {
        const workingHash = hashObject('blob', fs.readFileSync(absolute));
        if (workingHash !== indexEntry.hash) {
          unstaged.push({ path: filePath, status: 'modified' });
        }
      }
    }
  }

  const rules = readIgnoreRules(absoluteRoot);
  for (const filePath of walkFiles(absoluteRoot, '', rules)) {
    if (!index.has(filePath) && !tracked.has(filePath)) {
      untracked.push(filePath);
    }
  }
  staged.sort(comparePathStatus);
  unstaged.sort(comparePathStatus);
  untracked.sort();
  const result = { staged, unstaged, untracked };
  const mergeState = readMergeState(repoPath);
  const cherryState = readCherryPickState(repoPath);
  if (mergeState || cherryState) {
    const pending = mergeState || cherryState;
    result.conflicts = pending.conflicts.slice().sort();
    result.operation = mergeState ? 'merge' : 'cherry-pick';
  }
  return result;
}

function comparePathStatus(left, right) {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0;
}

function log(root) {
  const repoPath = requireRepository(root);
  const commits = [];
  let hash = currentHead(repoPath);
  while (hash) {
    const data = readCommit(repoPath, hash);
    commits.push({ hash, ...data });
    hash = commitParents(data)[0] || null;
  }
  return commits;
}

function commitGraph(root) {
  const repoPath = requireRepository(root);
  const refsByHash = new Map();
  const roots = [];
  for (const reference of branch(root)) {
    if (reference.hash) {
      roots.push(reference.hash);
      if (!refsByHash.has(reference.hash)) {
        refsByHash.set(reference.hash, []);
      }
      refsByHash.get(reference.hash).push(`branch: ${reference.name}`);
    }
  }
  for (const reference of tag(root)) {
    roots.push(reference.hash);
    if (!refsByHash.has(reference.hash)) {
      refsByHash.set(reference.hash, []);
    }
    refsByHash.get(reference.hash).push(`tag: ${reference.name}`);
  }
  const head = fs.readFileSync(path.join(repoPath, 'HEAD'), 'utf8').trim();
  if (!head.startsWith('ref: ') && head) {
    roots.push(head);
    if (!refsByHash.has(head)) {
      refsByHash.set(head, []);
    }
    refsByHash.get(head).push('HEAD');
  }

  const nodes = new Map();
  const visited = new Set();
  const queue = roots.slice();
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const hash = queue[cursor];
    if (visited.has(hash)) {
      continue;
    }
    visited.add(hash);
    const data = readCommit(repoPath, hash);
    const parents = commitParents(data);
    nodes.set(hash, {
      hash,
      parents,
      refs: refsByHash.get(hash) || [],
      author: data.author,
      timestamp: data.timestamp,
      message: data.message,
    });
    queue.push(...parents);
  }
  const childCounts = new Map([...nodes.keys()].map((hash) => [hash, 0]));
  for (const node of nodes.values()) {
    for (const parent of node.parents) {
      childCounts.set(parent, childCounts.get(parent) + 1);
    }
  }
  const compareCommits = (left, right) => (
    right.timestamp.localeCompare(left.timestamp) || left.hash.localeCompare(right.hash)
  );
  const ready = [...nodes.values()]
    .filter((node) => childCounts.get(node.hash) === 0)
    .sort(compareCommits);
  const ordered = [];
  for (let cursor = 0; cursor < ready.length; cursor += 1) {
    const node = ready[cursor];
    ordered.push(node);
    for (const parent of node.parents) {
      childCounts.set(parent, childCounts.get(parent) - 1);
      if (childCounts.get(parent) === 0) {
        ready.push(nodes.get(parent));
      }
    }
  }
  return ordered;
}

function blame(root, requestedPath) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const filePath = toRepositoryRelative(
    absoluteRoot,
    path.resolve(absoluteRoot, requestedPath),
  );
  if (!filePath) {
    throw new Error('Blame requires a file path');
  }
  const headHash = currentHead(repoPath);
  if (!headHash) {
    throw new Error('Cannot blame before the current branch has a commit');
  }
  const headEntry = treeFiles(repoPath, headHash).get(filePath);
  if (!headEntry) {
    throw new Error(`File not found in current commit: ${filePath}`);
  }
  const headContent = objectContent(repoPath, headEntry);
  const headText = headContent.toString('utf8');
  if (headContent.includes(0) || !Buffer.from(headText, 'utf8').equals(headContent)) {
    throw new Error(`Cannot blame binary file: ${filePath}`);
  }
  const headLines = splitLines(headText);
  const origins = Array(headLines.length).fill(null);
  let pending = headLines.map((_, index) => [index]);
  let hash = headHash;
  const commitData = new Map();

  while (hash) {
    const data = readCommit(repoPath, hash);
    commitData.set(hash, data);
    const childEntry = treeFiles(repoPath, hash).get(filePath);
    const childContent = objectContent(repoPath, childEntry);
    const childText = childContent.toString('utf8');
    if (childContent.includes(0) || !Buffer.from(childText, 'utf8').equals(childContent)) {
      throw new Error(`Cannot blame binary file history: ${filePath}`);
    }
    const childLines = splitLines(childText);
    if (pending.length !== childLines.length) {
      throw new Error(`Inconsistent file history while blaming ${filePath}`);
    }

    const parentHash = commitParents(data)[0] || null;
    const parentEntry = parentHash ? treeFiles(repoPath, parentHash).get(filePath) : null;
    const parentContent = objectContent(repoPath, parentEntry);
    const parentText = parentContent.toString('utf8');
    if (parentContent.includes(0) || !Buffer.from(parentText, 'utf8').equals(parentContent)) {
      throw new Error(`Cannot blame binary file history: ${filePath}`);
    }
    const parentLines = splitLines(parentText);
    const parentPending = Array.from({ length: parentLines.length }, () => []);
    let parentIndex = 0;
    let childIndex = 0;
    for (const operation of myersDiff(parentLines, childLines)) {
      if (operation.type === 'equal') {
        parentPending[parentIndex] = pending[childIndex];
        parentIndex += 1;
        childIndex += 1;
      } else if (operation.type === 'delete') {
        parentIndex += 1;
      } else {
        for (const lineIndex of pending[childIndex]) {
          origins[lineIndex] = hash;
        }
        childIndex += 1;
      }
    }
    pending = parentPending;
    hash = parentHash;
  }

  return headLines.map((line, index) => {
    const origin = origins[index];
    if (!origin || !commitData.has(origin)) {
      throw new Error(`Could not attribute line ${index + 1} of ${filePath}`);
    }
    const metadata = commitData.get(origin);
    return {
      lineNumber: index + 1,
      line,
      hash: origin,
      author: metadata.author,
      timestamp: metadata.timestamp,
    };
  });
}

function objectContent(repoPath, entry) {
  if (!entry) {
    return Buffer.alloc(0);
  }
  const object = readObject(repoPath, entry.hash);
  if (object.type !== 'blob') {
    throw new Error(`Expected a blob object: ${entry.hash}`);
  }
  return object.content;
}

function sameEntry(left, right) {
  return left === undefined || right === undefined
    ? left === right
    : left.hash === right.hash;
}

function diff(root, options = {}) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const staged = Boolean(options.staged);
  const oldFiles = staged ? headFiles(repoPath) : loadIndex(repoPath);
  const newFiles = loadIndex(repoPath);
  const requested = (options.paths || [])
    .map((requestedPath) => toRepositoryRelative(absoluteRoot, path.resolve(absoluteRoot, requestedPath)));
  const paths = new Set([...oldFiles.keys(), ...newFiles.keys()]);
  const results = [];

  for (const filePath of [...paths].sort()) {
    if (requested.length && !requested.some((prefix) => (
      !prefix || filePath === prefix || filePath.startsWith(`${prefix}/`)
    ))) {
      continue;
    }
    const oldEntry = oldFiles.get(filePath);
    const newEntry = newFiles.get(filePath);
    const oldContent = objectContent(repoPath, oldEntry);
    let newContent;
    let newExists = Boolean(newEntry);
    if (staged) {
      newContent = objectContent(repoPath, newEntry);
    } else {
      const absolute = path.join(absoluteRoot, filePath);
      if (!pathExists(absolute)) {
        newContent = Buffer.alloc(0);
        newExists = false;
      } else {
        const stat = fs.lstatSync(absolute);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error(`Cannot diff unsupported file type: ${filePath}`);
        }
        newContent = fs.readFileSync(absolute);
      }
    }
    if (sameEntry(oldEntry, newEntry) && staged) {
      continue;
    }
    if (!staged && oldEntry && newExists && oldContent.equals(newContent)) {
      continue;
    }
    const oldText = oldContent.toString('utf8');
    const newText = newContent.toString('utf8');
    if (!Buffer.from(oldText, 'utf8').equals(oldContent)
      || !Buffer.from(newText, 'utf8').equals(newContent)) {
      throw new Error(`Cannot diff binary file: ${filePath}`);
    }
    results.push({
      path: filePath,
      oldText,
      newText,
      oldExists: Boolean(oldEntry),
      newExists,
      operations: myersDiff(splitLines(oldText), splitLines(newText)),
    });
  }
  return results;
}

function updateHead(repoPath, hash) {
  const headPath = path.join(repoPath, 'HEAD');
  const head = fs.readFileSync(headPath, 'utf8').trim();
  if (head.startsWith('ref: ')) {
    const refName = head.slice(5);
    const branchName = refName.slice('refs/heads/'.length);
    if (!refName.startsWith('refs/heads/') || !isValidRefName(branchName)) {
      throw new Error(`Invalid HEAD reference: ${refName}`);
    }
    fs.writeFileSync(path.join(repoPath, ...refName.split('/')), `${hash}\n`, 'utf8');
  } else {
    fs.writeFileSync(headPath, `${hash}\n`, 'utf8');
  }
}

function currentBranch(repoPath) {
  const head = fs.readFileSync(path.join(repoPath, 'HEAD'), 'utf8').trim();
  return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length) : null;
}

function mergeTrees(repoPath, baseFiles, oursFiles, theirsFiles, oursLabel, theirsLabel) {
  const mergedFiles = new Map();
  const conflicts = [];
  const paths = new Set([...baseFiles.keys(), ...oursFiles.keys(), ...theirsFiles.keys()]);

  for (const filePath of [...paths].sort()) {
    const baseEntry = baseFiles.get(filePath);
    const oursEntry = oursFiles.get(filePath);
    const theirsEntry = theirsFiles.get(filePath);
    if (sameEntry(oursEntry, theirsEntry)) {
      if (oursEntry) {
        mergedFiles.set(filePath, oursEntry);
      }
      continue;
    }
    if (sameEntry(oursEntry, baseEntry)) {
      if (theirsEntry) {
        mergedFiles.set(filePath, theirsEntry);
      }
      continue;
    }
    if (sameEntry(theirsEntry, baseEntry)) {
      if (oursEntry) {
        mergedFiles.set(filePath, oursEntry);
      }
      continue;
    }

    const baseContent = objectContent(repoPath, baseEntry);
    const oursContent = objectContent(repoPath, oursEntry);
    const theirsContent = objectContent(repoPath, theirsEntry);
    const textContents = [baseContent, oursContent, theirsContent];
    if (textContents.some((content) => content.includes(0)
      || !Buffer.from(content.toString('utf8'), 'utf8').equals(content))) {
      throw new Error(`Cannot automatically merge binary file: ${filePath}`);
    }
    const baseText = baseContent.toString('utf8');
    const oursText = oursContent.toString('utf8');
    const theirsText = theirsContent.toString('utf8');
    const isJavaScript = /\.(?:js|jsx|mjs|cjs)$/i.test(filePath);
    const semanticContent = isJavaScript
      ? semanticMerge(baseText, oursText, theirsText)
      : null;
    const result = semanticContent === null
      ? mergeText(baseText, oursText, theirsText, { ours: oursLabel, theirs: theirsLabel })
      : { content: semanticContent, conflicts: [] };
    const entry = {
      hash: writeObject(repoPath, 'blob', result.content),
      mode: oursEntry?.mode || theirsEntry?.mode || baseEntry?.mode || '100644',
    };
    mergedFiles.set(filePath, entry);
    if (result.conflicts.length) {
      conflicts.push(filePath);
    }
  }
  return { files: mergedFiles, conflicts };
}

function merge(root, targetName) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const oursHash = currentHead(repoPath);
  if (!oursHash) {
    throw new Error('Cannot merge before the current branch has a commit');
  }
  if (readMergeState(repoPath) || readCherryPickState(repoPath)) {
    throw new Error('Another merge or cherry-pick is already in progress');
  }
  const workingStatus = status(absoluteRoot);
  if (workingStatus.staged.length || workingStatus.unstaged.length) {
    throw new Error('Commit or discard tracked changes before merging');
  }
  const theirsHash = resolveCommit(repoPath, targetName);
  if (oursHash === theirsHash) {
    return { type: 'up-to-date', hash: oursHash };
  }

  const baseHash = mergeBase(absoluteRoot, oursHash, theirsHash);
  if (!baseHash) {
    throw new Error('Cannot merge histories with no common ancestor');
  }
  if (baseHash === oursHash) {
    const oursFiles = headFiles(repoPath);
    const theirsFiles = treeFiles(repoPath, theirsHash);
    updateWorktree(absoluteRoot, oursFiles, theirsFiles);
    saveIndex(repoPath, theirsFiles);
    updateHead(repoPath, theirsHash);
    return { type: 'fast-forward', hash: theirsHash };
  }
  if (baseHash === theirsHash) {
    return { type: 'up-to-date', hash: oursHash };
  }

  const baseFiles = treeFiles(repoPath, baseHash);
  const oursFiles = headFiles(repoPath);
  const theirsFiles = treeFiles(repoPath, theirsHash);
  const oursLabel = currentBranch(repoPath) || 'HEAD';
  const theirsLabel = targetName;
  const { files: mergedFiles, conflicts } = mergeTrees(
    repoPath,
    baseFiles,
    oursFiles,
    theirsFiles,
    oursLabel,
    theirsLabel,
  );

  updateWorktree(absoluteRoot, oursFiles, mergedFiles);
  saveIndex(repoPath, mergedFiles);
  writeMergeState(repoPath, {
    ours: oursHash,
    theirs: theirsHash,
    base: baseHash,
    conflicts,
  });
  if (conflicts.length) {
    return { type: 'conflict', conflicts, base: baseHash };
  }
  const hash = commit(absoluteRoot, `Merge ${targetName}`);
  return { type: 'merged', hash, base: baseHash };
}

function abortMerge(root) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const mergeState = readMergeState(repoPath);
  if (!mergeState) {
    throw new Error('No merge is in progress');
  }
  if (currentHead(repoPath) !== mergeState.ours) {
    throw new Error('HEAD changed during merge; refusing to abort');
  }
  restoreCommitTree(absoluteRoot, repoPath, mergeState.ours);
  fs.unlinkSync(mergeStatePath(repoPath));
  return mergeState.ours;
}

function identicalTrees(left, right) {
  return left.size === right.size
    && [...left].every(([filePath, entry]) => {
      const other = right.get(filePath);
      return other && entry.hash === other.hash && entry.mode === other.mode;
    });
}

function cherryPick(root, targetName) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const originalHead = currentHead(repoPath);
  if (!originalHead) {
    throw new Error('Cherry-pick requires a commit on the current branch');
  }
  if (readMergeState(repoPath) || readCherryPickState(repoPath)) {
    throw new Error('Another merge or cherry-pick is already in progress');
  }
  const workingStatus = status(absoluteRoot);
  if (workingStatus.staged.length || workingStatus.unstaged.length) {
    throw new Error('Commit or discard tracked changes before cherry-picking');
  }
  const sourceHash = resolveCommit(repoPath, targetName);
  const sourceCommit = readCommit(repoPath, sourceHash);
  const parents = commitParents(sourceCommit);
  if (parents.length > 1) {
    throw new Error('Cherry-picking merge commits is unsupported');
  }

  const baseFiles = parents.length ? treeFiles(repoPath, parents[0]) : new Map();
  const oursFiles = headFiles(repoPath);
  const theirsFiles = treeFiles(repoPath, sourceHash);
  const { files, conflicts } = mergeTrees(
    repoPath,
    baseFiles,
    oursFiles,
    theirsFiles,
    currentBranch(repoPath) || 'HEAD',
    `cherry-pick ${sourceHash.slice(0, 8)}`,
  );
  if (!conflicts.length && identicalTrees(oursFiles, files)) {
    return { type: 'empty', source: sourceHash };
  }

  updateWorktree(absoluteRoot, oursFiles, files);
  saveIndex(repoPath, files);
  writeCherryPickState(repoPath, {
    originalHead,
    source: sourceHash,
    conflicts,
  });
  if (conflicts.length) {
    return { type: 'conflict', conflicts, source: sourceHash };
  }
  const hash = commit(absoluteRoot, sourceCommit.message);
  return { type: 'cherry-picked', hash, source: sourceHash };
}

function restoreCommitTree(root, repoPath, hash) {
  const currentFiles = headFiles(repoPath);
  for (const [filePath, entry] of loadIndex(repoPath)) {
    if (!currentFiles.has(filePath)) {
      currentFiles.set(filePath, entry);
    }
  }
  const originalFiles = treeFiles(repoPath, hash);
  updateWorktree(root, currentFiles, originalFiles);
  saveIndex(repoPath, originalFiles);
}

function abortCherryPick(root) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  const cherryState = readCherryPickState(repoPath);
  if (!cherryState) {
    throw new Error('No cherry-pick is in progress');
  }
  if (currentHead(repoPath) !== cherryState.originalHead) {
    throw new Error('HEAD changed during cherry-pick; refusing to abort');
  }
  restoreCommitTree(absoluteRoot, repoPath, cherryState.originalHead);
  fs.unlinkSync(cherryPickStatePath(repoPath));
  return cherryState.originalHead;
}

function branch(root, name) {
  const repoPath = requireRepository(root);
  if (name === undefined) {
    const head = fs.readFileSync(path.join(repoPath, 'HEAD'), 'utf8').trim();
    const currentRef = head.startsWith('ref: ') ? head.slice(5) : null;
    return listRefs(path.join(repoPath, 'refs', 'heads'))
      .map((refName) => ({
        name: refName,
        current: `refs/heads/${refName}` === currentRef,
        hash: fs.readFileSync(path.join(repoPath, 'refs', 'heads', ...refName.split('/')), 'utf8').trim() || null,
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }
  if (!isValidRefName(name)) {
    throw new Error(`Invalid branch name: ${name}`);
  }
  const refPath = path.join(repoPath, 'refs', 'heads', ...name.split('/'));
  if (fs.existsSync(refPath)) {
    throw new Error(`Branch already exists: ${name}`);
  }
  const hash = currentHead(repoPath);
  fs.mkdirSync(path.dirname(refPath), { recursive: true });
  fs.writeFileSync(refPath, hash ? `${hash}\n` : '', 'utf8');
  return { name, hash };
}

function ensureCleanCheckout(root) {
  const result = status(root);
  if (result.staged.length || result.unstaged.length) {
    throw new Error('Cannot switch with staged or unstaged changes');
  }
  return result;
}

function pathExists(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function directoryContainsOnlyTrackedFiles(directory, relative, currentFiles) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });
  if (entries.length === 0) {
    return false;
  }
  for (const entry of entries) {
    const childRelative = `${relative}/${entry.name}`;
    if (entry.isSymbolicLink()) {
      return false;
    }
    if (entry.isDirectory()) {
      if (!directoryContainsOnlyTrackedFiles(path.join(directory, entry.name), childRelative, currentFiles)) {
        return false;
      }
    } else if (!entry.isFile() || !currentFiles.has(childRelative)) {
      return false;
    }
  }
  return true;
}

function preflightWorktreeUpdate(root, currentFiles, targetFiles) {
  for (const [filePath] of targetFiles) {
    let cursor = root;
    const parts = filePath.split('/');
    for (const part of parts.slice(0, -1)) {
      cursor = path.join(cursor, part);
      if (!pathExists(cursor)) {
        continue;
      }
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) {
        throw new Error(`Cannot update through symbolic link: ${filePath}`);
      }
      if (!stat.isDirectory() && !currentFiles.has(path.relative(root, cursor).split(path.sep).join('/'))) {
        throw new Error(`Untracked path would be overwritten: ${filePath}`);
      }
    }
    const absolute = path.join(root, filePath);
    if (pathExists(absolute)) {
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) {
        throw new Error(`Cannot overwrite symbolic link: ${filePath}`);
      }
      const directoryIsTracked = stat.isDirectory()
        && directoryContainsOnlyTrackedFiles(absolute, filePath, currentFiles);
      if (!currentFiles.has(filePath) && !directoryIsTracked) {
        throw new Error(`Untracked path would be overwritten: ${filePath}`);
      }
    }
  }
}

function updateWorktree(root, currentFiles, targetFiles) {
  preflightWorktreeUpdate(root, currentFiles, targetFiles);
  const contents = new Map();
  for (const [filePath, entry] of targetFiles) {
    const blob = readObject(repositoryPath(root), entry.hash);
    if (blob.type !== 'blob') {
      throw new Error(`Expected a blob for ${filePath}`);
    }
    contents.set(filePath, blob.content);
  }
  for (const [filePath] of currentFiles) {
    if (!targetFiles.has(filePath)) {
      const absolute = path.join(root, filePath);
      if (pathExists(absolute)) {
        fs.unlinkSync(absolute);
      }
    }
  }
  for (const [filePath, entry] of targetFiles) {
    const absolute = path.join(root, filePath);
    if (pathExists(absolute) && fs.lstatSync(absolute).isDirectory()) {
      removeEmptyDirectories(absolute);
    }
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, contents.get(filePath));
  }
}

function removeEmptyDirectories(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      removeEmptyDirectories(path.join(directory, entry.name));
    }
  }
  fs.rmdirSync(directory);
}

function switchBranch(root, name) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  if (!isValidRefName(name)) {
    throw new Error(`Invalid branch name: ${name}`);
  }
  const refPath = path.join(repoPath, 'refs', 'heads', ...name.split('/'));
  if (!fs.existsSync(refPath)) {
    throw new Error(`Branch not found: ${name}`);
  }
  const headPath = path.join(repoPath, 'HEAD');
  if (fs.readFileSync(headPath, 'utf8').trim() === `ref: refs/heads/${name}`) {
    return name;
  }
  ensureCleanCheckout(absoluteRoot);
  const current = headFiles(repoPath);
  const targetHash = fs.readFileSync(refPath, 'utf8').trim() || null;
  const target = targetHash ? treeFiles(repoPath, targetHash) : new Map();
  updateWorktree(absoluteRoot, current, target);
  saveIndex(repoPath, target);
  fs.writeFileSync(headPath, `ref: refs/heads/${name}\n`, 'utf8');
  return name;
}

function checkout(root, targetName) {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  if (!targetName) {
    throw new Error('Usage: semgit checkout <branch|commit|tag>');
  }
  const branchPath = isValidRefName(targetName)
    ? path.join(repoPath, 'refs', 'heads', ...targetName.split('/'))
    : null;
  if (branchPath && fs.existsSync(branchPath)) {
    return { branch: switchBranch(absoluteRoot, targetName) };
  }
  const targetHash = resolveCommit(repoPath, targetName);
  ensureCleanCheckout(absoluteRoot);
  const current = headFiles(repoPath);
  const target = treeFiles(repoPath, targetHash);
  updateWorktree(absoluteRoot, current, target);
  saveIndex(repoPath, target);
  fs.writeFileSync(path.join(repoPath, 'HEAD'), `${targetHash}\n`, 'utf8');
  return { hash: targetHash };
}

function tag(root, name, target) {
  const repoPath = requireRepository(root);
  if (name === undefined) {
    return listRefs(path.join(repoPath, 'refs', 'tags'))
      .map((refName) => ({
        name: refName,
        hash: fs.readFileSync(path.join(repoPath, 'refs', 'tags', ...refName.split('/')), 'utf8').trim(),
      }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }
  if (!isValidRefName(name)) {
    throw new Error(`Invalid tag name: ${name}`);
  }
  const refPath = path.join(repoPath, 'refs', 'tags', ...name.split('/'));
  if (fs.existsSync(refPath)) {
    throw new Error(`Tag already exists: ${name}`);
  }
  const hash = target ? resolveCommit(repoPath, target) : currentHead(repoPath);
  if (!hash) {
    throw new Error('Cannot tag an unborn branch');
  }
  fs.mkdirSync(path.dirname(refPath), { recursive: true });
  fs.writeFileSync(refPath, `${hash}\n`, 'utf8');
  return { name, hash };
}

function reset(root, target, mode = 'mixed') {
  const absoluteRoot = path.resolve(root);
  const repoPath = requireRepository(absoluteRoot);
  if (readMergeState(repoPath) || readCherryPickState(repoPath)) {
    throw new Error('Abort the current merge or cherry-pick before resetting');
  }
  if (!['soft', 'mixed', 'hard'].includes(mode)) {
    throw new Error(`Invalid reset mode: ${mode}`);
  }
  const hash = target ? resolveCommit(repoPath, target) : currentHead(repoPath);
  if (!hash) {
    throw new Error('Cannot reset an unborn branch');
  }
  const targetFiles = treeFiles(repoPath, hash);
  if (mode === 'hard') {
    const current = headFiles(repoPath);
    for (const [filePath, entry] of loadIndex(repoPath)) {
      if (!current.has(filePath)) {
        current.set(filePath, entry);
      }
    }
    updateWorktree(absoluteRoot, current, targetFiles);
    saveIndex(repoPath, targetFiles);
  } else if (mode === 'mixed') {
    saveIndex(repoPath, targetFiles);
  }
  const head = fs.readFileSync(path.join(repoPath, 'HEAD'), 'utf8').trim();
  if (head.startsWith('ref: ')) {
    const refName = head.slice(5);
    const refPath = path.join(repoPath, ...refName.split('/'));
    fs.writeFileSync(refPath, `${hash}\n`, 'utf8');
  } else {
    fs.writeFileSync(path.join(repoPath, 'HEAD'), `${hash}\n`, 'utf8');
  }
  return hash;
}

function mergeBase(root, leftTarget, rightTarget) {
  const repoPath = requireRepository(root);
  const left = resolveCommit(repoPath, leftTarget);
  const right = resolveCommit(repoPath, rightTarget);

  function distances(start) {
    const result = new Map([[start, 0]]);
    const queue = [start];
    for (let cursor = 0; cursor < queue.length; cursor += 1) {
      const hash = queue[cursor];
      const distance = result.get(hash);
      for (const parent of commitParents(readCommit(repoPath, hash))) {
        if (!result.has(parent)) {
          result.set(parent, distance + 1);
          queue.push(parent);
        }
      }
    }
    return result;
  }

  const leftDistances = distances(left);
  const rightDistances = distances(right);
  const common = [...leftDistances.keys()].filter((hash) => rightDistances.has(hash));
  common.sort((first, second) => {
    const firstMax = Math.max(leftDistances.get(first), rightDistances.get(first));
    const secondMax = Math.max(leftDistances.get(second), rightDistances.get(second));
    return firstMax - secondMax
      || leftDistances.get(first) + rightDistances.get(first) - leftDistances.get(second) - rightDistances.get(second)
      || first.localeCompare(second);
  });
  return common[0] || null;
}

module.exports = {
  abortCherryPick,
  abortMerge,
  add,
  blame,
  branch,
  checkout,
  cherryPick,
  commit,
  commitGraph,
  diff,
  init,
  log,
  merge,
  mergeBase,
  reset,
  status,
  switchBranch,
  tag,
};
