'use strict';

const { editsFromDiff, myersDiff, splitLines } = require('./diff');

function sameEdit(left, right) {
  return left.start === right.start
    && left.end === right.end
    && left.replacement.length === right.replacement.length
    && left.replacement.every((line, index) => line === right.replacement[index]);
}

function editsConflict(left, right) {
  if (left.start === left.end && right.start === right.end) {
    return left.start === right.start;
  }
  if (left.start === left.end) {
    return left.start > right.start && left.start < right.end;
  }
  if (right.start === right.end) {
    return right.start > left.start && right.start < left.end;
  }
  return left.start < right.end && right.start < left.end;
}

function renderRange(base, start, end, edits) {
  const output = [];
  let cursor = start;
  for (const edit of edits.slice().sort((left, right) => left.start - right.start || left.end - right.end)) {
    output.push(...base.slice(cursor, edit.start), ...edit.replacement);
    cursor = Math.max(cursor, edit.end);
  }
  output.push(...base.slice(cursor, end));
  return output;
}

function ensureTrailingNewline(lines) {
  if (lines.length === 0 || lines[lines.length - 1].endsWith('\n')) {
    return lines.join('');
  }
  return `${lines.join('')}\n`;
}

function mergeText(baseText, oursText, theirsText, labels = {}) {
  const base = splitLines(baseText);
  const oursEdits = editsFromDiff(myersDiff(base, splitLines(oursText)))
    .map((edit) => ({ ...edit, side: 'ours' }));
  const theirsEdits = editsFromDiff(myersDiff(base, splitLines(theirsText)))
    .map((edit) => ({ ...edit, side: 'theirs' }));

  const allEdits = [];
  for (const edit of [...oursEdits, ...theirsEdits]) {
    const duplicate = allEdits.find((existing) => sameEdit(existing, edit));
    if (!duplicate) {
      allEdits.push(edit);
    }
  }

  const parents = allEdits.map((_, index) => index);
  function find(index) {
    if (parents[index] !== index) {
      parents[index] = find(parents[index]);
    }
    return parents[index];
  }
  function union(left, right) {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) {
      parents[rightRoot] = leftRoot;
    }
  }

  for (let left = 0; left < allEdits.length; left += 1) {
    for (let right = left + 1; right < allEdits.length; right += 1) {
      if (allEdits[left].side !== allEdits[right].side
        && editsConflict(allEdits[left], allEdits[right])) {
        union(left, right);
      }
    }
  }

  const components = new Map();
  for (let index = 0; index < allEdits.length; index += 1) {
    const root = find(index);
    if (!components.has(root)) {
      components.set(root, []);
    }
    components.get(root).push(allEdits[index]);
  }

  const events = [];
  for (const edits of components.values()) {
    const sides = new Set(edits.map((edit) => edit.side));
    const start = Math.min(...edits.map((edit) => edit.start));
    const end = Math.max(...edits.map((edit) => edit.end));
    if (sides.size === 1) {
      events.push({ start, end, edits, conflict: false });
    } else {
      events.push({ start, end, edits, conflict: true });
    }
  }
  events.sort((left, right) => left.start - right.start || left.end - right.end);

  const output = [];
  const conflicts = [];
  let cursor = 0;
  for (const event of events) {
    output.push(...base.slice(cursor, event.start));
    if (!event.conflict) {
      const edit = event.edits[0];
      output.push(...edit.replacement);
    } else {
      const ours = renderRange(
        base,
        event.start,
        event.end,
        event.edits.filter((edit) => edit.side === 'ours'),
      );
      const theirs = renderRange(
        base,
        event.start,
        event.end,
        event.edits.filter((edit) => edit.side === 'theirs'),
      );
      if (ours.every((line, index) => line === theirs[index]) && ours.length === theirs.length) {
        output.push(...ours);
      } else {
        const oursLabel = labels.ours || 'HEAD';
        const theirsLabel = labels.theirs || 'other';
        output.push(`<<<<<<< ${oursLabel}\n`);
        output.push(ensureTrailingNewline(ours));
        output.push('=======\n');
        output.push(ensureTrailingNewline(theirs));
        output.push(`>>>>>>> ${theirsLabel}\n`);
        conflicts.push({ start: event.start, end: event.end });
      }
    }
    cursor = Math.max(cursor, event.end);
  }
  output.push(...base.slice(cursor));
  return { content: output.join(''), conflicts };
}

module.exports = { mergeText };
