'use strict';

const parser = require('@babel/parser');

function parseProgram(source) {
  try {
    const ast = parser.parse(source, {
      sourceType: 'unambiguous',
      plugins: ['jsx', 'decorators-legacy', 'classProperties'],
    });
    if (ast.program.interpreter) {
      return null;
    }
    return ast.program;
  } catch (error) {
    if (error.code === 'BABEL_PARSER_SYNTAX_ERROR') {
      return null;
    }
    throw error;
  }
}

function declarationInfo(node) {
  let declaration = node;
  if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
    if (!node.declaration) {
      return null;
    }
    declaration = node.declaration;
  }
  if (declaration.type === 'FunctionDeclaration' && declaration.id) {
    return { type: 'function', name: declaration.id.name };
  }
  if (declaration.type === 'ClassDeclaration' && declaration.id) {
    return { type: 'class', name: declaration.id.name };
  }
  if (declaration.type === 'VariableDeclaration' && declaration.declarations.length === 1) {
    const item = declaration.declarations[0];
    if (item.id.type !== 'Identifier' || !item.init) {
      return null;
    }
    if (item.init.type === 'ArrowFunctionExpression' || item.init.type === 'FunctionExpression') {
      return { type: 'function', name: item.id.name };
    }
    if (item.init.type === 'ClassExpression') {
      return { type: 'class', name: item.id.name };
    }
  }
  return null;
}

function extractUnits(source) {
  const program = parseProgram(source);
  if (!program) {
    return null;
  }
  const units = new Map();
  const order = [];
  const otherStatements = [];
  const ranges = [];
  const comments = program.comments || [];
  if (comments.some((comment) => !program.body.some((node) => (
    comment.start >= node.start && comment.end <= node.end
  )))) {
    return null;
  }
  let otherIndex = 0;

  for (const node of program.body) {
    let type;
    let key;
    if (node.type === 'ImportDeclaration') {
      if (node.attributes?.length) {
        return null;
      }
      type = 'import';
      key = `import:${node.source.value}`;
    } else {
      const declaration = declarationInfo(node);
      if (declaration) {
        type = declaration.type;
        key = `${type}:${declaration.name}`;
      } else {
        type = 'other';
        key = `other:${otherIndex}`;
        otherIndex += 1;
      }
    }

    if (units.has(key)) {
      return null;
    }
    const unit = {
      key,
      type,
      sourceText: source.slice(node.start, node.end),
      node,
      source,
      hasComments: comments.some((comment) => comment.start >= node.start && comment.end <= node.end),
    };
    units.set(key, unit);
    order.push(key);
    ranges.push({ key, start: node.start, end: node.end });
    if (type === 'other') {
      otherStatements.push(unit.sourceText);
    }
  }

  const gaps = new Map();
  for (let index = 0; index < ranges.length; index += 1) {
    const current = ranges[index];
    const next = ranges[index + 1];
    gaps.set(current.key, next ? source.slice(current.end, next.start) : '');
  }
  return {
    units,
    order,
    gaps,
    otherStatements,
    prefix: ranges.length ? source.slice(0, ranges[0].start) : source,
    suffix: ranges.length ? source.slice(ranges[ranges.length - 1].end) : '',
  };
}

function chooseText(baseText, oursText, theirsText) {
  if (oursText === theirsText) {
    return { supported: true, text: oursText };
  }
  if (oursText === baseText) {
    return { supported: true, text: theirsText };
  }
  if (theirsText === baseText) {
    return { supported: true, text: oursText };
  }
  return { supported: false, text: null };
}

function importedName(specifier) {
  if (specifier.type === 'ImportDefaultSpecifier') {
    return 'default';
  }
  if (specifier.type === 'ImportNamespaceSpecifier') {
    return '*';
  }
  return specifier.imported.name === undefined
    ? specifier.imported.value
    : specifier.imported.name;
}

