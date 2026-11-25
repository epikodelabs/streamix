import ts from 'typescript';

const hoistedVars = new WeakMap<ts.Node, readonly ts.VariableDeclaration[]>();

/** @internal Variables bound to this function/module, excluding nested scopes. */
export function hoistedVarDeclarations(scope: ts.Node): readonly ts.VariableDeclaration[] {
  const cached = hoistedVars.get(scope);
  if (cached) return cached;
  const body = ts.isSourceFile(scope) ? scope : ts.isFunctionLike(scope)
    ? (scope as ts.FunctionLikeDeclaration).body : undefined;
  const declarations: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node): void => {
    // Functions, class static blocks and namespaces own their var bindings.
    if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return;
    if (ts.isVariableDeclarationList(node) && (node.flags & ts.NodeFlags.BlockScoped) === 0)
      declarations.push(...node.declarations);
    ts.forEachChild(node, visit);
  };
  if (body) visit(body);
  hoistedVars.set(scope, declarations);
  return declarations;
}

const lexicalCheckers = new WeakMap<ts.SourceFile, ts.TypeChecker>();

/** @internal Bind a source file without resolving its imports. */
export function getLexicalChecker(file: ts.SourceFile): ts.TypeChecker {
  const cached = lexicalCheckers.get(file);
  if (cached) return cached;
  const options = { noLib: true, noResolve: true, types: [] };
  const host: ts.CompilerHost = {
    getSourceFile: name => name === file.fileName ? file : undefined,
    getDefaultLibFileName: () => '',
    getCurrentDirectory: () => '',
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: name => name === file.fileName,
    readFile: name => name === file.fileName ? file.text : undefined,
    writeFile: () => {},
  };
  const checker = ts.createProgram([file.fileName], options, host).getTypeChecker();
  lexicalCheckers.set(file, checker);
  return checker;
}

/** Resolve function declarations and immutable aliases in their lexical scope. */
export function resolveNamedFormula(
  reference: ts.Identifier,
  unwrap: (expression: ts.Expression) => ts.Expression,
  checker = getLexicalChecker(reference.getSourceFile()),
): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined {
  return resolveFormulaSymbol(checker.getSymbolAtLocation(reference), unwrap, checker);
}

const binaryArithmeticOperators = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.PlusToken, ts.SyntaxKind.MinusToken, ts.SyntaxKind.AsteriskToken,
  ts.SyntaxKind.AsteriskAsteriskToken, ts.SyntaxKind.SlashToken, ts.SyntaxKind.PercentToken,
  ts.SyntaxKind.LessThanLessThanToken, ts.SyntaxKind.GreaterThanGreaterThanToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken, ts.SyntaxKind.AmpersandToken,
  ts.SyntaxKind.BarToken, ts.SyntaxKind.CaretToken,
]);

function isTransparentExpression(node: ts.Node): node is ts.ParenthesizedExpression | ts.AsExpression |
  ts.TypeAssertion | ts.NonNullExpression | ts.SatisfiesExpression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node);
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  while (isTransparentExpression(expression)) expression = expression.expression;
  return expression;
}

/** @internal The outermost expression with the same runtime value after casts and parentheses. */
export function outerExpression(expression: ts.Expression): ts.Expression {
  while (isTransparentExpression(expression.parent) && expression.parent.expression === expression) {
    expression = expression.parent;
  }
  return expression;
}

/** @internal True when an expression is used directly as an arithmetic operand. */
export function isArithmeticOperand(expression: ts.Expression): boolean {
  const operand = outerExpression(expression);
  const parent = operand.parent;
  if (ts.isBinaryExpression(parent) && (parent.left === operand || parent.right === operand)) {
    return binaryArithmeticOperators.has(parent.operatorToken.kind);
  }
  return ts.isPrefixUnaryExpression(parent) && parent.operand === operand &&
    (parent.operator === ts.SyntaxKind.PlusToken || parent.operator === ts.SyntaxKind.MinusToken ||
     parent.operator === ts.SyntaxKind.TildeToken);
}

function isConsoleLog(call: ts.CallExpression, checker: ts.TypeChecker): boolean {
  const callee = unwrapExpression(call.expression);
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'log') return false;
  const console = unwrapExpression(callee.expression);
  return ts.isIdentifier(console) && console.text === 'console' &&
    !checker.getSymbolAtLocation(console)?.declarations?.some(declaration => !declaration.getSourceFile().isDeclarationFile);
}

/** @internal True for a direct value logged through the global console. */
export function isConsoleLogArgument(expression: ts.Expression, checker: ts.TypeChecker): boolean {
  const argument = outerExpression(expression);
  const call = argument.parent;
  return ts.isCallExpression(call) && call.arguments.some(value => value === argument) && isConsoleLog(call, checker);
}

