'use strict';

const fs = require('node:fs');
const path = require('node:path');

function globToRegExp(glob) {
  let result = '^';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === '*' && glob[index + 1] === '*') {
      result += '.*';
      index += 1;
    } else if (character === '*') {
      result += '[^/]*';
    } else if (character === '?') {
      result += '[^/]';
    } else {
      result += character.replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    }
  }
  return new RegExp(`${result}$`);
}

function readIgnoreRules(root) {
  const ignorePath = path.join(root, '.semgitignore');
  if (!fs.existsSync(ignorePath)) {
    return [];
  }
  return fs.readFileSync(ignorePath, 'utf8')
    .split(/\r?\n/)
    .map((raw) => raw.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      const negated = line.startsWith('!');
      let pattern = negated ? line.slice(1) : line;
      const directoryOnly = pattern.endsWith('/');
      pattern = pattern.replace(/^\/+|\/+$/g, '');
      const anchored = line.startsWith('/') || pattern.includes('/');
      return {
        negated,
        directoryOnly,
        anchored,
        matcher: globToRegExp(pattern),
      };
    });
}

function isIgnored(relativePath, isDirectory, rules) {
  const normalized = relativePath.split(path.sep).join('/');
  const parts = normalized.split('/');
  let ignored = false;
  for (const rule of rules) {
    const candidates = [];
    for (let index = 0; index < parts.length; index += 1) {
      const candidate = parts.slice(0, index + 1).join('/');
      const candidateIsDirectory = index < parts.length - 1 || isDirectory;
      if (!rule.directoryOnly || candidateIsDirectory) {
        candidates.push(candidate);
      }
    }
    const matches = candidates.some((candidate) => {
      if (rule.anchored) {
        return rule.matcher.test(candidate);
      }
      return candidate.split('/').some((segment) => rule.matcher.test(segment));
    });
    if (matches) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

module.exports = { isIgnored, readIgnoreRules };