function importSpecifiers(unit) {
  const result = new Map();
  for (const specifier of unit.node.specifiers) {
    const key = specifier.type === 'ImportDefaultSpecifier'
      ? 'default'
      : specifier.type === 'ImportNamespaceSpecifier'
        ? 'namespace'
        : `named:${importedName(specifier)}`;
    if (result.has(key)) {
      return null;
    }
    result.set(key, unit.source.slice(specifier.start, specifier.end));
  }
  return result;
}

function mergeImports(baseUnit, oursUnit, theirsUnit) {
  const units = [baseUnit, oursUnit, theirsUnit].filter(Boolean);
  if (units.some((unit) => unit.node.type !== 'ImportDeclaration'
    || unit.node.attributes?.length
    || unit.hasComments)) {
    return { supported: false, text: null };
  }
  if (baseUnit && (!oursUnit || !theirsUnit)) {
    const remaining = oursUnit || theirsUnit;
    if (remaining && remaining.sourceText !== baseUnit.sourceText) {
      return { supported: false, text: null };
    }
  }
  const importKinds = new Set(units.map((unit) => unit.node.importKind || 'value'));
  if (importKinds.size !== 1) {
    return { supported: false, text: null };
  }

  const baseSpecs = baseUnit ? importSpecifiers(baseUnit) : new Map();
  const oursSpecs = oursUnit ? importSpecifiers(oursUnit) : new Map();
  const theirsSpecs = theirsUnit ? importSpecifiers(theirsUnit) : new Map();
  if (!baseSpecs || !oursSpecs || !theirsSpecs) {
    return { supported: false, text: null };
  }
  const selected = new Map();
  const specifierKeys = new Set([...baseSpecs.keys(), ...oursSpecs.keys(), ...theirsSpecs.keys()]);
  for (const key of specifierKeys) {
    const result = chooseText(baseSpecs.get(key) ?? null, oursSpecs.get(key) ?? null, theirsSpecs.get(key) ?? null);
    if (!result.supported) {
      return { supported: false, text: null };
    }
    if (result.text !== null) {
      selected.set(key, result.text);
    }
  }

  const specifierOrder = [];
  for (const unit of [oursUnit, theirsUnit]) {
    if (!unit) {
      continue;
    }
    for (const specifier of unit.node.specifiers) {
      const key = specifier.type === 'ImportDefaultSpecifier'
        ? 'default'
        : specifier.type === 'ImportNamespaceSpecifier'
          ? 'namespace'
          : `named:${importedName(specifier)}`;
      if (selected.has(key) && !specifierOrder.includes(key)) {
        specifierOrder.push(key);
      }
    }
  }
  const defaultSpecifier = selected.get('default');
  const namespaceSpecifier = selected.get('namespace');
  const namedSpecifiers = specifierOrder
    .filter((key) => key.startsWith('named:'))
    .map((key) => selected.get(key));
  const parts = [];
  if (defaultSpecifier) {
    parts.push(defaultSpecifier);
  }
  if (namespaceSpecifier) {
    parts.push(namespaceSpecifier);
  }
  if (namedSpecifiers.length) {
    parts.push(`{ ${namedSpecifiers.join(', ')} }`);
  }
  const template = oursUnit || theirsUnit || baseUnit;
  const sourceLiteral = template.source.slice(template.node.source.start, template.node.source.end);
  const importKind = template.node.importKind === 'type' ? ' type' : '';
  const semicolon = template.sourceText.trimEnd().endsWith(';') ? ';' : '';
  if (!parts.length) {
    return { supported: true, text: `import${importKind} ${sourceLiteral}${semicolon}` };
  }
  return { supported: true, text: `import${importKind} ${parts.join(', ')} from ${sourceLiteral}${semicolon}` };
}