/** @internal Collect console arguments in callbacks passed to named framework APIs. */
export function findCallbackLogArguments(
  file: ts.SourceFile,
  moduleName: string,
  apis: readonly string[],
  checker = getLexicalChecker(file),
): ReadonlySet<ts.Expression> {
  const imports = new Set<ts.Symbol>();
  const namespaces = new Set<ts.Symbol>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== moduleName || statement.importClause?.isTypeOnly) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const importName of bindings.elements) {
        const symbol = checker.getSymbolAtLocation(importName.name);
        if (symbol && !importName.isTypeOnly && apis.includes((importName.propertyName ?? importName.name).text)) {
          imports.add(symbol);
        }
      }
    } else if (bindings && ts.isNamespaceImport(bindings)) {
      const symbol = checker.getSymbolAtLocation(bindings.name);
      if (symbol) namespaces.add(symbol);
    }
  }
  const argumentsToLower = new Set<ts.Expression>();
  if (!imports.size && !namespaces.size) return argumentsToLower;

  const isFrameworkApi = (expression: ts.Expression): boolean => {
    const callee = unwrapExpression(expression);
    if (ts.isIdentifier(callee)) return imports.has(checker.getSymbolAtLocation(callee)!);
    return ts.isPropertyAccessExpression(callee) && apis.includes(callee.name.text) &&
      ts.isIdentifier(callee.expression) && namespaces.has(checker.getSymbolAtLocation(callee.expression)!);
  };
  const collectLogs = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isConsoleLog(node, checker)) {
      for (const argument of node.arguments) argumentsToLower.add(unwrapExpression(argument));
    }
    ts.forEachChild(node, collectLogs);
  };
  const callbacksOf = (argument: ts.Expression): readonly ts.FunctionLikeDeclaration[] => {
    const callback = ts.isIdentifier(argument)
      ? resolveNamedFormula(argument, unwrapExpression, checker)
      : argument;
    if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback) ||
        ts.isFunctionDeclaration(callback))) {
      return [callback];
    }
    // Angular's afterNextRender also accepts a phase object such as
    // `{ read: () => ..., write: () => ... }`. Its function properties run in
    // the same framework callback context.
    if (moduleName === '@angular/core' && ts.isObjectLiteralExpression(argument)) {
      const callbacks: ts.FunctionLikeDeclaration[] = [];
      for (const property of argument.properties) {
        if (!ts.isPropertyAssignment(property)) continue;
        const value = unwrapExpression(property.initializer);
        const resolved = ts.isIdentifier(value)
          ? resolveNamedFormula(value, unwrapExpression, checker)
          : value;
        if (resolved && (ts.isArrowFunction(resolved) || ts.isFunctionExpression(resolved) ||
            ts.isFunctionDeclaration(resolved))) {
          callbacks.push(resolved);
        }
      }
      return callbacks;
    }
    return [];
  };
  const visited = new Set<ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments[0] && isFrameworkApi(node.expression)) {
      for (const callback of callbacksOf(unwrapExpression(node.arguments[0]))) {
        if (!callback.body || visited.has(callback)) continue;
        visited.add(callback);
        collectLogs(callback.body);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return argumentsToLower;
}

function resolveFormulaSymbol(
  initial: ts.Symbol | undefined,
  unwrap: (expression: ts.Expression) => ts.Expression,
  checker: ts.TypeChecker,
): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined {
  const seen = new Set<ts.Symbol>();
  let symbol = initial;
  while (symbol && !seen.has(symbol)) {
    seen.add(symbol);
    const declaration = symbol.valueDeclaration;
    if (declaration && ts.isFunctionDeclaration(declaration) && declaration.body) return declaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
        (declaration.parent.flags & ts.NodeFlags.Const) === 0) return undefined;
    const value = unwrap(declaration.initializer);
    if (!ts.isIdentifier(value)) {
      return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : undefined;
    }
    symbol = checker.getSymbolAtLocation(value);
  }
  return undefined;
}

/** @internal Named callbacks whose declarations can be lowered without changing ordinary calls. */
export function findLocalFormulaCallbacks(
  file: ts.SourceFile,
  unwrap: (expression: ts.Expression) => ts.Expression,
  isDerivedCall: (node: ts.Node) => node is ts.CallExpression,
  checker = getLexicalChecker(file),
): ReadonlySet<ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration> {
  const safeReferences = new Set<ts.Identifier>();
  const callbacks = new Set<ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration>();
  const collect = (node: ts.Node): void => {
    if (isDerivedCall(node) && node.arguments[0]) {
      const argument = unwrap(node.arguments[0]);
      if (ts.isIdentifier(argument)) {
        const callback = resolveNamedFormula(argument, unwrap, checker);
        if (callback) {
          safeReferences.add(argument);
          callbacks.add(callback);
        }
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (node.parent.flags & ts.NodeFlags.Const) !== 0) {
      const initializer = unwrap(node.initializer);
      if (ts.isIdentifier(initializer)) safeReferences.add(initializer);
    }
    ts.forEachChild(node, collect);
  };
  collect(file);
  if (!callbacks.size) return callbacks;

  const scanned = new Map<ts.Symbol, ReturnType<typeof resolveNamedFormula>>();
  const checkUses = (node: ts.Node): void => {
    if (!callbacks.size || ts.isTypeNode(node)) return;
    if (ts.isIdentifier(node) && !safeReferences.has(node)) {
      const parent = node.parent;
      const declaration = (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent)) && parent.name === node;
      const statement = ts.isVariableDeclaration(parent) ? parent.parent.parent : parent;
      const exported = ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(modifier =>
        modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword);
      if (!declaration || exported) {
        const symbol = ts.isExportSpecifier(parent)
          ? checker.getExportSpecifierLocalTargetSymbol(parent)
          : ts.isShorthandPropertyAssignment(parent) && parent.name === node
            ? checker.getShorthandAssignmentValueSymbol(parent)
            : checker.getSymbolAtLocation(node);
        if (symbol) {
          if (!scanned.has(symbol)) scanned.set(symbol, resolveFormulaSymbol(symbol, unwrap, checker));
          const callback = scanned.get(symbol);
          if (callback) callbacks.delete(callback);
        }
      }
    }
    ts.forEachChild(node, checkUses);
  };
  checkUses(file);
  return callbacks;
}
