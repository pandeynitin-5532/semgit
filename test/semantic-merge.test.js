'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { add, branch, commit, init, merge, switchBranch } = require('../src/repository');
const { semanticMerge } = require('../src/semantic-merge');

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

function updateFile(root, name, content) {
  fs.writeFileSync(path.join(root, name), content);
  add(root, [name]);
}

test('semantic merge combines changes to different named functions on one line', () => {
  withRepository((root) => {
    updateFile(root, 'app.js', 'function alpha(){return 1;} function beta(){return 1;}\n');
    commit(root, 'base');
    branch(root, 'topic');
    updateFile(root, 'app.js', 'function alpha(){return 10;} function beta(){return 1;}\n');
    commit(root, 'alpha edit');
    switchBranch(root, 'topic');
    updateFile(root, 'app.js', 'function alpha(){return 1;} function beta(){return 20;}\n');
    commit(root, 'beta edit');
    switchBranch(root, 'main');

    const result = merge(root, 'topic');
    assert.equal(result.type, 'merged');
    assert.equal(
      fs.readFileSync(path.join(root, 'app.js'), 'utf8'),
      'function alpha(){return 10;} function beta(){return 20;}\n',
    );
  });
});

test('semantic merge keeps comments contained in declarations', () => {
  const base = 'function alpha(){ /* retained */ return 1; } function beta(){ return 1; }\n';
  const ours = 'function alpha(){ /* retained */ return 10; } function beta(){ return 1; }\n';
  const theirs = 'function alpha(){ /* retained */ return 1; } function beta(){ return 20; }\n';

  const merged = semanticMerge(base, ours, theirs);
  assert.ok(merged);
  assert.match(merged, /\/\* retained \*\//);
  assert.match(merged, /return 10/);
  assert.match(merged, /return 20/);
});

test('semantic merge retains a moved function while taking another function edit', () => {
  const base = [
    'function alpha() { return 1; }',
    '',
    'function beta() { return 2; }',
    '',
    'function gamma() { return 3; }',
    '',
  ].join('\n');
  const ours = [
    'function gamma() { return 3; }',
    '',
    'function alpha() { return 1; }',
    '',
    'function beta() { return 2; }',
    '',
  ].join('\n');
  const theirs = [
    'function alpha() { return 1; }',
    '',
    'function beta() { return 20; }',
    '',
    'function gamma() { return 3; }',
    '',
  ].join('\n');

  const merged = semanticMerge(base, ours, theirs);
  assert.ok(merged);
  assert.ok(merged.indexOf('function gamma') < merged.indexOf('function alpha'));
  assert.match(merged, /function beta\(\) \{ return 20; \}/);
});

test('repository merge retains a moved function and edits from the other branch', () => {
  withRepository((root) => {
    const base = [
      'function alpha() { return 1; }',
      'function beta() { return 2; }',
      'function gamma() { return 3; }',
      '',
    ].join('\n');
    updateFile(root, 'move.js', base);
    commit(root, 'base');
    branch(root, 'topic');
    updateFile(root, 'move.js', base.replace('return 2;', 'return 20;'));
    commit(root, 'edit beta');
    switchBranch(root, 'topic');
    updateFile(root, 'move.js', [
      'function gamma() { return 3; }',
      'function alpha() { return 1; }',
      'function beta() { return 2; }',
      '',
    ].join('\n'));
    commit(root, 'move gamma');
    switchBranch(root, 'main');

    assert.equal(merge(root, 'topic').type, 'merged');
    const result = fs.readFileSync(path.join(root, 'move.js'), 'utf8');
    assert.ok(result.indexOf('function gamma') < result.indexOf('function alpha'));
    assert.match(result, /function beta\(\) \{ return 20; \}/);
  });
});

test('semantic merge combines changes to different named classes', () => {
  const base = 'class First { value() { return 1; } } class Second { value() { return 2; } }\n';
  const ours = 'class First { value() { return 10; } } class Second { value() { return 2; } }\n';
  const theirs = 'class First { value() { return 1; } } class Second { value() { return 20; } }\n';

  const merged = semanticMerge(base, ours, theirs);
  assert.ok(merged);
  assert.equal(merged, 'class First { value() { return 10; } } class Second { value() { return 20; } }\n');
});

test('semantic merge combines independent import specifier additions', () => {
  const base = "import { base } from 'pkg';\nfunction run() { return base; }\n";
  const ours = "import { base, ours } from 'pkg';\nfunction run() { return base; }\n";
  const theirs = "import { base, theirs } from 'pkg';\nfunction run() { return base; }\n";

  const merged = semanticMerge(base, ours, theirs);
  assert.ok(merged);
  assert.match(merged, /import \{ base, ours, theirs \} from 'pkg';/);
});

test('semantic merge falls back when import replacement intent is ambiguous', () => {
  const base = "import { value } from 'original';\nfunction run() { return value; }\n";
  const ours = "import { value } from 'first';\nfunction run() { return value; }\n";
  const theirs = "import { value } from 'second';\nfunction run() { return value; }\n";
  assert.equal(semanticMerge(base, ours, theirs), null);
});

test('semantic merge declines unsupported syntax so line merge can be used', () => {
  assert.equal(semanticMerge('function bad( {\n', 'function bad( {\n', 'function bad( {\n'), null);
});
