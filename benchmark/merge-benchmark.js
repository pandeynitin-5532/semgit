'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { add, branch, commit, init, merge, switchBranch } = require('../src/repository');

const projectRoot = path.resolve(__dirname, '..');

function createCases() {
  const cases = [];
  for (let index = 1; index <= 8; index += 1) {
    const base = `first=0\nmiddle=${index}\nlast=0\n`;
    cases.push({
      name: `disjoint-lines-${index}`,
      file: 'sample.txt',
      base,
      ours: `first=${index}\nmiddle=${index}\nlast=0\n`,
      theirs: `first=0\nmiddle=${index}\nlast=${index + 100}\n`,
      expected: `first=${index}\nmiddle=${index}\nlast=${index + 100}\n`,
    });
  }
  for (let index = 1; index <= 8; index += 1) {
    const base = 'function left(){return 0;} function right(){return 0;}\n';
    cases.push({
      name: `independent-same-line-functions-${index}`,
      file: 'sample.js',
      base,
      ours: `function left(){return ${index};} function right(){return 0;}\n`,
      theirs: `function left(){return 0;} function right(){return ${index + 100};}\n`,
      expected: `function left(){return ${index};} function right(){return ${index + 100};}\n`,
    });
  }
  for (let index = 1; index <= 8; index += 1) {
    const base = 'function value(){return 0;}\n';
    cases.push({
      name: `same-function-conflict-${index}`,
      file: 'sample.js',
      base,
      ours: `function value(){return ${index};}\n`,
      theirs: `function value(){return ${index + 100};}\n`,
      expected: null,
    });
  }
  for (let index = 1; index <= 8; index += 1) {
    const base = `import { base } from 'pkg';\nfunction read(){return base;}\n`;
    cases.push({
      name: `independent-imports-${index}`,
      file: 'sample.js',
      base,
      ours: `import { base, left${index} } from 'pkg';\nfunction read(){return base;}\n`,
      theirs: `import { base, right${index} } from 'pkg';\nfunction read(){return base;}\n`,
      expected: `import { base, left${index}, right${index} } from 'pkg';\nfunction read(){return base;}\n`,
    });
  }
  return cases;
}

function writeFile(root, file, content) {
  const absolute = path.join(root, file);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content);
}

function prepareSemGit(root, testCase) {
  init(root);
  writeFile(root, testCase.file, testCase.base);
  add(root, [testCase.file]);
  commit(root, 'base');
  branch(root, 'topic');

  writeFile(root, testCase.file, testCase.ours);
  add(root, [testCase.file]);
  commit(root, 'ours');
  switchBranch(root, 'topic');
  writeFile(root, testCase.file, testCase.theirs);
  add(root, [testCase.file]);
  commit(root, 'theirs');
  switchBranch(root, 'main');
  return merge(root, 'topic');
}

function runGit(root, args, allowConflict = false) {
  const result = spawnSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: path.join(root, '.gitconfig'),
    },
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !allowConflict) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  }
  return result;
}

function prepareGit(root, testCase) {
  runGit(root, ['init', '--quiet', '--initial-branch=main']);
  runGit(root, ['config', 'user.name', 'SemGit Benchmark']);
  runGit(root, ['config', 'user.email', 'benchmark@example.invalid']);
  writeFile(root, testCase.file, testCase.base);
  runGit(root, ['add', '--', testCase.file]);
  runGit(root, ['commit', '--quiet', '-m', 'base']);
  runGit(root, ['branch', 'topic']);

  writeFile(root, testCase.file, testCase.ours);
  runGit(root, ['add', '--', testCase.file]);
  runGit(root, ['commit', '--quiet', '-m', 'ours']);
  runGit(root, ['switch', '--quiet', 'topic']);
  writeFile(root, testCase.file, testCase.theirs);
  runGit(root, ['add', '--', testCase.file]);
  runGit(root, ['commit', '--quiet', '-m', 'theirs']);
  runGit(root, ['switch', '--quiet', 'main']);
  return runGit(root, ['merge', '--no-edit', 'topic'], true);
}

