#!/usr/bin/env node
'use strict';

const { run } = require('../src/cli');

try {
  run(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`semgit: ${error.message}\n`);
  process.exitCode = 1;
}
