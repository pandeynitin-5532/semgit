'use strict';

const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  abortCherryPick,
  add,
  blame,
  branch,
  cherryPick,
  commit,
  commitGraph,
  init,
  merge,
  reset,
  status,
  switchBranch,
} = require('../src/repository');
const { readObject } = require('../src/objects');
const { createGraphServer } = require('../src/graph');

const projectRoot = path.resolve(__dirname, '..');

async function withRepository(callback) {
  const root = fs.mkdtempSync(path.join(projectRoot, '.semgit-test-'));
  try {
    init(root);
    await callback(root);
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

function currentHead(root) {
  const head = fs.readFileSync(path.join(root, '.semgit', 'HEAD'), 'utf8').trim();
  const reference = head.slice('ref: '.length);
  return fs.readFileSync(path.join(root, '.semgit', ...reference.split('/')), 'utf8').trim();
}

function createConflictingCherryPick(root) {
  writeAndStage(root, 'value.txt', 'value=0\n');
  commit(root, 'base');
  branch(root, 'topic');
  switchBranch(root, 'topic');
  writeAndStage(root, 'value.txt', 'value=2\n');
  const source = commit(root, 'topic change');
  switchBranch(root, 'main');
  writeAndStage(root, 'value.txt', 'value=1\n');
  const original = commit(root, 'main change');
  return { source, original };
}

test('cherry-pick applies a commit as a single-parent commit', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'values.txt', 'left=0\nright=0\n');
    commit(root, 'base');
    branch(root, 'topic');
    switchBranch(root, 'topic');
    writeAndStage(root, 'values.txt', 'left=1\nright=0\n');
    const source = commit(root, 'change left');
    switchBranch(root, 'main');
    writeAndStage(root, 'values.txt', 'left=0\nright=2\n');
    const original = commit(root, 'change right');

    const result = cherryPick(root, source);
    assert.equal(result.type, 'cherry-picked');
    assert.equal(fs.readFileSync(path.join(root, 'values.txt'), 'utf8'), 'left=1\nright=2\n');
    const data = JSON.parse(readObject(path.join(root, '.semgit'), result.hash).content.toString('utf8'));
    assert.equal(data.parent, original);
    assert.equal(data.parents, undefined);
    assert.equal(data.message, 'change left');
    assert.equal(status(root).operation, undefined);
  });
});

test('cherry-pick CLI accepts a branch name and reports the created commit', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'file.txt', 'before\n');
    commit(root, 'base');
    branch(root, 'topic');
    switchBranch(root, 'topic');
    writeAndStage(root, 'file.txt', 'after\n');
    commit(root, 'topic change');
    switchBranch(root, 'main');

    const cliPath = path.join(projectRoot, 'bin', 'semgit.js');
    const output = execFileSync(process.execPath, [cliPath, 'cherry-pick', 'topic'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.match(output, /^Cherry-picked as [a-f0-9]{64}\n$/);
    assert.equal(fs.readFileSync(path.join(root, 'file.txt'), 'utf8'), 'after\n');
  });
});

test('cherry-pick conflicts are explicit, resolvable, and retain one parent', async () => {
  await withRepository((root) => {
    const { source, original } = createConflictingCherryPick(root);
    const result = cherryPick(root, source);

    assert.equal(result.type, 'conflict');
    assert.deepEqual(result.conflicts, ['value.txt']);
    assert.equal(status(root).operation, 'cherry-pick');
    assert.throws(() => commit(root, 'too early'), /Unresolved merge conflicts/);
    assert.throws(() => reset(root, original, 'hard'), /Abort the current merge or cherry-pick/);
    fs.writeFileSync(path.join(root, 'value.txt'), 'value=42\n');
    add(root, ['value.txt']);
    assert.deepEqual(status(root).conflicts, []);

    const resolved = commit(root, 'resolved cherry-pick');
    const data = JSON.parse(readObject(path.join(root, '.semgit'), resolved).content.toString('utf8'));
    assert.equal(data.parent, original);
    assert.equal(data.parents, undefined);
    assert.equal(fs.readFileSync(path.join(root, 'value.txt'), 'utf8'), 'value=42\n');
  });
});