function runCase(testCase) {
  const temporaryRoot = fs.mkdtempSync(path.join(projectRoot, '.semgit-benchmark-'));
  const semgitRoot = path.join(temporaryRoot, 'semgit');
  const gitRoot = path.join(temporaryRoot, 'git');
  fs.mkdirSync(semgitRoot);
  fs.mkdirSync(gitRoot);
  const previousAuthor = process.env.SEMGIT_AUTHOR;
  try {
    process.env.SEMGIT_AUTHOR = 'SemGit Benchmark';
    const semgitResult = prepareSemGit(semgitRoot, testCase);
    const gitResult = prepareGit(gitRoot, testCase);
    const semgitContent = fs.readFileSync(path.join(semgitRoot, testCase.file), 'utf8');
    const gitContent = fs.readFileSync(path.join(gitRoot, testCase.file), 'utf8');
    const expectedClean = testCase.expected !== null;
    const semgitClean = ['merged', 'fast-forward'].includes(semgitResult.type);
    const semgitConflict = semgitResult.type === 'conflict';
    const gitClean = gitResult.status === 0;
    const semgitCorrect = expectedClean
      ? semgitClean && semgitContent === testCase.expected
      : semgitConflict;
    const gitCorrect = expectedClean
      ? gitClean && gitContent === testCase.expected
      : !gitClean && /^(<<<<<<< |=======|>>>>>>> )/m.test(gitContent);
    const falseMerge = semgitClean && !semgitCorrect;
    const avoidableConflict = expectedClean && !semgitClean;
    return {
      name: testCase.name,
      expected: expectedClean ? 'clean' : 'conflict',
      semgit: semgitClean ? (semgitCorrect ? 'correct clean' : 'false merge')
        : semgitConflict ? 'conflict' : `unexpected ${semgitResult.type}`,
      git: gitClean ? (gitCorrect ? 'correct clean' : 'unexpected clean') : 'conflict',
      semgitCorrect,
      gitCorrect,
      semgitConflict,
      gitClean,
      falseMerge,
      avoidableConflict,
      semgitContent,
      gitContent,
    };
  } finally {
    if (previousAuthor === undefined) {
      delete process.env.SEMGIT_AUTHOR;
    } else {
      process.env.SEMGIT_AUTHOR = previousAuthor;
    }
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

function main() {
  const cases = createCases();
  assert.ok(cases.length >= 30, 'Benchmark must include at least 30 merge cases');
  const results = cases.map(runCase);
  const expectedClean = results.filter((result) => result.expected === 'clean').length;
  const expectedConflicts = results.length - expectedClean;
  const semgitCorrect = results.filter((result) => result.semgitCorrect).length;
  const falseMerges = results.filter((result) => result.falseMerge).length;
  const semgitConflicts = results.filter((result) => result.semgitConflict).length;
  const correctConflicts = results.filter((result) => (
    result.expected === 'conflict' && result.semgitConflict
  )).length;
  const avoidableConflicts = results.filter((result) => result.avoidableConflict).length;
  const correctCleanMerges = results.filter((result) => (
    result.expected === 'clean' && result.semgitCorrect
  )).length;
  const gitCorrectClean = results.filter((result) => (
    result.expected === 'clean' && result.gitClean && result.gitCorrect
  )).length;
  const gitCorrectConflicts = results.filter((result) => (
    result.expected === 'conflict' && !result.gitClean && result.gitCorrect
  )).length;
  const gitFalseMerges = results.filter((result) => (
    result.expected === 'conflict' && result.gitClean
  )).length;
  const gitConflicts = results.filter((result) => !result.gitClean).length;
  const gitConservativeConflicts = results.filter((result) => (
    result.expected === 'clean' && !result.gitClean
  )).length;
  const semanticImprovements = results.filter((result) => (
    result.expected === 'clean' && result.semgitCorrect && result.git === 'conflict'
  )).length;

  process.stdout.write(`SemGit/Git merge benchmark: ${results.length} cases\n`);
  process.stdout.write(`Expected: ${expectedClean} clean, ${expectedConflicts} conflicts\n`);
  process.stdout.write(`SemGit: ${semgitCorrect}/${results.length} expected outcomes; `
    + `${correctCleanMerges} correct clean merges, ${falseMerges} false merges, `
    + `${semgitConflicts} conflicts (${correctConflicts} expected), `
    + `${avoidableConflicts} avoidable conflicts\n`);
  process.stdout.write(`Git: ${gitCorrectClean} correct clean merges, ${gitFalseMerges} false clean merges, `
    + `${gitCorrectConflicts} expected conflicts matched, ${gitConflicts} conflicts total `
    + `(${gitConservativeConflicts} on expected-clean cases)\n`);
  process.stdout.write(`SemGit clean merges where Git conservatively conflicted: ${semanticImprovements}\n`);

  for (const result of results) {
    if (!result.semgitCorrect) {
      process.stdout.write(`SemGit mismatch ${result.name}: expected=${result.expected}, `
        + `actual=${result.semgit}\n`);
    }
    if (!result.gitCorrect) {
      process.stdout.write(`Git differs ${result.name}: expected=${result.expected}, actual=${result.git}\n`);
    }
  }
}

main();
