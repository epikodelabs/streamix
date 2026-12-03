import ts from 'typescript';

/**
 * Inject a first-import side effect, not an enable() statement in the entry
 * body: ES module dependencies evaluate before the entry's body executes.
 * The activation subentry enables diagnostics before application imports run.
 */
const inspector = '@epikodelabs/streamix/introspection';
const activation = `${inspector}/activate`;

/** First statement after the shebang, leading comments, and directive prologue. */
export function firstStatementAfterPrologue(file: ts.SourceFile): ts.Statement | undefined {
  return file.statements.find(statement =>
    !ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression));
}

export function injectIntrospectionActivation(code: string, fileName = 'entry.tsx'): string {
  const file = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest);
  const first = firstStatementAfterPrologue(file);
  const head = first?.getStart(file) ?? code.length;
  const activations: ts.ImportDeclaration[] = [];
  const mounts = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text === activation && !statement.importClause) activations.push(statement);
    const bindings = statement.importClause?.namedBindings;
    if (statement.moduleSpecifier.text !== inspector || statement.importClause?.isTypeOnly ||
        !bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const item of bindings.elements) {
      if (!item.isTypeOnly && (item.propertyName ?? item.name).text === 'mountStreamixInspector') {
        mounts.add(item.name.text);
      }
    }
  }
  const unwrap = (expression: ts.Expression): ts.Expression => {
    while (ts.isParenthesizedExpression(expression) || ts.isAwaitExpression(expression) ||
           ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression) ||
           ts.isNonNullExpression(expression)) {
      expression = expression.expression;
    }
    return expression;
  };
  const callsMount = (expression: ts.Expression): boolean => {
    const call = unwrap(expression);
    if (!ts.isCallExpression(call)) return false;
    const callee = unwrap(call.expression);
    if (ts.isIdentifier(callee)) return mounts.has(callee.text);
    return ts.isPropertyAccessExpression(callee) && callee.name.text === 'mountStreamixInspector' &&
      ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text);
  };
  const hasMountCall = file.statements.some(statement =>
    (ts.isExpressionStatement(statement) && callsMount(statement.expression)) ||
    (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
      declaration.initializer !== undefined && callsMount(declaration.initializer))));
  if (activations.length === 1 && activations[0] === first && hasMountCall) return code;

  let body = code.slice(head);
  for (const statement of activations.reverse()) {
    body = body.slice(0, statement.getStart(file) - head) + body.slice(statement.end - head);
  }
  let imports = `import '${activation}';\n`;
  let mount = mounts.values().next().value;
  if (!hasMountCall && mount === undefined) {
    const identifiers = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) identifiers.add(node.text);
      ts.forEachChild(node, visit);
    };
    visit(file);
    mount = '__streamixMount';
    while (identifiers.has(mount)) mount += '_';
    imports += `import { mountStreamixInspector as ${mount} } from '${inspector}';\n`;
  }
  const prefix = code.slice(0, head);
  const separator = prefix && prefix !== '\uFEFF' && !/[\r\n\u2028\u2029]$/.test(prefix) ? '\n' : '';
  return `${prefix}${separator}${imports}${body}${hasMountCall ? '' : `\n${mount}();\n`}`;
}
