'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { add, commit, init, log, status } = require('../src/repository');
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

test('initializes repository metadata and an empty index', () => {
  withRepository((root) => {
    assert.equal(fs.readFileSync(path.join(root, '.semgit', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.semgit', 'index'), 'utf8')), []);
    assert.deepEqual(log(root), []);
  });
});

test('stages files, writes compressed content-addressed objects, and commits', () => {
  withRepository((root) => {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'main.js'), 'console.log("hi");\n');
    assert.equal(add(root, ['src']), 1);
    const staged = status(root);
    assert.deepEqual(staged.staged, [{ path: 'src/main.js', status: 'added' }]);
    const hash = commit(root, 'initial');
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.deepEqual(status(root), { staged: [], unstaged: [], untracked: [] });
    assert.equal(log(root)[0].message, 'initial');
    const blobHash = JSON.parse(fs.readFileSync(path.join(root, '.semgit', 'index'), 'utf8'))[0].hash;
    const blob = readObject(path.join(root, '.semgit'), blobHash);
    assert.equal(blob.type, 'blob');
    assert.equal(blob.content.toString(), 'console.log("hi");\n');
    assert.ok(fs.existsSync(path.join(root, '.semgit', 'objects', blobHash.slice(0, 2), blobHash.slice(2))));
  });
});

test('reports staged, unstaged, deleted, untracked, and ignored changes', () => {
  withRepository((root) => {
    fs.writeFileSync(path.join(root, '.semgitignore'), 'build/\n*.tmp\n');
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'before');
    fs.mkdirSync(path.join(root, 'build'));
    fs.writeFileSync(path.join(root, 'build', 'output.js'), 'ignored');
    fs.writeFileSync(path.join(root, 'scratch.tmp'), 'ignored');
    add(root, ['tracked.txt', '.semgitignore']);
    commit(root, 'initial files');

    fs.writeFileSync(path.join(root, 'tracked.txt'), 'staged');
    add(root, ['tracked.txt']);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'working copy');
    fs.writeFileSync(path.join(root, 'new.txt'), 'untracked');
    assert.deepEqual(status(root).untracked, ['new.txt']);
    fs.unlinkSync(path.join(root, '.semgitignore'));

    assert.deepEqual(status(root), {
      staged: [{ path: 'tracked.txt', status: 'modified' }],
      unstaged: [
        { path: '.semgitignore', status: 'deleted' },
        { path: 'tracked.txt', status: 'modified' },
      ],
      untracked: ['build/output.js', 'new.txt', 'scratch.tmp'],
    });
  });
});

test('stages tracked deletions and preserves commit history', () => {
  withRepository((root) => {
    fs.writeFileSync(path.join(root, 'a.txt'), 'one');
    add(root);
    commit(root, 'first');
    fs.unlinkSync(path.join(root, 'a.txt'));
    add(root);
    assert.deepEqual(status(root).staged, [{ path: 'a.txt', status: 'deleted' }]);
    commit(root, 'remove a');
    const commits = log(root);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].message, 'remove a');
    assert.equal(commits[1].message, 'first');
  });
});

test('rejects empty commits and paths outside the repository', () => {
  withRepository((root) => {
    assert.throws(() => commit(root, '  '), /must not be empty/);
    assert.throws(() => add(root, [path.join(os.tmpdir(), 'outside.txt')]), /outside the repository/);
    assert.throws(() => add(root, ['missing.txt']), /Path does not exist/);
  });
});

test('reports deletion of a newly staged file as an unstaged change', () => {
  withRepository((root) => {
    fs.writeFileSync(path.join(root, 'new.txt'), 'content');
    add(root, ['new.txt']);
    fs.unlinkSync(path.join(root, 'new.txt'));
    assert.deepEqual(status(root), {
      staged: [{ path: 'new.txt', status: 'added' }],
      unstaged: [{ path: 'new.txt', status: 'deleted' }],
      untracked: [],
    });
  });
});

test('runs the add, commit, status, and log CLI workflow', () => {
  withRepository((root) => {
    const cliPath = path.join(projectRoot, 'bin', 'semgit.js');
    fs.writeFileSync(path.join(root, 'hello.txt'), 'hello\n');
    assert.match(execFileSync(process.execPath, [cliPath, 'add', '.'], { cwd: root, encoding: 'utf8' }), /Staged 1 path/);
    assert.match(execFileSync(process.execPath, [cliPath, 'commit', '-m', 'CLI commit'], { cwd: root, encoding: 'utf8' }), /CLI commit/);
    assert.match(execFileSync(process.execPath, [cliPath, 'status'], { cwd: root, encoding: 'utf8' }), /Changes to be committed:\n  \(none\)/);
    assert.match(execFileSync(process.execPath, [cliPath, 'log'], { cwd: root, encoding: 'utf8' }), /CLI commit/);
  });
});
