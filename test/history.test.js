'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { add, branch, checkout, commit, init, mergeBase, reset, switchBranch, tag } = require('../src/repository');
const { readObject, writeObject } = require('../src/objects');

const projectRoot = path.resolve(__dirname, '..');

function withRepository(callback) {
  const root = fs.mkdtempSync(path.join(projectRoot, '.semgit-test-'));
  try {
    init(root);
    callback(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function writeFile(root, name, content) {
  const absolute = path.join(root, name);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  add(root, [name]);
}

test('creates and lists branches, then switches files and HEAD cleanly', () => {
  withRepository((root) => {
    writeFile(root, 'shared.txt', 'base');
    const base = commit(root, 'base');
    branch(root, 'feature/topic');
    writeFile(root, 'shared.txt', 'main');
    commit(root, 'main change');

    switchBranch(root, 'feature/topic');
    assert.equal(fs.readFileSync(path.join(root, 'shared.txt'), 'utf8'), 'base');
    writeFile(root, 'feature.txt', 'feature');
    commit(root, 'feature change');

    const branches = branch(root);
    assert.deepEqual(branches.map(({ name, current }) => [name, current]), [
      ['feature/topic', true],
      ['main', false],
    ]);
    assert.equal(branches.find(({ name }) => name === 'main').hash, commitHashAt(root, 'main'));
    assert.notEqual(branches.find(({ name }) => name === 'feature/topic').hash, base);
  });
});

function commitHashAt(root, name) {
  return fs.readFileSync(path.join(root, '.semgit', 'refs', 'heads', ...name.split('/')), 'utf8').trim();
}

test('checkout supports branches, tags, and detached commits', () => {
  withRepository((root) => {
    writeFile(root, 'file.txt', 'first');
    const first = commit(root, 'first');
    tag(root, 'v1.0', first);
    writeFile(root, 'file.txt', 'second');
    const second = commit(root, 'second');

    assert.deepEqual(checkout(root, 'v1.0'), { hash: first });
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'first');
    writeFile(root, 'file.txt', 'detached change');
    const detachedCommit = commit(root, 'detached commit');
    assert.equal(fs.readFileSync(path.join(root, '.semgit', 'HEAD'), 'utf8').trim(), detachedCommit);
    assert.equal(checkout(root, 'main').branch, 'main');
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'second');
    assert.equal(commitHashAt(root, 'main'), second);
    assert.deepEqual(tag(root).map(({ name }) => name), ['v1.0']);
  });
});

test('switch handles tracked file-to-directory and directory-to-file transitions', () => {
  withRepository((root) => {
    fs.writeFileSync(path.join(root, 'entry'), 'file version');
    add(root, ['entry']);
    commit(root, 'file version');
    branch(root, 'directory-shape');

    switchBranch(root, 'directory-shape');
    fs.unlinkSync(path.join(root, 'entry'));
    add(root, ['entry']);
    commit(root, 'remove file');
    fs.mkdirSync(path.join(root, 'entry'));
    fs.writeFileSync(path.join(root, 'entry', 'child.txt'), 'directory version');
    add(root, ['entry']);
    commit(root, 'directory version');

    switchBranch(root, 'main');
    assert.equal(fs.readFileSync(path.join(root, 'entry'), 'utf8'), 'file version');
    switchBranch(root, 'directory-shape');
    assert.equal(fs.readFileSync(path.join(root, 'entry', 'child.txt'), 'utf8'), 'directory version');
  });
});

test('refuses checkout that would discard tracked edits or overwrite untracked files', () => {
  withRepository((root) => {
    writeFile(root, 'base.txt', 'base');
    commit(root, 'base');
    branch(root, 'other');
    switchBranch(root, 'other');
    writeFile(root, 'other.txt', 'branch content');
    commit(root, 'other file');
    switchBranch(root, 'main');

    fs.writeFileSync(path.join(root, 'base.txt'), 'uncommitted edit');
    assert.throws(() => switchBranch(root, 'other'), /staged or unstaged changes/);
    fs.writeFileSync(path.join(root, 'base.txt'), 'base');
    fs.writeFileSync(path.join(root, 'other.txt'), 'keep this untracked file');
    assert.throws(() => switchBranch(root, 'other'), /Untracked path would be overwritten/);
    assert.equal(fs.readFileSync(path.join(root, 'other.txt'), 'utf8'), 'keep this untracked file');
    assert.equal(fs.readFileSync(path.join(root, '.semgit', 'HEAD'), 'utf8').trim(), 'ref: refs/heads/main');
  });
});

test('reset soft preserves index, mixed resets index, and hard resets tracked files', () => {
  withRepository((root) => {
    writeFile(root, 'file.txt', 'base');
    const base = commit(root, 'base');
    writeFile(root, 'file.txt', 'next');
    const next = commit(root, 'next');

    reset(root, base, 'soft');
    assert.equal(commitHashAt(root, 'main'), base);
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'next');

    reset(root, next, 'mixed');
    assert.equal(commitHashAt(root, 'main'), next);
    fs.writeFileSync(path.join(root, 'file.txt'), 'working edit');
    reset(root, base, 'mixed');
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'working edit');

    reset(root, next, 'hard');
    fs.writeFileSync(path.join(root, 'file.txt'), 'discard this');
    reset(root, base, 'hard');
    assert.equal(commitHashAt(root, 'main'), base);
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'base');
  });
});

