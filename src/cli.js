'use strict';

const path = require('node:path');
const repository = require('./repository');
const { createGraphServer } = require('./graph');

function formatStatus(result) {
  const lines = [];
  lines.push('Changes to be committed:');
  if (result.staged.length === 0) {
    lines.push('  (none)');
  } else {
    for (const entry of result.staged) {
      lines.push(`  ${entry.status}: ${entry.path}`);
    }
  }
  lines.push('Changes not staged:');
  if (result.unstaged.length === 0) {
    lines.push('  (none)');
  } else {
    for (const entry of result.unstaged) {
      lines.push(`  ${entry.status}: ${entry.path}`);
    }
  }
  lines.push('Untracked files:');
  if (result.untracked.length === 0) {
    lines.push('  (none)');
  } else {
    for (const filePath of result.untracked) {
      lines.push(`  ${filePath}`);
    }
  }
  if (result.conflicts) {
    lines.push(result.operation === 'cherry-pick' ? 'Cherry-pick conflicts:' : 'Merge conflicts:');
    if (result.conflicts.length === 0) {
      lines.push(result.operation === 'cherry-pick'
        ? '  (resolved; commit to finish cherry-pick)'
        : '  (resolved; commit to finish merge)');
    } else {
      for (const filePath of result.conflicts) {
        lines.push(`  ${filePath}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function formatDiff(files) {
  let output = '';
  for (const file of files) {
    output += `diff -- ${file.path}\n`;
    output += `--- ${file.oldExists ? `a/${file.path}` : '/dev/null'}\n`;
    output += `+++ ${file.newExists ? `b/${file.path}` : '/dev/null'}\n`;
    if (file.operations.length) {
      const oldCount = file.operations.filter((operation) => operation.type !== 'insert').length;
      const newCount = file.operations.filter((operation) => operation.type !== 'delete').length;
      output += `@@ -${oldCount ? 1 : 0},${oldCount} +${newCount ? 1 : 0},${newCount} @@\n`;
      for (const operation of file.operations) {
        const prefix = operation.type === 'equal' ? ' ' : operation.type === 'delete' ? '-' : '+';
        output += `${prefix}${operation.line}`;
        if (!operation.line.endsWith('\n')) {
          output += '\n\\ No newline at end of file\n';
        }
      }
    }
  }
  return output || 'No differences\n';
}

function run(args, cwd = process.cwd()) {
  const [command, ...rest] = args;
  switch (command) {
    case 'init': {
      const root = path.resolve(cwd, rest[0] || '.');
      repository.init(root);
      process.stdout.write(`Initialized empty SemGit repository in ${path.join(root, '.semgit')}\n`);
      break;
    }
    case 'add': {
      const count = repository.add(cwd, rest.length ? rest : ['.']);
      process.stdout.write(`Staged ${count} path(s)\n`);
      break;
    }
    case 'commit': {
      let message;
      if (rest[0] === '-m' && rest[1]) {
        message = rest.slice(1).join(' ');
      } else {
        throw new Error('Usage: semgit commit -m "message"');
      }
      const hash = repository.commit(cwd, message);
      process.stdout.write(`[${hash}] ${message.trim()}\n`);
      break;
    }
    case 'status':
      process.stdout.write(formatStatus(repository.status(cwd)));
      break;
    case 'log': {
      const commits = repository.log(cwd);
      if (commits.length === 0) {
        process.stdout.write('No commits yet\n');
        break;
      }
      for (const commit of commits) {
        process.stdout.write(`commit ${commit.hash}\n`);
        process.stdout.write(`Author: ${commit.author}\n`);
        process.stdout.write(`Date:   ${commit.timestamp}\n\n`);
        process.stdout.write(`    ${commit.message}\n\n`);
      }
      break;
    }
    case 'diff': {
      const staged = rest[0] === '--staged';
      const paths = staged ? rest.slice(1) : rest;
      process.stdout.write(formatDiff(repository.diff(cwd, { staged, paths })));
      break;
    }
    case 'branch': {
      if (rest.length > 1) {
        throw new Error('Usage: semgit branch [name]');
      }
      const branches = repository.branch(cwd, rest[0]);
      if (Array.isArray(branches)) {
        for (const entry of branches) {
          process.stdout.write(`${entry.current ? '* ' : '  '}${entry.name}${entry.hash ? ` ${entry.hash}` : ' (unborn)'}\n`);
        }
      } else {
        process.stdout.write(`Created branch ${branches.name}\n`);
      }
      break;
    }
    case 'switch': {
      if (rest.length !== 1) {
        throw new Error('Usage: semgit switch <branch>');
      }
      repository.switchBranch(cwd, rest[0]);
      process.stdout.write(`Switched to branch '${rest[0]}'\n`);
      break;
    }
    case 'checkout': {
      if (rest.length !== 1) {
        throw new Error('Usage: semgit checkout <branch|commit|tag>');
      }
      const result = repository.checkout(cwd, rest[0]);
      process.stdout.write(result.branch
        ? `Switched to branch '${result.branch}'\n`
        : `Checked out ${result.hash} (detached HEAD)\n`);
      break;
    }
    case 'tag': {
      if (rest.length > 2) {
        throw new Error('Usage: semgit tag [name [commit|branch|tag]]');
      }
      const tags = repository.tag(cwd, rest[0], rest[1]);
      if (Array.isArray(tags)) {
        for (const entry of tags) {
          process.stdout.write(`${entry.name} ${entry.hash}\n`);
        }
      } else {
        process.stdout.write(`Created tag '${tags.name}' at ${tags.hash}\n`);
      }
      break;
    }
    case 'reset': {
      const modes = new Set(['--soft', '--mixed', '--hard']);
      let mode = 'mixed';
      let target;
      if (modes.has(rest[0])) {
        mode = rest[0].slice(2);
        target = rest[1];
        if (rest.length > 2) {
          throw new Error('Usage: semgit reset [--soft|--mixed|--hard] [commit|tag|branch]');
        }
      } else {
        target = rest[0];
        if (rest.length > 1) {
          throw new Error('Usage: semgit reset [--soft|--mixed|--hard] [commit|tag|branch]');
        }
      }
      const hash = repository.reset(cwd, target, mode);
      process.stdout.write(`Reset ${mode} to ${hash}\n`);
      break;
    }
    case 'merge-base': {
      if (rest.length !== 2) {
        throw new Error('Usage: semgit merge-base <commit|branch|tag> <commit|branch|tag>');
      }
      const hash = repository.mergeBase(cwd, rest[0], rest[1]);
      process.stdout.write(`${hash || '(no common ancestor)'}\n`);
      break;
    }
    case 'merge': {
      if (rest.length === 1 && rest[0] === '--abort') {
        repository.abortMerge(cwd);
        process.stdout.write('Merge aborted\n');
        break;
      }
      if (rest.length !== 1) {
        throw new Error('Usage: semgit merge <branch|commit|tag> | semgit merge --abort');
      }
      const result = repository.merge(cwd, rest[0]);
      if (result.type === 'fast-forward') {
        process.stdout.write(`Fast-forward to ${result.hash}\n`);
      } else if (result.type === 'up-to-date') {
        process.stdout.write('Already up to date\n');
      } else if (result.type === 'conflict') {
        process.stdout.write(`Merge has conflicts in: ${result.conflicts.join(', ')}\n`);
        process.stdout.write('Resolve each file, stage it with "semgit add", then commit.\n');
      } else {
        process.stdout.write(`Merge committed as ${result.hash}\n`);
      }
      break;
    }
    case 'cherry-pick': {
      if (rest.length === 1 && rest[0] === '--abort') {
        repository.abortCherryPick(cwd);
        process.stdout.write('Cherry-pick aborted\n');
        break;
      }
      if (rest.length !== 1) {
        throw new Error('Usage: semgit cherry-pick <commit|branch|tag> | semgit cherry-pick --abort');
      }
      const result = repository.cherryPick(cwd, rest[0]);
      if (result.type === 'conflict') {
        process.stdout.write(`Cherry-pick has conflicts in: ${result.conflicts.join(', ')}\n`);
        process.stdout.write('Resolve each file, stage it with "semgit add", then commit.\n');
      } else if (result.type === 'empty') {
        process.stdout.write(`Cherry-pick ${result.source} is empty; no commit created\n`);
      } else {
        process.stdout.write(`Cherry-picked as ${result.hash}\n`);
      }
      break;
    }
    case 'blame': {
      if (rest.length !== 1) {
        throw new Error('Usage: semgit blame <file>');
      }
      for (const line of repository.blame(cwd, rest[0])) {
        const number = String(line.lineNumber).padStart(4);
        const date = line.timestamp.slice(0, 10);
        const content = line.line.endsWith('\n') ? line.line : `${line.line}\n`;
        process.stdout.write(`${line.hash.slice(0, 8)} ${number} (${line.author} ${date}) ${content}`);
      }
      break;
    }
    case 'graph': {
      if (rest.length > 1) {
        throw new Error('Usage: semgit graph [port]');
      }
      const port = rest.length ? Number(rest[0]) : 4173;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('Graph port must be an integer from 0 to 65535');
      }
      const server = createGraphServer(cwd);
      server.once('error', (error) => {
        process.stderr.write(`semgit: graph server: ${error.message}\n`);
        process.exitCode = 1;
      });
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        process.stdout.write(`SemGit graph: http://127.0.0.1:${address.port}/\n`);
      });
      break;
    }
    default:
      throw new Error('Usage: semgit <init|add|commit|status|log|diff|branch|switch|checkout|tag|reset|merge-base|merge|cherry-pick|blame|graph> [arguments]');
  }
}

module.exports = { formatDiff, formatStatus, run };
