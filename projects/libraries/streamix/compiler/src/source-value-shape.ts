import ts from 'typescript';

/** @internal Members exposed on a reactive source before value lowering. */
export const SOURCE_API_MEMBERS: ReadonlySet<string> = new Set([
  'value', 'safeValue', 'previous', 'disposed', 'dirty', 'error',
  'hasValue', 'peek', 'valueOr',
  'subscriberCount', 'subscribe', 'onError', 'dispose',
  'next', 'set', 'fail', 'recover', 'clearError',
]);

/** @internal A static field path rooted at a local identifier. */
export function staticFieldPath(expression: ts.Expression):
  { root: ts.Identifier; fields: readonly string[] } | undefined {
  const fields: string[] = [];
  let node = expression;
  while (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    if (node.questionDotToken) return undefined;
    if (ts.isPropertyAccessExpression(node)) fields.unshift(node.name.text);
    else if (ts.isStringLiteralLike(node.argumentExpression) && !node.argumentExpression.text.includes('.')) {
      fields.unshift(node.argumentExpression.text);
    } else return undefined;
    node = node.expression;
  }
  return ts.isIdentifier(node) && fields.length ? { root: node, fields } : undefined;
}

/** Statically named members of an authored object value. */
export function objectValueMembers(expression: ts.Expression | undefined): ReadonlySet<string> | undefined {
  while (expression && (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) ||
      ts.isSatisfiesExpression(expression) || ts.isTypeAssertionExpression(expression) ||
      ts.isNonNullExpression(expression))) {
    expression = expression.expression;
  }
  if (!expression || !ts.isObjectLiteralExpression(expression)) return undefined;
  const names = new Set<string>();
  for (const property of expression.properties) {
    const name = property.name;
    if (name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name))) names.add(name.text);
  }
  return names;
}
