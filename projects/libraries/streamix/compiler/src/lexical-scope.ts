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
  const seen = new Set<ts.Symbol>();
  let value: ts.Expression = reference;
  while (ts.isIdentifier(value)) {
    const symbol = checker.getSymbolAtLocation(value);
    if (!symbol || seen.has(symbol)) return undefined;
    seen.add(symbol);
    const declaration = symbol.valueDeclaration;
    if (declaration && ts.isFunctionDeclaration(declaration) && declaration.body) return declaration;
    if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer ||
        (declaration.parent.flags & ts.NodeFlags.Const) === 0) return undefined;
    value = unwrap(declaration.initializer);
  }
  return ts.isArrowFunction(value) || ts.isFunctionExpression(value) ? value : undefined;
}
