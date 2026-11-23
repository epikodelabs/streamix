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

/** Resolves a module-local named formula, following immutable identifier aliases. */
export function resolveModuleFormula(
  file: ts.SourceFile,
  reference: ts.Identifier,
  unwrap: (expression: ts.Expression) => ts.Expression,
): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined {
  const seen = new Set<string>();
  let name = reference.text;
  while (!seen.has(name)) {
    seen.add(name);
    let initializer: ts.Expression | undefined;
    for (const statement of file.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === name && statement.body) return statement;
      if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
      initializer = statement.declarationList.declarations.find(declaration =>
        ts.isIdentifier(declaration.name) && declaration.name.text === name)?.initializer;
      if (initializer) break;
    }
    if (!initializer) return undefined;
    const value = unwrap(initializer);
    if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) return value;
    if (!ts.isIdentifier(value)) return undefined;
    name = value.text;
  }
  return undefined;
}
