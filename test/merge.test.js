'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { add, branch, commit, diff, init, log, merge, switchBranch, abortMerge, status } = require('../src/repository');
const { readObject } = require('../src/objects');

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

function writeAndStage(root, filePath, content) {
  const absolute = path.join(root, filePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
  add(root, [filePath]);
}

function latestHash(root, branchName = 'main') {
  return fs.readFileSync(
    path.join(root, '.semgit', 'refs', 'heads', ...branchName.split('/')),
    'utf8',
  ).trim();
}

test('diff compares the working tree and staged snapshot using line changes', () => {
  withRepository((root) => {
    writeAndStage(root, 'file.txt', 'one\ntwo\n');
    commit(root, 'initial');
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\nworking\n');
    assert.deepEqual(diff(root).map((file) => file.operations.map(({ type }) => type)), [
      ['equal', 'delete', 'insert'],
    ]);

    add(root, ['file.txt']);
    fs.writeFileSync(path.join(root, 'file.txt'), 'one\nunstaged\n');
    assert.deepEqual(diff(root, { staged: true })[0].newText, 'one\nworking\n');
    assert.deepEqual(diff(root)[0].oldText, 'one\nworking\n');
  });
});

test('diff includes staged removal of an empty file', () => {
  withRepository((root) => {
    writeAndStage(root, 'empty.txt', '');
    commit(root, 'empty file');
    fs.unlinkSync(path.join(root, 'empty.txt'));
    add(root, ['empty.txt']);
    assert.equal(diff(root, { staged: true }).length, 1);
    assert.equal(diff(root, { staged: true })[0].newExists, false);
  });
});

test('merge fast-forwards and reports already-up-to-date histories', () => {
  withRepository((root) => {
    writeAndStage(root, 'base.txt', 'base');
    commit(root, 'base');
    branch(root, 'topic');
    switchBranch(root, 'topic');
    writeAndStage(root, 'topic.txt', 'topic');
    const topic = commit(root, 'topic work');
    switchBranch(root, 'main');

    assert.deepEqual(merge(root, 'topic'), { type: 'fast-forward', hash: topic });
    assert.equal(fs.readFileSync(path.join(root, 'topic.txt'), 'utf8'), 'topic');
    assert.deepEqual(merge(root, 'topic'), { type: 'up-to-date', hash: topic });
  });
});

test('three-way merge combines disjoint edits and records both parents', () => {
  withRepository((root) => {
    writeAndStage(root, 'file.js', 'const first = 1;\nconst second = 2;\n');
    commit(root, 'base');
    branch(root, 'topic');
    writeAndStage(root, 'file.js', 'const first = 10;\nconst second = 2;\n');
    const mainCommit = commit(root, 'main edit');
    switchBranch(root, 'topic');
    writeAndStage(root, 'file.js', 'const first = 1;\nconst second = 20;\n');
    const topicCommit = commit(root, 'topic edit');
    switchBranch(root, 'main');

    const result = merge(root, 'topic');
    assert.equal(result.type, 'merged');
    assert.equal(fs.readFileSync(path.join(root, 'file.js'), 'utf8'), 'const first = 10;\nconst second = 20;\n');
    const mergeCommit = JSON.parse(readObject(path.join(root, '.semgit'), result.hash).content.toString('utf8'));
    assert.deepEqual(mergeCommit.parents, [mainCommit, topicCommit]);
    assert.equal(log(root).length, 3);
  });
});

test('conflicts retain both alternatives, require explicit staging, and can be resolved', () => {
  withRepository((root) => {
    writeAndStage(root, 'value.js', 'const value = 0;\n');
    commit(root, 'base');
    branch(root, 'topic');
    writeAndStage(root, 'value.js', 'const value = 1;\n');
    const mainCommit = commit(root, 'main value');
    switchBranch(root, 'topic');
    writeAndStage(root, 'value.js', 'const value = 2;\n');
    const topicCommit = commit(root, 'topic value');
    switchBranch(root, 'main');

    const result = merge(root, 'topic');
    assert.equal(result.type, 'conflict');
    assert.deepEqual(result.conflicts, ['value.js']);
    assert.match(fs.readFileSync(path.join(root, 'value.js'), 'utf8'), /<<<<<<< main[\s\S]*const value = 1;[\s\S]*const value = 2;[\s\S]*>>>>>>> topic/);
    assert.deepEqual(status(root).conflicts, ['value.js']);
    assert.throws(() => commit(root, 'premature'), /Unresolved merge conflicts/);

    fs.writeFileSync(path.join(root, 'value.js'), 'const value = 42;\n');
    add(root, ['value.js']);
    assert.deepEqual(status(root).conflicts, []);
    const mergedHash = commit(root, 'resolve values');
    const mergeCommit = JSON.parse(readObject(path.join(root, '.semgit'), mergedHash).content.toString('utf8'));
    assert.deepEqual(mergeCommit.parents, [mainCommit, topicCommit]);
    assert.equal(fs.readFileSync(path.join(root, 'value.js'), 'utf8'), 'const value = 42;\n');
  });
});

test('merge abort restores the pre-merge tree and index', () => {
  withRepository((root) => {
    writeAndStage(root, 'value.js', 'base\n');
    commit(root, 'base');
    branch(root, 'topic');
    writeAndStage(root, 'value.js', 'main\n');
    const main = commit(root, 'main');
    switchBranch(root, 'topic');
    writeAndStage(root, 'value.js', 'topic\n');
    commit(root, 'topic');
    switchBranch(root, 'main');
    merge(root, 'topic');

    assert.equal(abortMerge(root), main);
    assert.equal(fs.readFileSync(path.join(root, 'value.js'), 'utf8'), 'main\n');
    assert.deepEqual(status(root), { staged: [], unstaged: [], untracked: [] });
    assert.equal(fs.existsSync(path.join(root, '.semgit', 'MERGE_STATE')), false);
  });
});

test('merge refuses dirty tracked state and protects untracked fast-forward targets', () => {
  withRepository((root) => {
    writeAndStage(root, 'base.txt', 'base');
    commit(root, 'base');
    branch(root, 'topic');
    switchBranch(root, 'topic');
    writeAndStage(root, 'new.txt', 'branch');
    commit(root, 'new file');
    switchBranch(root, 'main');
    fs.writeFileSync(path.join(root, 'base.txt'), 'dirty');
    assert.throws(() => merge(root, 'topic'), /tracked changes/);

    fs.writeFileSync(path.join(root, 'base.txt'), 'base');
    fs.writeFileSync(path.join(root, 'new.txt'), 'untracked');
    const originalHead = latestHash(root);
    assert.throws(() => merge(root, 'topic'), /Untracked path would be overwritten/);
    assert.equal(latestHash(root), originalHead);
    assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'untracked');
  });
});

