'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { myersDiff, splitLines } = require('../src/diff');
const { mergeText } = require('../src/merge');

function applyDiff(operations) {
  return operations
    .filter((operation) => operation.type !== 'delete')
    .map((operation) => operation.line)
    .join('');
}

test('Myers diff reconstructs the target and preserves equal lines', () => {
  const before = splitLines('first\nkeep\nremove\nlast');
  const after = splitLines('first\nkeep\ninsert\nlast');
  const operations = myersDiff(before, after);

  assert.equal(applyDiff(operations), 'first\nkeep\ninsert\nlast');
  assert.deepEqual(operations.map((operation) => operation.type), [
    'equal',
    'equal',
    'delete',
    'insert',
    'equal',
  ]);
});

test('Myers diff handles empty files, additions, and deletions', () => {
  assert.deepEqual(myersDiff([], ['added\n']), [{ type: 'insert', line: 'added\n' }]);
  assert.deepEqual(myersDiff(['removed\n'], []), [{ type: 'delete', line: 'removed\n' }]);
  assert.deepEqual(myersDiff([], []), []);
});

test('Myers diff is minimal for short repeated-line inputs', () => {
  const sequences = [[]];
  for (let length = 1; length <= 3; length += 1) {
    for (let mask = 0; mask < 2 ** length; mask += 1) {
      sequences.push(Array.from({ length }, (_, index) => `${(mask >> index) & 1}`));
    }
  }
  for (const before of sequences) {
    for (const after of sequences) {
      const operations = myersDiff(before, after);
      assert.deepEqual(
        operations.filter((operation) => operation.type !== 'delete').map((operation) => operation.line),
        after,
      );
      let common = 0;
      const lengths = Array.from({ length: before.length + 1 }, () => Array(after.length + 1).fill(0));
      for (let left = 1; left <= before.length; left += 1) {
        for (let right = 1; right <= after.length; right += 1) {
          lengths[left][right] = before[left - 1] === after[right - 1]
            ? lengths[left - 1][right - 1] + 1
            : Math.max(lengths[left - 1][right], lengths[left][right - 1]);
        }
      }
      common = lengths[before.length][after.length];
      assert.equal(
        operations.filter((operation) => operation.type !== 'equal').length,
        before.length + after.length - (2 * common),
      );
    }
  }
});

test('three-way merge combines edits to separate lines', () => {
  const merged = mergeText(
    'one\ntwo\nthree\n',
    'ONE\ntwo\nthree\n',
    'one\ntwo\nTHREE\n',
  );
  assert.deepEqual(merged, { content: 'ONE\ntwo\nTHREE\n', conflicts: [] });
});

test('three-way merge preserves both sides of overlapping edits in conflict markers', () => {
  const merged = mergeText(
    'const answer = 1;\n',
    'const answer = 2;\n',
    'const answer = 3;\n',
    { ours: 'main', theirs: 'topic' },
  );
  assert.equal(merged.conflicts.length, 1);
  assert.equal(merged.content, [
    '<<<<<<< main',
    'const answer = 2;',
    '=======',
    'const answer = 3;',
    '>>>>>>> topic',
    '',
  ].join('\n'));
});

test('three-way merge does not conflict on identical edits or adjacent changes', () => {
  const identical = mergeText('one\ntwo\n', 'ONE\ntwo\n', 'ONE\ntwo\n');
  assert.deepEqual(identical, { content: 'ONE\ntwo\n', conflicts: [] });

  const adjacent = mergeText('one\ntwo\nthree\n', 'ONE\ntwo\nthree\n', 'one\nTWO\nthree\n');
  assert.deepEqual(adjacent, { content: 'ONE\nTWO\nthree\n', conflicts: [] });
});
