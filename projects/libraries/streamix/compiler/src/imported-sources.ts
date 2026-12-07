import ts from 'typescript';

/**
 * Local names of reactive sources imported from another module.
 *
 * The proof is structural and conservative: the imported type must expose a
 * `value` property and a callable `subscribe` property, and an `any`/`unknown`
 * binding never counts. `@epikodelabs/streamix` imports are excluded because
 * those are factories, not sources.
 */
export function collectImportedReactiveSources(
  file: ts.SourceFile,
  checker?: ts.TypeChecker,
): Set<string> {
  const names = new Set<string>();
  if (!checker) return names;
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        /^@epikodelabs\/streamix(?:\/|$)/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    const candidates: ts.Identifier[] = [];
    if (clause.name) candidates.push(clause.name);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      candidates.push(...clause.namedBindings.elements.map(element => element.name));
    }
    for (const identifier of candidates) {
      const type = checker.getTypeAtLocation(identifier);
      if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) continue;
      const value = type.getProperty('value');
      const subscribe = type.getProperty('subscribe');
      if (!value || !subscribe) continue;
      const subscriptionType = checker.getTypeOfSymbolAtLocation(subscribe, identifier);
      if (subscriptionType.getCallSignatures().length > 0) names.add(identifier.text);
    }
  }
  return names;
}