test('hard reset removes staged additions while preserving unrelated untracked files', () => {
  withRepository((root) => {
    writeFile(root, 'base.txt', 'base');
    const base = commit(root, 'base');
    fs.writeFileSync(path.join(root, 'staged.txt'), 'staged addition');
    add(root, ['staged.txt']);
    fs.writeFileSync(path.join(root, 'untracked.txt'), 'keep');

    reset(root, base, 'hard');

    assert.equal(fs.existsSync(path.join(root, 'staged.txt')), false);
    assert.equal(fs.readFileSync(path.join(root, 'untracked.txt'), 'utf8'), 'keep');
  });
});

test('finds a nearest common ancestor across ordinary and merge commits', () => {
  withRepository((root) => {
    writeFile(root, 'base.txt', 'base');
    const base = commit(root, 'base');
    branch(root, 'feature');
    writeFile(root, 'main.txt', 'main');
    const main = commit(root, 'main');
    switchBranch(root, 'feature');
    writeFile(root, 'feature.txt', 'feature');
    const feature = commit(root, 'feature');
    assert.equal(mergeBase(root, 'main', 'feature'), base);

    const mainData = JSON.parse(readObject(path.join(root, '.semgit'), main).content.toString('utf8'));
    const mergeHash = writeObject(path.join(root, '.semgit'), 'commit', JSON.stringify({
      ...mainData,
      parents: [main, feature],
      parent: null,
      message: 'synthetic merge node for DAG test',
    }));
    fs.writeFileSync(path.join(root, '.semgit', 'refs', 'heads', 'main'), `${mergeHash}\n`);
    assert.equal(mergeBase(root, 'main', 'feature'), feature);

    const unrelatedTree = writeObject(path.join(root, '.semgit'), 'tree', '[]');
    const unrelated = writeObject(path.join(root, '.semgit'), 'commit', JSON.stringify({
      tree: unrelatedTree,
      parent: null,
      author: 'test',
      timestamp: new Date().toISOString(),
      message: 'unrelated root',
    }));
    assert.equal(mergeBase(root, unrelated, 'main'), null);
  });
});

test('rejects invalid names, unknown targets, and invalid reset modes', () => {
  withRepository((root) => {
    assert.throws(() => branch(root, '../escape'), /Invalid branch name/);
    assert.throws(() => tag(root, '..'), /Invalid tag name/);
    assert.throws(() => checkout(root, 'missing'), /Unknown commit/);
    assert.throws(() => reset(root, undefined, 'invalid'), /Invalid reset mode/);
  });
});

test('exposes history operations through the CLI', () => {
  withRepository((root) => {
    const cliPath = path.join(projectRoot, 'bin', 'semgit.js');
    fs.writeFileSync(path.join(root, 'file.txt'), 'base');
    execFileSync(process.execPath, [cliPath, 'add', '.'], { cwd: root });
    const firstOutput = execFileSync(process.execPath, [cliPath, 'commit', '-m', 'base'], {
      cwd: root,
      encoding: 'utf8',
    });
    const firstHashMatch = /^\[([a-f0-9]{64})\]/.exec(firstOutput);
    assert.ok(firstHashMatch);
    const firstHash = firstHashMatch[1];

    assert.match(execFileSync(process.execPath, [cliPath, 'branch', 'topic'], {
      cwd: root,
      encoding: 'utf8',
    }), /Created branch topic/);
    execFileSync(process.execPath, [cliPath, 'switch', 'topic'], { cwd: root });
    assert.match(execFileSync(process.execPath, [cliPath, 'tag', 'v1'], {
      cwd: root,
      encoding: 'utf8',
    }), new RegExp(firstHash));
    assert.equal(execFileSync(process.execPath, [cliPath, 'merge-base', 'main', 'topic'], {
      cwd: root,
      encoding: 'utf8',
    }).trim(), firstHash);
    assert.match(execFileSync(process.execPath, [cliPath, 'checkout', 'v1'], {
      cwd: root,
      encoding: 'utf8',
    }), /detached HEAD/);
    assert.match(execFileSync(process.execPath, [cliPath, 'reset', '--hard', firstHash], {
      cwd: root,
      encoding: 'utf8',
    }), /Reset hard/);
  });
});
