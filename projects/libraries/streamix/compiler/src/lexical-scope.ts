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

/** @internal True when an expression is used directly as an arithmetic operand. */
export function isArithmeticOperand(expression: ts.Expression): boolean {
  let operand = expression;
  let parent = operand.parent;
  while ((ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) ||
          ts.isTypeAssertionExpression(parent) || ts.isNonNullExpression(parent) ||
          ts.isSatisfiesExpression(parent)) && parent.expression === operand) {
    operand = parent;
    parent = operand.parent;
  }
  if (ts.isBinaryExpression(parent) && (parent.left === operand || parent.right === operand)) {
    return binaryArithmeticOperators.has(parent.operatorToken.kind);
  }
  return ts.isPrefixUnaryExpression(parent) && parent.operand === operand &&
    (parent.operator === ts.SyntaxKind.PlusToken || parent.operator === ts.SyntaxKind.MinusToken ||
     parent.operator === ts.SyntaxKind.TildeToken);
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
