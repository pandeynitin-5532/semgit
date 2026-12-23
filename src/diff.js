'use strict';

function myersDiff(before, after) {
  const maximum = before.length + after.length;
  const frontier = new Map([[1, 0]]);
  const trace = [];

  for (let distance = 0; distance <= maximum; distance += 1) {
    trace.push(new Map(frontier));
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let x;
      if (diagonal === -distance
        || (diagonal !== distance
          && (frontier.get(diagonal - 1) ?? -1) < (frontier.get(diagonal + 1) ?? -1))) {
        x = frontier.get(diagonal + 1) ?? 0;
      } else {
        x = (frontier.get(diagonal - 1) ?? 0) + 1;
      }
      let y = x - diagonal;
      while (x < before.length && y < after.length && before[x] === after[y]) {
        x += 1;
        y += 1;
      }
      frontier.set(diagonal, x);
      if (x >= before.length && y >= after.length) {
        return backtrack(trace, before, after);
      }
    }
  }
  throw new Error('Unable to compute diff');
}

function backtrack(trace, before, after) {
  let x = before.length;
  let y = after.length;
  const operations = [];

  for (let distance = trace.length - 1; distance >= 0; distance -= 1) {
    const frontier = trace[distance];
    const diagonal = x - y;
    let previousDiagonal;
    if (diagonal === -distance
      || (diagonal !== distance
        && (frontier.get(diagonal - 1) ?? -1) < (frontier.get(diagonal + 1) ?? -1))) {
      previousDiagonal = diagonal + 1;
    } else {
      previousDiagonal = diagonal - 1;
    }
    const previousX = frontier.get(previousDiagonal) ?? 0;
    const previousY = previousX - previousDiagonal;
    while (x > previousX && y > previousY) {
      operations.push({ type: 'equal', line: before[x - 1] });
      x -= 1;
      y -= 1;
    }
    if (distance === 0) {
      break;
    }
    if (x === previousX) {
      operations.push({ type: 'insert', line: after[y - 1] });
      y -= 1;
    } else {
      operations.push({ type: 'delete', line: before[x - 1] });
      x -= 1;
    }
  }
  return operations.reverse();
}

function splitLines(text) {
  if (text.length === 0) {
    return [];
  }
  return text.match(/[^\n]*\n|[^\n]+$/g) || [];
}

function editsFromDiff(operations) {
  const edits = [];
  let baseLine = 0;
  let active = null;

  function flush() {
    if (active) {
      edits.push(active);
      active = null;
    }
  }

  for (const operation of operations) {
    if (operation.type === 'equal') {
      flush();
      baseLine += 1;
      continue;
    }
    if (!active) {
      active = { start: baseLine, end: baseLine, replacement: [] };
    }
    if (operation.type === 'delete') {
      baseLine += 1;
      active.end = baseLine;
    } else {
      active.replacement.push(operation.line);
    }
  }
  flush();
  return edits;
}

module.exports = { editsFromDiff, myersDiff, splitLines };