test('cherry-pick abort restores the original commit and rejects merge commits', async () => {
  await withRepository((root) => {
    const { source, original } = createConflictingCherryPick(root);
    cherryPick(root, source);
    assert.equal(abortCherryPick(root), original);
    assert.equal(fs.readFileSync(path.join(root, 'value.txt'), 'utf8'), 'value=1\n');
    assert.equal(status(root).operation, undefined);

    branch(root, 'other');
    writeAndStage(root, 'main.txt', 'main');
    commit(root, 'main addition');
    switchBranch(root, 'other');
    writeAndStage(root, 'other.txt', 'other');
    commit(root, 'other addition');
    switchBranch(root, 'main');
    const mergeResult = merge(root, 'other');
    assert.equal(mergeResult.type, 'merged');
    assert.throws(() => cherryPick(root, mergeResult.hash), /Cherry-picking merge commits is unsupported/);
  });
});

test('cherry-pick reports an already-applied change as empty', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'file.txt', 'one\n');
    const hash = commit(root, 'initial');
    assert.deepEqual(cherryPick(root, hash), { type: 'empty', source: hash });
  });
});

test('cherry-pick refuses dirty tracked changes and untracked-file overwrites', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'base.txt', 'base\n');
    commit(root, 'base');
    branch(root, 'topic');
    switchBranch(root, 'topic');
    writeAndStage(root, 'new.txt', 'from topic\n');
    const source = commit(root, 'add new file');
    switchBranch(root, 'main');

    fs.writeFileSync(path.join(root, 'base.txt'), 'local edit\n');
    assert.throws(() => cherryPick(root, source), /Commit or discard tracked changes/);
    fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
    fs.writeFileSync(path.join(root, 'new.txt'), 'keep untracked\n');
    const original = currentHead(root);
    assert.throws(() => cherryPick(root, source), /Untracked path would be overwritten/);
    assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'keep untracked\n');
    assert.equal(currentHead(root), original);
    assert.equal(status(root).operation, undefined);
  });
});

test('blame attributes committed lines to the commit that introduced them', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'file.txt', 'first\nsecond\n');
    const initial = commit(root, 'initial');
    writeAndStage(root, 'file.txt', 'changed\nsecond\n');
    const changed = commit(root, 'change first');
    writeAndStage(root, 'file.txt', 'changed\nsecond\nthird\n');
    const added = commit(root, 'add third');
    fs.writeFileSync(path.join(root, 'file.txt'), 'uncommitted edit\n');

    assert.deepEqual(blame(root, 'file.txt').map((line) => [line.line, line.hash]), [
      ['changed\n', changed],
      ['second\n', initial],
      ['third\n', added],
    ]);
  });
});

test('blame handles deleted lines and repeated lines without losing attribution', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'repeated.txt', 'repeat\nmiddle\nrepeat\n');
    const original = commit(root, 'original repeats');
    writeAndStage(root, 'repeated.txt', 'repeat\nrepeat\n');
    const deletion = commit(root, 'delete middle');
    writeAndStage(root, 'repeated.txt', 'repeat\nrepeat\nrepeat\n');
    const addition = commit(root, 'add repeated line');

    assert.deepEqual(blame(root, 'repeated.txt').map((line) => line.hash), [
      original,
      original,
      addition,
    ]);
    assert.notEqual(deletion, addition);
  });
});

test('blame follows first-parent history for merge commits', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'history.txt', 'base\n');
    commit(root, 'base');
    branch(root, 'topic');
    writeAndStage(root, 'main.txt', 'main\n');
    const mainCommit = commit(root, 'main change');
    switchBranch(root, 'topic');
    writeAndStage(root, 'topic.txt', 'topic\n');
    commit(root, 'topic change');
    switchBranch(root, 'main');
    const merged = merge(root, 'topic');

    const lines = blame(root, 'topic.txt');
    assert.equal(lines[0].hash, merged.hash);
    assert.equal(blame(root, 'main.txt')[0].hash, mainCommit);
  });
});

