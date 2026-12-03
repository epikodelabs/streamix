"use strict";

// Vue Language Tools loads plugins from `vueCompilerOptions.plugins`. This
// plugin is deliberately small: the production Streamix compiler remains the
// authority for emitted SFC code, while the editor sees the same value shape
// for raw atom reads inside a derived callback.
module.exports = function streamixVueLanguagePlugin(ctx) {
  const ts = ctx.modules.typescript;

  const sourceMembers = new Set([
    "value", "safeValue", "previous", "disposed", "dirty", "error",
    "subscriberCount", "subscribe", "onError", "dispose",
    "next", "set", "fail", "recover", "clearError",
  ]);

  function unwrapExpression(expression) {
    while (expression && (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
        ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression) ||
        ts.isSatisfiesExpression(expression))) expression = expression.expression;
    return expression;
  }

  function transformedScript(lang, source) {
    if (!/^(?:ts|tsx|js|jsx)$/i.test(lang || "ts")) return undefined;
    const kind = /tsx|jsx/i.test(lang || "") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const file = ts.createSourceFile("streamix.vue.ts", source, ts.ScriptTarget.Latest, true, kind);
    const atomFactories = new Set();
    const derivedFactories = new Set();

    for (const statement of file.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
          !/^@epikodelabs\/streamix(?:\/|$)/.test(statement.moduleSpecifier.text)) continue;
      const bindings = statement.importClause && statement.importClause.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      for (const item of bindings.elements) {
        const imported = (item.propertyName || item.name).text;
        if (imported === "atom") atomFactories.add(item.name.text);
        if (imported === "derived") derivedFactories.add(item.name.text);
      }
    }

    const atoms = new Set();
    const findAtoms = node => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
        const initializer = unwrapExpression(node.initializer);
        if (initializer && ts.isCallExpression(initializer) && ts.isIdentifier(initializer.expression) &&
            atomFactories.has(initializer.expression.text)) atoms.add(node.name.text);
      }
      ts.forEachChild(node, findAtoms);
    };
    findAtoms(file);
    if (atoms.size === 0 || derivedFactories.size === 0) return undefined;

    const edits = [];
    const isValueRead = node => {
      const parent = node.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === node && sourceMembers.has(parent.name.text)) return false;
      if (ts.isElementAccessExpression(parent) && parent.expression === node &&
          ts.isStringLiteralLike(parent.argumentExpression) && sourceMembers.has(parent.argumentExpression.text)) return false;
      if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
      if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
      if (ts.isParameter(parent) && parent.name === node) return false;
      if (ts.isTypeReferenceNode(parent)) return false;
      return true;
    };
    const hasBinding = (binding, name) => ts.isIdentifier(binding)
      ? binding.text === name
      : binding.elements.some(element => ts.isBindingElement(element) && hasBinding(element.name, name));
    const shadowed = (node, body, name) => {
      for (let scope = node.parent; scope; scope = scope.parent) {
        if (ts.isFunctionLike(scope) && scope.parameters.some(param => hasBinding(param.name, name))) return true;
        if (ts.isBlock(scope) && scope.statements.some(statement =>
          ts.isVariableStatement(statement) && statement.declarationList.declarations.some(decl => hasBinding(decl.name, name)) ||
          ts.isFunctionDeclaration(statement) && statement.name?.text === name)) return true;
        if (scope === body) break;
      }
      return false;
    };
    // The build keeps source objects in arguments of APIs that expect a
    // source. Mirror that here so the editor does not invent `.value` reads
    // inside `pipe(atom)`, `useWritable(atom)`, or `atomRef(atom)`.
    const FREE_SOURCE_APIS = new Set(["get", "set", "read", "write", "from", "concat"]);
    const SOURCE_ARGUMENT_APIS = {
      pipe: [0], gate: [0], correlate: [0], concat: "all", from: [0],
      toAsyncIterable: [0], firstValueFrom: [0], lastValueFrom: [0],
      get: [0], set: [0], read: [0], write: [0], atomRef: [0],
      useAtomValue: [0], useWritable: [0], useIterable: [0], useScope: [0],
      useScopeMember: [0], createIterableBridge: [0], useStreamixSource: [0],
      asReadable: [0], registerWithCurrentScope: [0],
      onAtomDirtyChange: [0], onAtomEmit: [0],
    };
    const isSourceArgument = node => {
      for (let current = node, parent = current.parent; parent; current = parent, parent = parent.parent) {
        if (ts.isStatement(parent) || ts.isSourceFile(parent) || ts.isTypeNode(parent) ||
            ts.isFunctionLike(parent)) return false;
        if (!ts.isCallExpression(parent)) continue;
        const index = parent.arguments.indexOf(current);
        if (index < 0) return false;
        const callee = parent.expression;
        const name = ts.isIdentifier(callee) ? callee.text
          : ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        if (!name || (ts.isPropertyAccessExpression(callee) && FREE_SOURCE_APIS.has(name))) return false;
        const positions = SOURCE_ARGUMENT_APIS[name];
        return positions === "all" || (!!positions && positions.includes(index));
      }
      return false;
    };
    const rewriteCallback = (callback, node = callback.body) => {
      // The outer traversal will visit nested derived calls separately. Do not
      // descend here or their atom reads receive the same edit twice.
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
          derivedFactories.has(node.expression.text)) return;
      if (ts.isTypeNode(node)) return;
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        const reader = ts.isPropertyAccessExpression(callee) && ["read", "use"].includes(callee.name.text)
          ? callee.expression : callee;
        if (ts.isIdentifier(reader) && callback.parameters.some(parameter =>
          ts.isIdentifier(parameter.name) && parameter.name.text === reader.text)) return;
      }
      if (ts.isIdentifier(node) && atoms.has(node.text) && !isSourceArgument(node) &&
          isValueRead(node) && !shadowed(node, callback, node.text)) {
        const shorthand = ts.isShorthandPropertyAssignment(node.parent);
        edits.push({ start: node.getStart(file), end: node.end,
          text: shorthand ? `${node.text}: ${node.text}.value` : `${node.text}.value` });
        return;
      }
      ts.forEachChild(node, child => rewriteCallback(callback, child));
    };
    const visit = node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && derivedFactories.has(node.expression.text)) {
        const callback = unwrapExpression(node.arguments[0]);
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) rewriteCallback(callback);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
    if (edits.length === 0) return undefined;

    edits.sort((left, right) => right.start - left.start);
    let code = source;
    for (const edit of edits) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
    return ts.createSourceFile("streamix.vue.ts", code, ts.ScriptTarget.Latest, true, kind);
  }

  return {
    // API version 2.1 is supported by Vue Language Tools 2.2+ and newer.
    version: 2.1,
    name: "streamix-vue",
    compileSFCScript: transformedScript,
  };
};