test('merge refuses automatic binary merging without changing the current branch', () => {
  withRepository((root) => {
    writeAndStage(root, 'data.bin', Buffer.from([0, 1, 2]));
    commit(root, 'binary base');
    branch(root, 'topic');
    writeAndStage(root, 'data.bin', Buffer.from([0, 1, 3]));
    commit(root, 'main binary edit');
    switchBranch(root, 'topic');
    writeAndStage(root, 'data.bin', Buffer.from([0, 2, 2]));
    commit(root, 'topic binary edit');
    switchBranch(root, 'main');
    const head = latestHash(root);

    assert.throws(() => merge(root, 'topic'), /Cannot automatically merge binary file/);
    assert.equal(latestHash(root), head);
    assert.deepEqual(fs.readFileSync(path.join(root, 'data.bin')), Buffer.from([0, 1, 3]));
    assert.equal(fs.existsSync(path.join(root, '.semgit', 'MERGE_STATE')), false);
  });
});

test('diff and merge commands are available in the CLI', () => {
  withRepository((root) => {
    const cliPath = path.join(projectRoot, 'bin', 'semgit.js');
    fs.writeFileSync(path.join(root, 'a.txt'), 'before\n');
    execFileSync(process.execPath, [cliPath, 'add', '.'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'commit', '-m', 'base'], { cwd: root });
    assert.match(execFileSync(process.execPath, [cliPath, 'branch', 'topic'], {
      cwd: root,
      encoding: 'utf8',
    }), /Created branch topic/);
    execFileSync(process.execPath, [cliPath, 'switch', 'topic'], { cwd: root });
    fs.writeFileSync(path.join(root, 'b.txt'), 'after\n');
    execFileSync(process.execPath, [cliPath, 'add', 'b.txt'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'commit', '-m', 'topic'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'switch', 'main'], { cwd: root });
    assert.match(execFileSync(process.execPath, [cliPath, 'merge', 'topic'], {
      cwd: root,
      encoding: 'utf8',
    }), /Fast-forward/);
    assert.match(execFileSync(process.execPath, [cliPath, 'diff'], {
      cwd: root,
      encoding: 'utf8',
    }), /No differences/);
    execFileSync(process.execPath, [cliPath, 'branch', 'conflict'], { cwd: root });
    fs.writeFileSync(path.join(root, 'a.txt'), 'main conflict\n');
    execFileSync(process.execPath, [cliPath, 'add', 'a.txt'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'commit', '-m', 'main conflict'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'switch', 'conflict'], { cwd: root });
    fs.writeFileSync(path.join(root, 'a.txt'), 'other conflict\n');
    execFileSync(process.execPath, [cliPath, 'add', 'a.txt'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'commit', '-m', 'other conflict'], { cwd: root });
    execFileSync(process.execPath, [cliPath, 'switch', 'main'], { cwd: root });
    assert.match(execFileSync(process.execPath, [cliPath, 'merge', 'conflict'], {
      cwd: root,
      encoding: 'utf8',
    }), /Merge has conflicts/);
    assert.match(execFileSync(process.execPath, [cliPath, 'merge', '--abort'], {
      cwd: root,
      encoding: 'utf8',
    }), /Merge aborted/);
  });
});