test('blame rejects missing and binary files; CLI prints line attribution', async () => {
  await withRepository((root) => {
    writeAndStage(root, 'file.txt', 'line\n');
    const hash = commit(root, 'initial');
    writeAndStage(root, 'data.bin', Buffer.from([0, 1, 2]));
    commit(root, 'binary');
    assert.throws(() => blame(root, 'missing.txt'), /File not found/);
    assert.throws(() => blame(root, 'data.bin'), /Cannot blame binary file/);

    const cliPath = path.join(projectRoot, 'bin', 'semgit.js');
    const output = execFileSync(process.execPath, [cliPath, 'blame', 'file.txt'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert.match(output, new RegExp(`${hash.slice(0, 8)}\\s+1`));
    assert.match(output, /line\n$/);
  });
});

test('commit graph includes branch refs and both merge parents in DAG order', async () => {
  await withRepository(async (root) => {
    writeAndStage(root, 'base.txt', 'base\n');
    const base = commit(root, 'base');
    branch(root, 'topic');
    writeAndStage(root, 'main.txt', 'main\n');
    const main = commit(root, 'main');
    switchBranch(root, 'topic');
    writeAndStage(root, 'topic.txt', 'topic\n');
    const topic = commit(root, 'topic');
    switchBranch(root, 'main');
    const merged = merge(root, 'topic');
    assert.equal(merged.type, 'merged');

    const graph = commitGraph(root);
    const mergeNode = graph.find((node) => node.hash === merged.hash);
    assert.deepEqual(mergeNode.parents, [main, topic]);
    assert.ok(graph.find((node) => node.hash === base));
    assert.ok(graph.find((node) => node.hash === topic).refs.includes('branch: topic'));
    assert.ok(graph.findIndex((node) => node.hash === merged.hash) < graph.findIndex((node) => node.hash === base));
  });
});

test('web graph serves escaped commit data, assets, and clear HTTP errors', async () => {
  await withRepository(async (root) => {
    writeAndStage(root, 'file.txt', 'content');
    commit(root, '<script>not executable</script>');
    const server = createGraphServer(root);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const origin = `http://127.0.0.1:${address.port}`;
    try {
      const page = await fetch(origin);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
      assert.match(await page.text(), /SemGit Commit Graph/);

      const script = await fetch(`${origin}/app.js`);
      const scriptText = await script.text();
      assert.equal(script.status, 200);
      assert.match(scriptText, /textContent/);
      assert.doesNotMatch(scriptText, /innerHTML/);

      const commits = await fetch(`${origin}/api/commits`);
      const data = await commits.json();
      assert.equal(data[0].message, '<script>not executable</script>');
      assert.equal((await fetch(`${origin}/missing`)).status, 404);
      assert.equal((await fetch(origin, { method: 'POST' })).status, 405);
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

test('graph CLI starts a local viewer on a requested ephemeral port', async () => {
  await withRepository(async (root) => {
    writeAndStage(root, 'file.txt', 'viewer\n');
    commit(root, 'viewer commit');
    const cliPath = path.join(projectRoot, 'bin', 'semgit.js');
    const child = spawn(process.execPath, [cliPath, 'graph', '0'], {
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let standardOutput = '';
    let standardError = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { standardOutput += chunk; });
    child.stderr.on('data', (chunk) => { standardError += chunk; });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      const url = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Graph CLI did not start: ${standardError}`)), 5000);
        const onOutput = (chunk) => {
          standardOutput += chunk;
          const match = /SemGit graph: (http:\/\/127\.0\.0\.1:\d+\/)/.exec(standardOutput);
          if (match) {
            clearTimeout(timer);
            child.stdout.off('data', onOutput);
            resolve(match[1]);
          }
        };
        child.stdout.on('data', onOutput);
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Graph CLI exited early (${code}): ${standardError}`));
        });
      });
      assert.equal((await fetch(url)).status, 200);
    } finally {
      if (child.exitCode === null) {
        child.kill();
      }
      await exited;
    }
  });
});