function sameOrder(left, right) {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

function insertMissingOrder(primaryOrder, secondaryOrder, contentByKey) {
  const result = primaryOrder.filter((key) => contentByKey.has(key));
  for (let index = 0; index < secondaryOrder.length; index += 1) {
    const key = secondaryOrder[index];
    if (!contentByKey.has(key) || result.includes(key)) {
      continue;
    }
    let next = index + 1;
    while (next < secondaryOrder.length && !result.includes(secondaryOrder[next])) {
      next += 1;
    }
    if (next < secondaryOrder.length) {
      result.splice(result.indexOf(secondaryOrder[next]), 0, key);
      continue;
    }
    let previous = index - 1;
    while (previous >= 0 && !result.includes(secondaryOrder[previous])) {
      previous -= 1;
    }
    if (previous >= 0) {
      result.splice(result.indexOf(secondaryOrder[previous]) + 1, 0, key);
    } else {
      result.push(key);
    }
  }
  return result;
}

function semanticMerge(baseText, oursText, theirsText) {
  const base = extractUnits(baseText);
  const ours = extractUnits(oursText);
  const theirs = extractUnits(theirsText);
  if (!base || !ours || !theirs
    || !sameOrder(base.otherStatements, ours.otherStatements)
    || !sameOrder(base.otherStatements, theirs.otherStatements)) {
    return null;
  }

  const keys = new Set([...base.units.keys(), ...ours.units.keys(), ...theirs.units.keys()]);
  const baseImports = [...base.units.entries()]
    .filter(([, unit]) => unit.type === 'import')
    .map(([key]) => key);
  const newOursImports = [...ours.units.entries()]
    .filter(([key, unit]) => unit.type === 'import' && !base.units.has(key))
    .map(([key]) => key);
  const newTheirsImports = [...theirs.units.entries()]
    .filter(([key, unit]) => unit.type === 'import' && !base.units.has(key))
    .map(([key]) => key);
  for (const key of baseImports) {
    if (!ours.units.has(key) && !theirs.units.has(key)
      && newOursImports.some((oursKey) => !newTheirsImports.includes(oursKey))
      && newTheirsImports.some((theirsKey) => !newOursImports.includes(theirsKey))) {
      return null;
    }
  }
  const contentByKey = new Map();
  for (const key of keys) {
    const baseUnit = base.units.get(key);
    const oursUnit = ours.units.get(key);
    const theirsUnit = theirs.units.get(key);
    const baseValue = baseUnit?.sourceText ?? null;
    const oursValue = oursUnit?.sourceText ?? null;
    const theirsValue = theirsUnit?.sourceText ?? null;
    let result = chooseText(baseValue, oursValue, theirsValue);
    if (!result.supported && key.startsWith('import:')) {
      result = mergeImports(baseUnit, oursUnit, theirsUnit);
    }
    if (!result.supported) {
      return null;
    }
    if (result.text !== null) {
      contentByKey.set(key, result.text);
    }
  }

  const baseKeys = base.order.filter((key) => contentByKey.has(key)
    && ours.units.has(key) && theirs.units.has(key));
  const oursBaseOrder = ours.order.filter((key) => baseKeys.includes(key));
  const theirsBaseOrder = theirs.order.filter((key) => baseKeys.includes(key));
  const oursMoved = !sameOrder(oursBaseOrder, baseKeys);
  const theirsMoved = !sameOrder(theirsBaseOrder, baseKeys);
  if (oursMoved && theirsMoved && !sameOrder(oursBaseOrder, theirsBaseOrder)) {
    return null;
  }
  const primary = theirsMoved && !oursMoved ? theirs : ours;
  const secondary = primary === ours ? theirs : ours;
  const order = insertMissingOrder(primary.order, secondary.order, contentByKey);
  if (order.length !== contentByKey.size) {
    return null;
  }

  let content = primary.prefix;
  for (const key of order) {
    content += contentByKey.get(key);
    if (primary.gaps.has(key)) {
      content += primary.gaps.get(key);
    } else if (secondary.gaps.has(key)) {
      content += secondary.gaps.get(key);
    } else {
      content += '\n';
    }
  }
  content += primary.suffix;
  return parseProgram(content) ? content : null;
}

module.exports = { semanticMerge };
