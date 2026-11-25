import ts from 'typescript';
import { createTokenSourceMap, findAssignmentTarget, findLocalFormulaCallbacks, getLexicalChecker, hoistedVarDeclarations, isArithmeticOperand, isConsoleLogArgument, objectValueMembers, resolveNamedFormula, sourceArgumentIndexes, staticFieldPath } from '@epikodelabs/streamix/compiler';

/**
 * Members that belong to the source object itself. Appending `.value` before
 * one of them would read the wrong API (`source.value.set(...)`) or unwrap
 * twice (`source.value.safeValue`).
 */
const SOURCE_API_MEMBERS = new Set([
  "value", "safeValue", "previous", "disposed", "dirty", "error",
  "hasValue", "peek", "valueOr",
  "subscriberCount", "subscribe", "onError", "dispose",
  "next", "set", "fail", "recover", "clearError",
]);
const WRITE_ATOM_FIELD = "__streamixWriteAtomField";

function explicitValueReceiver(node: ts.Node): ts.Expression | undefined {
  if (ts.isPropertyAccessExpression(node) && node.name.text === "value" ||
      ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === "value") return unwrapCast(node.expression);
  return undefined;
}

/**
 * True when the expression reads a source API member rather than the
 * source's value. Ordinary value methods (`items.map(...)`) and literal
 * indexes (`items[0]`) still read the value; a non-literal element access
 * is ambiguous and stays raw.
 */
function isSourceApiMemberAccess(
  node: ts.Node,
  isReactiveReceiver: (expression: ts.Expression) => boolean,
  hasValueMember?: (expression: ts.Expression, name: string) => boolean,
): boolean {
  const isSourceMember = (receiver: ts.Expression, name: string): boolean =>
    SOURCE_API_MEMBERS.has(name) && isReactiveReceiver(receiver) &&
    (name === 'value' || !hasValueMember?.(receiver, name));
  if (ts.isPropertyAccessExpression(node)) {
    return isSourceMember(node.expression, node.name.text);
  }
  if (ts.isElementAccessExpression(node)) {
    const argument = node.argumentExpression;
    return !!argument && ts.isStringLiteralLike(argument) &&
      isSourceMember(node.expression, argument.text);
  }
  return false;
}

export interface ReactJsxTransformResult {
  /** Transformed TypeScript/TSX source. */
  readonly code: string;
  /** Number of reactive JSX bindings introduced by the transform. */
  readonly bindingCount: number;
  /** Diagnostics for syntax that cannot receive a safe implicit rewrite. */
  readonly diagnostics: readonly ReactJsxDiagnostic[];
  /** Original-source map with generated-binding and preserved-token anchors. */
  readonly sourceMap?: ReactJsxSourceMap;
}

/** Optional semantic context supplied by hosts that own a TypeScript Program. */
export interface ReactJsxTransformOptions {
  /** Resolves imported/re-exported Streamix factories by TypeScript symbol. */
  readonly program?: ts.Program;
}

export interface ReactJsxSourceMap {
  readonly version: 3;
  readonly file: string;
  readonly sources: readonly string[];
  readonly sourcesContent: readonly string[];
  readonly names: readonly string[];
  readonly mappings: string;
}

export interface ReactJsxDiagnostic {
  readonly category: "error" | "warning";
  readonly message: string;
  readonly start: number;
  readonly length: number;
}

/** Formats compiler diagnostics with a source location and a one-line frame. */
export function formatReactJsxDiagnostics(
  source: string,
  fileName: string,
  diagnostics: readonly ReactJsxDiagnostic[],
): string {
  const lines = source.split(/\r\n|\r|\n/);
  return diagnostics.map(diagnostic => {
    let offset = 0;
    let lineIndex = 0;
    while (lineIndex < lines.length) {
      const newline = source.startsWith("\r\n", offset + lines[lineIndex].length) ? 2 :
        /[\r\n]/.test(source[offset + lines[lineIndex].length] ?? "") ? 1 : 0;
      if (offset + lines[lineIndex].length + newline > diagnostic.start) break;
      offset += lines[lineIndex].length + newline;
      lineIndex++;
    }
    const column = diagnostic.start - offset;
    const line = lines[lineIndex] ?? "";
    return `${fileName}:${lineIndex + 1}:${column + 1} - ${diagnostic.category}: ${diagnostic.message}\n` +
      `  ${line}\n  ${" ".repeat(Math.max(0, column))}^`;
  }).join("\n");
}

/**
 * Compiles Streamix value syntax inside React function components.
 *
 * A locally declared `atom()` may be used as a value in a direct JSX child or
 * property (`{count}`), and assignments to it (`count = next`) become
 * `count.next(next)`. A locally declared `scope()` gets the analogous JSX
 * shorthand: `{state.title}` becomes a subscription to `state.get("title")`.
 *
 * The generated hook calls are static and are inserted immediately after the
 * relevant atom/scope declarations, preserving React's Rules of Hooks.
 */
function isAtomWriteOperator(kind: ts.SyntaxKind): boolean {
  return kind === ts.SyntaxKind.EqualsToken || kind === ts.SyntaxKind.PlusEqualsToken ||
    kind === ts.SyntaxKind.MinusEqualsToken || kind === ts.SyntaxKind.AsteriskEqualsToken ||
    kind === ts.SyntaxKind.SlashEqualsToken || kind === ts.SyntaxKind.PercentEqualsToken ||
    kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken || kind === ts.SyntaxKind.AmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarEqualsToken || kind === ts.SyntaxKind.CaretEqualsToken ||
    kind === ts.SyntaxKind.LessThanLessThanEqualsToken || kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken ||
    kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken || kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken;
}

function isNamePosition(node: ts.Identifier): boolean {
  const p = node.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === node) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true;
  if (ts.isShorthandPropertyAssignment(p) && p.name === node) return true;
  if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) ||
       ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p)) && p.name === node) return true;
  if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) ||
       ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) && p.name === node) return true;
  return false;
}
function boundNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) { out.add(name.text); return; }
  for (const part of name.elements) if (!ts.isOmittedExpression(part)) boundNames(part.name, out);
}
function scopeBinds(node: ts.Node, name: string): boolean {
  const names = new Set<string>();
  if (ts.isFunctionLike(node)) for (const param of node.parameters) boundNames(param.name, names);
  if ((ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isClassLike(node)) && node.name)
    names.add(node.name.text);
  for (const declaration of hoistedVarDeclarations(node)) boundNames(declaration.name, names);
  if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseBlock(node)) {
    const statements = ts.isCaseBlock(node) ? node.clauses.flatMap(clause => [...clause.statements]) : node.statements;
    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt)) for (const declaration of stmt.declarationList.declarations) boundNames(declaration.name, names);
      if (ts.isFunctionDeclaration(stmt) && stmt.name) names.add(stmt.name.text);
      if (ts.isClassDeclaration(stmt) && stmt.name) names.add(stmt.name.text);
    }
  }
  if (ts.isArrowFunction(node) && ts.isExpression(node.body)) { /* parameters already checked */ }
  if (ts.isCatchClause(node) && node.variableDeclaration) boundNames(node.variableDeclaration.name, names);
  if ((ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) &&
      node.initializer && ts.isVariableDeclarationList(node.initializer))
    for (const decl of node.initializer.declarations) boundNames(decl.name, names);
  return names.has(name);
}
function isShadowedName(name: string, site: ts.Node, component: ts.Node): boolean {
  let p: ts.Node | undefined = site.parent;
  while (p && p !== component) {
    // Declarations in the component's own body are handled by
    // `plainShadowed`. Treating this block as a nested scope would also hide
    // a component-local atom from every JSX read that follows its declaration.
    if (ts.isBlock(p) && p.parent === component) {
      p = p.parent;
      continue;
    }
    if (scopeBinds(p, name)) return true;
    p = p.parent;
  }
  return false;
}

/** Finds eager value reads in render control flow and its local initializers. */
function renderValuePosition(value: ts.Node, owner: ts.FunctionLikeDeclarationBase): ts.Node | undefined {
  let consumed = false;
  let statement: ts.Statement | undefined;
  for (let child = value, parent = child.parent; parent; child = parent, parent = parent.parent) {
    if (parent === owner) {
      if (owner.body === child && !ts.isBlock(child)) return child;
      return consumed ? statement : undefined;
    }
    if (ts.isFunctionLike(parent) || ts.isClassLike(parent) ||
        ts.isJsxExpression(parent) || ts.isJsxSpreadAttribute(parent)) return undefined;
    if (ts.isReturnStatement(parent) ||
        ((ts.isIfStatement(parent) || ts.isSwitchStatement(parent) || ts.isCaseClause(parent)) &&
          parent.expression === child) ||
        (ts.isVariableDeclaration(parent) && parent.initializer === child)) consumed = true;
    if (ts.isStatement(parent) && !ts.isBlock(parent)) statement = parent;
  }
  return undefined;
}

function containsRenderJsx(body: ts.ConciseBody): boolean {
  const visit = (node: ts.Node): boolean =>
    ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node) ||
    (!ts.isFunctionLike(node) && !ts.isClassLike(node) && ts.forEachChild(node, visit) === true);
  return visit(body);
}

/** True when a top-level statement can bypass later compiler-generated hooks. */
function statementMayReturn(statement: ts.Statement): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found || ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) { found = true; return; }
    ts.forEachChild(node, visit);
  };
  visit(statement);
  return found;
}
function isShadowed(site: ts.Identifier, component: ts.Node): boolean {
  return isShadowedName(site.text, site, component);
}
/** Only an actual imported alias may use the syntactic fallback in a Program.
 * Local shadowing must not turn an unrelated factory into a Streamix atom. */
function isImportedSymbol(candidate: ts.Identifier, checker: ts.TypeChecker): boolean {
  const symbol = checker.getSymbolAtLocation(candidate);
  // An incomplete program may not yet resolve an authored explicit import.
  if (!symbol) return true;
  return !!(symbol.flags & ts.SymbolFlags.Alias) &&
    (symbol.declarations ?? []).some(declaration =>
      ts.isImportSpecifier(declaration) || ts.isNamespaceImport(declaration));
}

/** Recognize wrappers imported from React, not similarly named foreign APIs. */
function reactWrappers(file: ts.SourceFile): (expression: ts.Expression) => boolean {
  const named = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "react" || !statement.importClause) continue;
    if (statement.importClause.name) namespaces.add(statement.importClause.name.text);
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const specifier of bindings.elements) {
      if (["memo", "forwardRef"].includes((specifier.propertyName ?? specifier.name).text))
        named.add(specifier.name.text);
    }
  }
  return expression => ts.isIdentifier(expression) ? named.has(expression.text) :
    ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
    namespaces.has(expression.expression.text) && ["memo", "forwardRef"].includes(expression.name.text);
}

/** React hooks whose callbacks run outside the compiler's JSX lowering. */
const NON_JSX_HOOKS = new Set(["useMemo", "useEffect", "useCallback"]);

/**
 * Recognize the React hooks whose inline callbacks are an explicit Streamix
 * boundary. Bare atom identifiers inside those callbacks would otherwise
 * observe the atom object instead of its value.
 */
function reactNonJsxHooks(file: ts.SourceFile): (expression: ts.Expression) => string | undefined {
  const named = new Map<string, string>();
  const namespaces = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "react" || !statement.importClause) continue;
    if (statement.importClause.name) namespaces.add(statement.importClause.name.text);
    const bindings = statement.importClause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const specifier of bindings.elements) {
      const imported = (specifier.propertyName ?? specifier.name).text;
      if (NON_JSX_HOOKS.has(imported)) named.set(specifier.name.text, imported);
    }
  }
  return expression => {
    const base = ts.isIdentifier(expression) ? expression :
      ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) ? expression.expression : undefined;
    if (base && isShadowedName(base.text, base, file)) return undefined;
    if (ts.isIdentifier(expression)) return named.get(expression.text);
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
        namespaces.has(expression.expression.text) && NON_JSX_HOOKS.has(expression.name.text))
      return expression.name.text;
    return undefined;
  };
}

type FactoryImports = { aliases: Map<string, string>; namespaces: Set<string>; excluded: Set<string> };

/**
 * How a `scope({...})` member behaves at runtime. Nested scopes and
 * `method(...)` members are callable and are not dependency sources: JSX
 * reads must not subscribe to them or invoke them.
 */
type ScopeMemberShape = {
  readonly name: string;
  readonly kind: "source" | "nested" | "method";
  readonly members: readonly ScopeMemberShape[];
  /** A nested scope built by a factory the compiler cannot inspect. */
  readonly opaque?: boolean;
};

type ScopeMemberResolution =
  | { readonly kind: "source"; readonly depth: number }
  | { readonly kind: "method"; readonly depth: number }
  | { readonly kind: "nested"; readonly depth: number }
  | { readonly kind: "missing"; readonly depth: number }
  | { readonly kind: "opaque"; readonly depth: number }
  /** The scope's definition was not statically available (props, factories). */
  | { readonly kind: "unknown" };
function streamixFactoryImports(file: ts.SourceFile): FactoryImports {
  const aliases = new Map<string, string>();
  const namespaces = new Set<string>();
  const excluded = new Set<string>();
  for (const stmt of file.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier) || !stmt.importClause) continue;
    const isStreamix = /^@epikodelabs\/streamix(?:\/|$)/.test(stmt.moduleSpecifier.text);
    const bindings = stmt.importClause.namedBindings;
    if (stmt.importClause.name) excluded.add(stmt.importClause.name.text);
    if (bindings && ts.isNamespaceImport(bindings)) {
      (isStreamix ? namespaces : excluded).add(bindings.name.text);
    } else if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        if (isStreamix) aliases.set(item.name.text, (item.propertyName ?? item.name).text);
        else excluded.add(item.name.text);
      }
    }
  }
  return { aliases, namespaces, excluded };
}
/**
 * Strips value-transparent wrappers (parentheses, `as`/angle-bracket
 * assertions, `satisfies`) so cast-wrapped factory initializers such as
 * `atom(0) as Writable<number>` adopt like the bare call they contain.
 */
function unwrapCast(node: ts.Expression): ts.Expression {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}
function factoryKind(
  node: ts.Expression,
  imports: FactoryImports,
  checker?: ts.TypeChecker,
): string | undefined {
  node = unwrapCast(node);
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  // A host Program can be incomplete while a file is being edited.  Retain
  // explicit Streamix imports as a safe fallback instead of disabling every
  // transform just because semantic resolution momentarily failed.
  if (checker) {
    const semantic = semanticFactoryKind(callee, checker);
    if (semantic) return semantic;
    if (ts.isIdentifier(callee)) {
      const imported = imports.aliases.get(callee.text);
      if (imported && ["atom", "derived", "flow", "scope"].includes(imported) &&
          isImportedSymbol(callee, checker)) return imported;
      // Standalone/sandbox examples can use unbound global factory names.
      // A symbol proven to come from a different local/foreign declaration
      // must never be mistaken for Streamix.
      if (!imports.excluded.has(callee.text) && ["atom", "derived", "flow", "scope"].includes(callee.text) &&
          !checker.getSymbolAtLocation(callee)) return callee.text;
      return undefined;
    }
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
        imports.namespaces.has(callee.expression.text) && ["atom", "derived", "flow", "scope"].includes(callee.name.text) &&
        isImportedSymbol(callee.expression, checker))
      return callee.name.text;
    return undefined;
  }
  if (ts.isIdentifier(callee)) {
    const name = imports.aliases.get(callee.text) ?? (imports.excluded.has(callee.text) ? undefined : callee.text);
    return name && ["atom", "derived", "flow", "scope"].includes(name) ? name : undefined;
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
      imports.namespaces.has(callee.expression.text) && ["atom", "derived", "flow", "scope"].includes(callee.name.text))
    return callee.name.text;
  return undefined;
}

function semanticFactoryKind(callee: ts.Expression, checker: ts.TypeChecker): string | undefined {
  const candidate = ts.isIdentifier(callee)
    ? callee
    : ts.isPropertyAccessExpression(callee) ? callee.name : undefined;
  if (!candidate) return undefined;
  let symbol = checker.getSymbolAtLocation(candidate);
  if (!symbol) return undefined;
  if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
  const name = symbol.getName();
  if (!['atom', 'derived', 'flow', 'scope'].includes(name)) return undefined;
  const isStreamixDeclaration = (symbol.declarations ?? []).some(declaration => {
    const path = declaration.getSourceFile().fileName.replace(/\\/g, '/');
    return path.includes('/@epikodelabs/streamix/') || path.includes('/projects/libraries/streamix/');
  });
  return isStreamixDeclaration ? name : undefined;
}

/** A `method(...)` member call, named or namespace-imported. */
function isMethodMemberCall(
  node: ts.Expression,
  imports: FactoryImports,
): boolean {
  node = unwrapCast(node);
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;

  if (ts.isIdentifier(callee)) {
    return imports.aliases.get(callee.text) === "method" ||
      (callee.text === "method" && !imports.excluded.has(callee.text));
  }

  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) &&
      imports.namespaces.has(callee.expression.text)) {
    return callee.name.text === "method";
  }

  return false;
}

function objectLiteralScopeMembers(
  literal: ts.ObjectLiteralExpression,
  imports: FactoryImports,
  checker?: ts.TypeChecker,
): readonly ScopeMemberShape[] | undefined {
  const members: ScopeMemberShape[] = [];

  for (const property of literal.properties) {
    // A spread contributes members the compiler cannot enumerate; treat the
    // whole definition as unknown rather than reporting false missing members.
    if (ts.isSpreadAssignment(property)) return undefined;

    let name: string | undefined;
    let initializer: ts.Expression | undefined;

    if (ts.isPropertyAssignment(property)) {
      name = staticPropertyName(property.name);
      initializer = property.initializer;
    } else if (ts.isShorthandPropertyAssignment(property)) {
      name = property.name.text;
      initializer = property.name;
    }

    if (name === undefined || !initializer) continue;
    members.push(classifyScopeMember(name, initializer, imports, checker));
  }

  return members;
}

function classifyScopeMember(
  name: string,
  initializer: ts.Expression,
  imports: FactoryImports,
  checker?: ts.TypeChecker,
): ScopeMemberShape {
  const value = unwrapCast(initializer);

  // Bare callbacks are config-form derived values, not imperative methods.
  if (ts.isArrowFunction(value) || ts.isFunctionExpression(value)) {
    return { name, kind: "source", members: [] };
  }

  if (ts.isObjectLiteralExpression(value)) {
    const members = objectLiteralScopeMembers(value, imports, checker);
    return members
      ? { name, kind: "nested", members }
      : { name, kind: "nested", members: [], opaque: true };
  }

  if (isMethodMemberCall(value, imports)) {
    return { name, kind: "method", members: [] };
  }

  if (ts.isCallExpression(value) && factoryKind(value, imports, checker) === "scope") {
    const argument = value.arguments[0];
    if (argument && ts.isObjectLiteralExpression(argument)) {
      const members = objectLiteralScopeMembers(argument, imports, checker);
      return members
        ? { name, kind: "nested", members }
        : { name, kind: "nested", members: [], opaque: true };
    }
    return { name, kind: "nested", members: [], opaque: true };
  }

  return { name, kind: "source", members: [] };
}

/** Classified member definitions for a scope, when statically available. */
function scopeMemberShapes(
  call: ts.Expression,
  imports: FactoryImports,
  checker?: ts.TypeChecker,
): readonly ScopeMemberShape[] | undefined {
  const value = unwrapCast(call);
  if (!ts.isCallExpression(value)) return undefined;
  const argument = value.arguments[0];
  if (!argument || !ts.isObjectLiteralExpression(argument)) return undefined;
  return objectLiteralScopeMembers(argument, imports, checker);
}

function collectModuleScopeMembers(
  sourceFile: ts.SourceFile,
  imports: FactoryImports,
  checker?: ts.TypeChecker,
): Map<string, readonly ScopeMemberShape[]> {
  const scopes = new Map<string, readonly ScopeMemberShape[]>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer ? unwrapCast(declaration.initializer) : undefined;
      if (!ts.isIdentifier(declaration.name) || !initializer || !ts.isCallExpression(initializer)) continue;
      if (factoryKind(initializer, imports, checker) !== "scope") continue;
      const members = scopeMemberShapes(initializer, imports, checker);
      if (members) scopes.set(declaration.name.text, members);
    }
  }
  return scopes;
}

function resolveScopeMember(
  members: readonly ScopeMemberShape[] | undefined,
  path: readonly string[],
): ScopeMemberResolution {
  if (!members) return { kind: "unknown" };

  let current = members;
  for (let index = 0; index < path.length; index++) {
    const member = current.find(item => item.name === path[index]);
    if (!member) return { kind: "missing", depth: index };
    if (member.kind === "source") return { kind: "source", depth: index + 1 };
    if (member.kind === "method") return { kind: "method", depth: index + 1 };
    if (index === path.length - 1) return { kind: "nested", depth: index + 1 };
    if (member.opaque) return { kind: "opaque", depth: index + 1 };
    current = member.members;
  }

  return { kind: "nested", depth: path.length };
}

/** `state.get("profile").get("name")` for `[profile, name]`. */
function createScopeSourceExpression(
  factory: ts.NodeFactory,
  scopeName: string,
  path: readonly string[],
): ts.Expression {
  return path.reduce<ts.Expression>(
    (access, segment) => factory.createCallExpression(
      factory.createPropertyAccessExpression(access, "get"),
      undefined,
      [factory.createStringLiteral(segment)],
    ),
    factory.createIdentifier(scopeName),
  );
}

/** Reads a whole `scope.member.path` chain; optional segments stop the walk. */
function scopeMemberChain(
  node: ts.Node,
  scopes: ReadonlySet<string>,
): { scope: string; path: readonly string[]; root: ts.Identifier } | undefined {
  if (!ts.isPropertyAccessExpression(node)) return undefined;

  const path: string[] = [];
  let current: ts.Expression = node;

  while (ts.isPropertyAccessExpression(current)) {
    if (current.questionDotToken) return undefined;
    path.unshift(current.name.text);
    current = current.expression;
  }

  if (!ts.isIdentifier(current) || !scopes.has(current.text)) return undefined;
  return { scope: current.text, path, root: current };
}

export function transformReactJsx(
  source: string,
  fileName = "component.tsx",
  options: ReactJsxTransformOptions = {},
): ReactJsxTransformResult {
  const programSource = options.program?.getSourceFile(fileName);
  const sourceFile = programSource?.text === source ? programSource : ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    /\.[cm]?jsx?$/i.test(fileName) ? (/\.([cm]?jsx)$/i.test(fileName) ? ts.ScriptKind.JSX : ts.ScriptKind.JS) :
      /\.[cm]?ts$/i.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.TSX,
  );
  const checker = programSource?.text === source ? options.program?.getTypeChecker() : undefined;
  const isJavaScript = /\.[cm]?jsx?$/i.test(fileName);
  const imports = streamixFactoryImports(sourceFile);
  const isReactWrapper = reactWrappers(sourceFile);
  const jsxComponentNames = new Set<string>();
  const directComponentCalls = new Set<string>();
  const collectComponentUses = (node: ts.Node): void => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
        ts.isIdentifier(node.tagName) && /^[A-Z]/.test(node.tagName.text) &&
        !isShadowedName(node.tagName.text, node.tagName, sourceFile)) {
      jsxComponentNames.add(node.tagName.text);
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapCast(node.expression);
      if (ts.isIdentifier(callee) && /^[A-Z]/.test(callee.text) &&
          !isShadowedName(callee.text, callee, sourceFile)) directComponentCalls.add(callee.text);
    }
    ts.forEachChild(node, collectComponentUses);
  };
  collectComponentUses(sourceFile);
  const reactNonJsxHook = reactNonJsxHooks(sourceFile);
  const lexical = checker ?? getLexicalChecker(sourceFile);
  const sourceValueReads = new Set<ts.Expression>();
  let bindingCount = 0;
  let needsRuntimeImport = false;
  const diagnostics: ReactJsxDiagnostic[] = [];
  const authoredIdentifiers = collectIdentifierTexts(sourceFile);
  const moduleWritableAtoms = collectModuleBindings(sourceFile, "atom", imports, checker);
  const moduleAtoms = new Set([
    ...moduleWritableAtoms,
    ...collectModuleBindings(sourceFile, "derived", imports, checker),
    ...collectModuleBindings(sourceFile, "flow", imports, checker),
  ]);
  // Resolve shared reactive sources from other modules through the actual
  // TypeScript program. Plain imports stay untouched; structural proof requires
  // both a live value and an observable subscription (not an `any` guess).
  for (const name of collectImportedReactiveSources(sourceFile, checker)) moduleAtoms.add(name);
  const moduleScopes = collectModuleBindings(sourceFile, "scope", imports, checker);
  const moduleAtomMaps = collectModuleAtomMaps(sourceFile, moduleAtoms, moduleWritableAtoms);
  const moduleScopeMembers = collectModuleScopeMembers(sourceFile, imports, checker);
  let valueDeclarations: Map<string, ts.VariableDeclaration | undefined> | undefined;
  const hasValueMember = (receiver: ts.Expression, name: string): boolean => {
    const original = unwrapCast(receiver);
    if (checker) {
      const type = checker.getTypeAtLocation(original);
      const wrappedValue = type.getProperty('value');
      if (wrappedValue && checker.getTypeOfSymbolAtLocation(wrappedValue, original).getProperty(name)) return true;
    }
    if (!ts.isIdentifier(original)) return false;
    let declaration: ts.VariableDeclaration | undefined;
    if (checker) {
      const valueDeclaration = checker.getSymbolAtLocation(original)?.valueDeclaration;
      if (valueDeclaration && ts.isVariableDeclaration(valueDeclaration)) declaration = valueDeclaration;
    } else {
      if (!valueDeclarations) {
        const declarations = valueDeclarations = new Map();
        const collect = (node: ts.Node): void => {
          if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
            const key = node.name.text;
            declarations.set(key, declarations.has(key) ? undefined : node);
          }
          ts.forEachChild(node, collect);
        };
        collect(sourceFile);
      }
      declaration = valueDeclarations.get(original.text);
    }
    const initializer = declaration?.initializer && unwrapCast(declaration.initializer);
    return !!initializer && ts.isCallExpression(initializer) &&
      factoryKind(initializer, imports, checker) === 'atom' &&
      !!objectValueMembers(initializer.arguments[0])?.has(name);
  };
  const isDerivedCall = (node: ts.Node): node is ts.CallExpression => {
    if (!ts.isCallExpression(node) || factoryKind(node, imports, checker) !== "derived") return false;
    const receiver = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : node.expression;
    return !!checker || !ts.isIdentifier(receiver) ||
      (!scopeBinds(sourceFile, receiver.text) && !isShadowedName(receiver.text, receiver, sourceFile));
  };

  const transformer: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const factory = context.factory;
    // Authored names always win: skip any generated binding number the file
    // already uses instead of producing a duplicate declaration.
    const nextGeneratedName = (prefix: string): string => {
      let name: string;
      do {
        name = `${prefix}${bindingCount++}`;
      } while (authoredIdentifiers.has(name));
      return name;
    };
    const asAny = (expression: ts.Expression): ts.Expression => isJavaScript ? expression :
      factory.createAsExpression(expression, factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword));

    // One AST lowering path for module formulas, local formulas and shorthand
    // object properties. A regex cannot distinguish names from properties or
    // from lexically shadowed callback parameters.
    const lowerDerivedCallback = (
      call: ts.CallExpression,
      reactiveNames: ReadonlySet<string>,
      boundary: ts.Node,
      reactiveMaps: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map(),
      hidden: (site: ts.Identifier) => boolean = () => false,
    ): ts.CallExpression => {
      const argument = call.arguments[0];
      if (!argument) return call;
      const callback = unwrapCast(argument);
      if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return call;
      const callbackParameters = new Set<string>();
      for (const parameter of callback.parameters) boundNames(parameter.name, callbackParameters);
      const canRead = (id: ts.Identifier): boolean => reactiveNames.has(id.text) &&
        !callbackParameters.has(id.text) && !hidden(id) && !isShadowedName(id.text, id, boundary);
      // A proven atom-map member read resolves to its atom reference, with
      // canRead's guards applied to the base and to the resolved name: a
      // callback parameter or shadowing local must still win, and a member
      // of an arbitrary object is never guessed to be reactive.
      const resolveReactiveMapRead = (access: ts.Expression): string | undefined => {
        if (!ts.isPropertyAccessExpression(access) && !ts.isElementAccessExpression(access)) return undefined;
        if (!ts.isIdentifier(access.expression)) return undefined;
        const base = access.expression;
        const atomName = atomFromMapAccess(access, reactiveMaps);
        if (!atomName || !reactiveNames.has(atomName) || callbackParameters.has(base.text)) return undefined;
        if (hidden(base) || isShadowedName(base.text, base, boundary)) return undefined;
        if (isShadowedName(atomName, base, boundary)) return undefined;
        return atomName;
      };
      const lower: ts.Visitor = child => {
        // DerivedScope readers consume source references, regardless of their
        // parameter name; lowering their arguments would pass plain values.
        if (ts.isCallExpression(child)) {
          const callee = child.expression;
          const reader = ts.isPropertyAccessExpression(callee) &&
            ["read", "use"].includes(callee.name.text) ? callee.expression : callee;
          if (ts.isIdentifier(reader) && callbackParameters.has(reader.text) &&
              !isShadowedName(reader.text, reader, callback.body)) return child;

          // Methods that expect an atom receive the source object. Their
          // protected arguments stay untouched while value positions in the
          // same call still lower normally.
          const protectedIndexes = sourceArgumentIndexes(child, checker);
          if (protectedIndexes.size > 0) {
            let changed = false;
            const expression = ts.visitNode(child.expression, lower) as ts.Expression;
            if (expression !== child.expression) changed = true;
            const args = child.arguments.map((argument, index) => {
              if (protectedIndexes.has(index)) return argument;
              const lowered = ts.visitNode(argument, lower) as ts.Expression;
              if (lowered !== argument) changed = true;
              return lowered;
            });
            return changed
              ? factory.updateCallExpression(child, expression, child.typeArguments, args)
              : child;
          }
        }
        // Explicit value reads and source API members already act on the
        // source object; lowering them would add a second `.value`.
        if (isSourceApiMemberAccess(child, expression =>
          (ts.isIdentifier(expression) && canRead(expression)) ||
          resolveReactiveMapRead(expression) !== undefined, hasValueMember)) return child;
        if (ts.isShorthandPropertyAssignment(child) && canRead(child.name)) {
          return factory.createPropertyAssignment(child.name, factory.createPropertyAccessExpression(child.name, "value"));
        }
        if (ts.isPropertyAccessExpression(child) || ts.isElementAccessExpression(child)) {
          const atomName = resolveReactiveMapRead(child);
          if (atomName) return factory.createPropertyAccessExpression(factory.createIdentifier(atomName), "value");
        }
        if (ts.isIdentifier(child) && !isNamePosition(child) && canRead(child))
          return factory.createPropertyAccessExpression(child, "value");
        return ts.visitEachChild(child, lower, context);
      };
      const body = ts.visitNode(callback.body, lower) as ts.ConciseBody;
      const replacement = ts.isArrowFunction(callback)
        ? factory.updateArrowFunction(callback, callback.modifiers, callback.typeParameters, callback.parameters, callback.type, callback.equalsGreaterThanToken, body)
        : factory.updateFunctionExpression(callback, callback.modifiers, callback.asteriskToken, callback.name, callback.typeParameters, callback.parameters, callback.type, body as ts.Block);
      const restoreWrappers: ts.Visitor = child =>
        child === callback ? replacement : ts.visitEachChild(child, restoreWrappers, context);
      const loweredArgument = ts.visitNode(argument, restoreWrappers, ts.isExpression)!;
      return factory.updateCallExpression(call, call.expression, call.typeArguments, [loweredArgument, ...call.arguments.slice(1)]);
    };
    const lowerModuleFormulas: ts.Visitor = node => {
      if (isDerivedCall(node)) {
        return lowerDerivedCallback(node, moduleAtoms, sourceFile, moduleAtomMaps);
      }
      return ts.visitEachChild(node, lowerModuleFormulas, context);
    };

    const transformFunction = <T extends ts.FunctionLikeDeclarationBase>(node: T, traceName?: string, wrappedByReact = false): T => {
      if (!node.body) return node;
      const functionBody = ts.isBlock(node.body) ? node.body :
        factory.createBlock([factory.createReturnStatement(node.body)], true);
      const isComponent = !!traceName && /^[A-Z]/.test(traceName);
      const ownsEagerReads = isComponent && !directComponentCalls.has(traceName!) &&
        (wrappedByReact || jsxComponentNames.has(traceName!) || containsRenderJsx(node.body));

      const atoms = new Set<string>(moduleAtoms);
      const scopes = new Set<string>(moduleScopes);
      // A map records only locally-created object literals whose entries are
      // known atom references. It lets `model.count` and `{ count } = model`
      // retain the source identity without guessing about arbitrary objects.
      const atomMaps = new Map(moduleAtomMaps);
      // Member shapes let JSX reads distinguish sources from callable
      // methods and nested scopes; unknown definitions keep legacy behavior.
      const scopeMembers = new Map(moduleScopeMembers);
      const writableBindings = new Set<string>(moduleWritableAtoms);
      const localReactiveDeclarations = new Set<ts.VariableDeclaration>();
      const localAtomMapDeclarations = new Set<ts.VariableDeclaration>();
      // Statements whose declarations supply names the generated hook bindings
      // reference directly (local atoms/scopes, aliases, map bases, and
      // destructured map members). Bindings must be inserted after the last
      // one so every referenced name is initialized; nothing before that point
      // may return conditionally, or the hooks would run conditionally.
      const bindingDependencies = new Set<number>();
      let insertionIndex = 0;

      // A destructured prop explicitly typed as `typeof someAtom` is a shared
      // atom reference at this component boundary. This keeps the receiving
      // component compiler-first too: `<Editor source={title} />` can render
      // `{source}` without a manual `.value` read.
      collectTypedAtomProps(node, moduleAtoms, atoms);
      collectTypedScopeProps(node, moduleScopes, scopes);

      let hasEarlierReturn = false;
      functionBody.statements.forEach((statement, index) => {
        const statementReturns = statementMayReturn(statement);
        let declaresReactive = false;
        if (!ts.isVariableStatement(statement)) {
          if (statementReturns) hasEarlierReturn = true;
          return;
        }
        for (const declaration of statement.declarationList.declarations) {
          const initializer = declaration.initializer ? unwrapCast(declaration.initializer) : undefined;
          if (!ts.isIdentifier(declaration.name) || !initializer || !ts.isCallExpression(initializer)) {
            continue;
          }
          {
            const kind = factoryKind(initializer, imports, checker);
            if (kind === "atom" || kind === "derived" || kind === "flow") {
              if (hasEarlierReturn) {
                diagnostics.push(diagnostic(
                  declaration,
                  "error",
                  "A component-local reactive declaration cannot appear after a possible return. Move it before every return or use an explicit hook so React hook order is static.",
                ));
                continue;
              }
              atoms.add(declaration.name.text);
              localReactiveDeclarations.add(declaration);
              if (isComponent) reportLocalFactoryImpurity(initializer, diagnostics, imports);
              if (kind === "atom") writableBindings.add(declaration.name.text);
              else writableBindings.delete(declaration.name.text);
              declaresReactive = true;
            }
            if (kind === "scope") {
              if (hasEarlierReturn) {
                diagnostics.push(diagnostic(
                  declaration,
                  "error",
                  "A component-local reactive declaration cannot appear after a possible return. Move it before every return or use an explicit hook so React hook order is static.",
                ));
                continue;
              }
              scopes.add(declaration.name.text);
              {
                const members = scopeMemberShapes(initializer, imports, checker);
                if (members) scopeMembers.set(declaration.name.text, members);
              }
              localReactiveDeclarations.add(declaration);
              if (isComponent) reportLocalFactoryImpurity(initializer, diagnostics, imports);
              declaresReactive = true;
            }
          }
        }
        if (declaresReactive) insertionIndex = index + 1;
        if (statementReturns) hasEarlierReturn = true;
      });

      // Static aliases retain atom identity. Object maps are supported only
      // when every property is a known atom reference; arbitrary objects stay
      // ordinary JavaScript and are never guessed to be reactive.
      let changed = true;
      while (changed) {
        changed = false;
        functionBody.statements.forEach((statement, index) => {
          if (!ts.isVariableStatement(statement)) return;
          for (const declaration of statement.declarationList.declarations) {
            if (!declaration.initializer) continue;
            if (
              ts.isIdentifier(declaration.name) &&
              ts.isIdentifier(declaration.initializer) &&
              atoms.has(declaration.initializer.text) &&
              !atoms.has(declaration.name.text)
            ) {
              atoms.add(declaration.name.text);
              if (writableBindings.has(declaration.initializer.text)) writableBindings.add(declaration.name.text);
              changed = true;
              bindingDependencies.add(index);
            }
            if (ts.isIdentifier(declaration.name) && ts.isObjectLiteralExpression(declaration.initializer)) {
              const entries = new Map<string, string>();
              for (const property of declaration.initializer.properties) {
                const propertyName = staticPropertyName(property.name);
                const value = ts.isPropertyAssignment(property)
                  ? property.initializer
                  : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
                if (!propertyName || !value || !ts.isIdentifier(value) || !atoms.has(value.text)) {
                  entries.clear();
                  break;
                }
                entries.set(propertyName, value.text);
              }
              if (entries.size > 0) {
                atomMaps.set(declaration.name.text, entries);
                localAtomMapDeclarations.add(declaration);
                bindingDependencies.add(index);
              }
            }
            if (
              ts.isObjectBindingPattern(declaration.name) &&
              ts.isIdentifier(declaration.initializer) &&
              atomMaps.has(declaration.initializer.text)
            ) {
              const map = atomMaps.get(declaration.initializer.text)!;
              let contributed = false;
              for (const element of declaration.name.elements) {
                const propertyName = element.propertyName
                  ? staticPropertyName(element.propertyName)
                  : ts.isIdentifier(element.name) ? element.name.text : undefined;
                if (!propertyName || !ts.isIdentifier(element.name)) continue;
                const atomName = map.get(propertyName);
                if (!atomName) continue;
                atoms.add(element.name.text);
                if (writableBindings.has(atomName)) {
                  writableBindings.add(element.name.text);
                }
                contributed = true;
              }
              if (contributed) bindingDependencies.add(index);
            }
          }
        });
      }

      // Generated hook bindings must execute after every name they reference
      // is initialized. Nothing before that insertion point may return
      // conditionally, or React would observe a different hook order between
      // renders, so report it instead of emitting conditional hooks.
      for (const dependencyIndex of bindingDependencies) {
        insertionIndex = Math.max(insertionIndex, dependencyIndex + 1);
      }
      for (let guardIndex = 0; guardIndex < insertionIndex; guardIndex++) {
        if (statementMayReturn(functionBody.statements[guardIndex])) {
          diagnostics.push(diagnostic(
            functionBody.statements[guardIndex],
            "error",
            "A possible return precedes the reactive declarations, so the generated subscription hooks would run conditionally. Move the reactive declarations before every return so React hook order stays static.",
          ));
          break;
        }
      }

      // Plain locals and untyped parameters hide module-level reactive names.
      // Do not mistake a shadowing primitive for the imported/module atom.
      const plainShadowed = new Set<string>();
      for (const param of node.parameters) {
        const names = new Set<string>(); boundNames(param.name, names);
        for (const name of names) if (!atoms.has(name) && !scopes.has(name)) plainShadowed.add(name);
      }
      const componentDeclarations = new Set(hoistedVarDeclarations(node));
      for (const statement of functionBody.statements) {
        if ((ts.isClassDeclaration(statement) || ts.isFunctionDeclaration(statement)) && statement.name)
          plainShadowed.add(statement.name.text);
        if (ts.isVariableStatement(statement))
          for (const declaration of statement.declarationList.declarations) componentDeclarations.add(declaration);
      }
      for (const declaration of componentDeclarations) {
        const names = new Set<string>(); boundNames(declaration.name, names);
        for (const name of names) {
          if (!localAtomMapDeclarations.has(declaration) && !localReactiveDeclarations.has(declaration) &&
              !(ts.isIdentifier(declaration.name) && declaration.initializer && ts.isIdentifier(declaration.initializer) && atoms.has(declaration.initializer.text)) &&
              !(ts.isObjectBindingPattern(declaration.name) && declaration.initializer &&
                ts.isIdentifier(declaration.initializer) && atomMaps.has(declaration.initializer.text) && atoms.has(name))) {
            plainShadowed.add(name);
          }
        }
      }
      const isHidden = (site: ts.Identifier): boolean => plainShadowed.has(site.text) || isShadowed(site, node);
      const isHiddenTarget = (site: ts.Expression, hidden = isHidden): boolean => {
        let base: ts.Expression = site;
        while (true) {
          base = unwrapCast(base);
          if (!ts.isPropertyAccessExpression(base) && !ts.isElementAccessExpression(base)) break;
          base = base.expression;
        }
        return ts.isIdentifier(base) && hidden(base);
      };
      const rejectedWrites = new WeakSet<ts.Node>();
      const isWritableTarget = (target: ts.Expression, name: string): boolean => {
        if ((ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
            ts.isIdentifier(target.expression)) {
          const map = moduleAtomMaps.get(target.expression.text);
          if (map && atomMaps.get(target.expression.text) === map) return moduleWritableAtoms.has(name);
        }
        return writableBindings.has(name);
      };
      const reportUnsafeWrite = (site: ts.Node, target: ts.Expression, allowAtomTarget = false): boolean => {
        const reactiveTarget = reactiveWriteTarget(target, atoms, atomMaps, scopes, expression =>
          isHiddenTarget(expression) || (allowAtomTarget && !!atomReferenceName(expression, atoms, atomMaps)));
        if (!reactiveTarget) return false;
        if (!rejectedWrites.has(site)) {
          diagnostics.push(diagnostic(reactiveTarget, "error",
            `Unsupported reactive write to "${reactiveTarget.getText(sourceFile)}". Use the source's .next(value) or scope.set(key, value) API to publish the change.`));
          rejectedWrites.add(site);
        }
        return true;
      };
      // Resolve aliases at their declaration site. Name-only sets cannot
      // distinguish an outer source from a block/catch/parameter shadow.
      if (isComponent) {
        type Shape = true | Map<string, Shape>;
        const visiting = new Set<ts.VariableDeclaration>();
        const bindingShape = (binding: ts.BindingName, name: string, shape: Shape | undefined): Shape | undefined => {
          if (ts.isIdentifier(binding)) return binding.text === name ? shape : undefined;
          for (let index = 0; index < binding.elements.length; index++) {
            const element = binding.elements[index];
            if (ts.isOmittedExpression(element)) continue;
            const key = ts.isArrayBindingPattern(binding) ? String(index) : element.propertyName
              ? staticPropertyName(element.propertyName) : ts.isIdentifier(element.name) ? element.name.text : undefined;
            const selected = element.dotDotDotToken ? shape : shape === true ? true : key ? shape?.get(key) : undefined;
            const result = bindingShape(element.name, name, selected);
            if (result) return result;
          }
          return undefined;
        };
        const declarationShape = (declaration: ts.VariableDeclaration, name: string): Shape | undefined => {
          if (!declaration.initializer || visiting.has(declaration)) return undefined;
          visiting.add(declaration);
          const shape = bindingShape(declaration.name, name, expressionShape(declaration.initializer));
          visiting.delete(declaration);
          return shape;
        };
        const expressionShape = (expression: ts.Expression): Shape | undefined => {
          expression = unwrapCast(expression);
          if (factoryKind(expression, imports, checker)) return true;
          if (ts.isIdentifier(expression)) {
            for (let scope = expression.parent; scope; scope = scope.parent) {
              if (!scopeBinds(scope, expression.text)) continue;
              const declarations = [...hoistedVarDeclarations(scope)];
              if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseBlock(scope)) {
                const statements = ts.isCaseBlock(scope) ? scope.clauses.flatMap(clause => [...clause.statements]) : scope.statements;
                for (const statement of statements) if (ts.isVariableStatement(statement)) declarations.push(...statement.declarationList.declarations);
              }
              if ((ts.isForStatement(scope) || ts.isForOfStatement(scope) || ts.isForInStatement(scope)) &&
                  scope.initializer && ts.isVariableDeclarationList(scope.initializer)) declarations.push(...scope.initializer.declarations);
              for (const declaration of declarations) {
                const names = new Set<string>(); boundNames(declaration.name, names);
                if (names.has(expression.text)) return declarationShape(declaration, expression.text);
              }
              return undefined; // Parameter, catch, function or class shadow.
            }
            return moduleAtoms.has(expression.text) ? true : undefined;
          }
          if (ts.isObjectLiteralExpression(expression) || ts.isArrayLiteralExpression(expression)) {
            const entries = new Map<string, Shape>();
            const properties = ts.isObjectLiteralExpression(expression) ? expression.properties : expression.elements;
            properties.forEach((property, index) => {
              const key = ts.isArrayLiteralExpression(expression) ? String(index) :
                (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) ? staticPropertyName(property.name) : undefined;
              const value = ts.isPropertyAssignment(property) ? property.initializer :
                ts.isShorthandPropertyAssignment(property) ? property.name : ts.isExpression(property) ? property : undefined;
              const shape = value && expressionShape(value);
              if (key && shape) entries.set(key, shape);
            });
            return entries.size ? entries : undefined;
          }
          if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
            const shape = expressionShape(expression.expression);
            const key = ts.isPropertyAccessExpression(expression) ? expression.name.text :
              expression.argumentExpression && (ts.isStringLiteral(expression.argumentExpression) || ts.isNumericLiteral(expression.argumentExpression)) ? expression.argumentExpression.text : undefined;
            return shape === true ? undefined : key ? shape?.get(key) : undefined;
          }
          // Explicit local hooks retain source identity too; inspect their
          // factory, without adding ownership/subscription hooks here.
          if (ts.isCallExpression(expression) && ts.isIdentifier(expression.expression) &&
              ['useStreamixLocal', 'useAtom'].includes(expression.expression.text)) {
            const imported = sourceFile.statements.some(statement => ts.isImportDeclaration(statement) &&
              ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === '@epikodelabs/streamix/react' &&
              statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings) &&
              statement.importClause.namedBindings.elements.some(element => element.name.text === (expression.expression as ts.Identifier).text));
            const callback = expression.arguments[0];
            if (imported && !scopeBinds(node, expression.expression.text) && !scopeBinds(functionBody, expression.expression.text) &&
                !isShadowedName(expression.expression.text, expression.expression, node) &&
                callback && ts.isArrowFunction(callback) && ts.isExpression(callback.body)) return expressionShape(callback.body);
          }
          return undefined;
        };
        const inspectNestedDeclarations = (child: ts.Node): void => {
          const names = new Set<string>();
          if (ts.isVariableDeclaration(child)) boundNames(child.name, names);
          if (ts.isVariableDeclaration(child) && child.initializer && child.parent.parent.parent !== functionBody &&
              [...names].some(name => declarationShape(child, name))) {
            diagnostics.push(diagnostic(child, "error",
              "A component-local reactive declaration or alias inside a nested block cannot be compiled safely. Move it to component scope or use an explicit React hook."));
            return;
          }
          ts.forEachChild(child, inspectNestedDeclarations);
        };
        inspectNestedDeclarations(functionBody);
      }
      /** Whether an assignment expression's result is consumed by its parent. */
      const assignmentValueUsed = (expression: ts.Expression): boolean => {
        let current: ts.Node = expression;
        let parent = current.parent;
        while (parent && (
          ts.isParenthesizedExpression(parent) ||
          ts.isAsExpression(parent) ||
          ts.isTypeAssertionExpression(parent) ||
          ts.isNonNullExpression(parent) ||
          ts.isSatisfiesExpression(parent)
        )) {
          current = parent;
          parent = parent.parent;
        }
        if (!parent) return true;
        if (ts.isExpressionStatement(parent)) return false;
        if (ts.isForStatement(parent) && (parent.initializer === current || parent.incrementor === current)) return false;
        if (ts.isVoidExpression(parent)) return false;
        // A concise arrow body returns its value, including when used as an
        // event handler. Only genuinely discarded expression positions skip
        // the value-preserving write.
        if (
          ts.isBinaryExpression(parent) &&
          parent.operatorToken.kind === ts.SyntaxKind.CommaToken &&
          parent.right !== current
        ) return false;
        if (
          ts.isBinaryExpression(parent) &&
          isAssignmentOperator(parent.operatorToken.kind) &&
          parent.left === current
        ) return false;
        return true;
      };

      /** Atom write that evaluates to the assigned value, like JavaScript. */
      const writeAtomResult = (source: ts.Expression, initializer: ts.Expression): ts.Expression => {
        // Evaluate the RHS as a call argument, in its authored scope, so
        // await/yield stay outside the generated synchronous wrapper.
        const assigned = factory.createUniqueName("__streamixAssigned");
        const atom = ts.isIdentifier(source) ? source : factory.createUniqueName("__streamixTarget");
        const type = isJavaScript ? undefined : factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
        const parameters = [factory.createParameterDeclaration(undefined, undefined, assigned, undefined, type)];
        const argumentsList = [initializer];
        if (atom !== source) {
          parameters.unshift(factory.createParameterDeclaration(undefined, undefined, atom, undefined, type));
          argumentsList.unshift(source);
        }
        return factory.createCallExpression(
          factory.createParenthesizedExpression(factory.createArrowFunction(
            undefined,
            undefined,
            parameters,
            undefined,
            factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
            factory.createBlock([
              factory.createExpressionStatement(writeAtom(factory, atom, assigned)),
              factory.createReturnStatement(assigned),
            ], true),
          )),
          undefined,
          argumentsList,
        );
      };

      /**
       * An element-access write on a known atom map whose key cannot be
       * statically resolved to a known entry cannot be lowered: `.value` is
       * getter-only, and authored JavaScript would silently replace the atom
       * reference. Report it like the other unwritable atom targets.
       */
      const reportUnresolvedMapWrite = (target: ts.Expression): void => {
        const text = target.getText(sourceFile);
        diagnostics.push(diagnostic(target, "error",
          `Cannot assign to atom map entry "${text}" because its key does not statically resolve to a known atom. Resolve the atom first (const target = ${text}) and call target.next(value), or use a statically known key.`));
      };

      let lowerAssignmentExpression: (
        node: ts.BinaryExpression,
        valueUsed: boolean,
      ) => ts.Expression | undefined;
      const atomFieldWrite = (assignment: ts.BinaryExpression): ReturnType<typeof staticFieldPath> => {
        if (assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
        const field = staticFieldPath(assignment.left);
        return field && writableBindings.has(field.root.text) && !isHidden(field.root) &&
          !SOURCE_API_MEMBERS.has(field.fields[0]) ? field : undefined;
      };

      /**
       * Recursively lowers atom writes nested inside an assignment value. A
       * nested assignment is a value position: its result is what the outer
       * assignment stores, so it must use the value-preserving form.
       */
      const lowerNestedAssignmentValues: ts.Visitor = child => {
        if (ts.isBinaryExpression(child) && isAssignmentOperator(child.operatorToken.kind)) {
          return lowerAssignmentExpression(child, true) ?? child;
        }
        // Nested functions/classes own their bindings. The main visitor handles
        // them separately; descending here could lower a shadowing local.
        if (ts.isFunctionLike(child) || ts.isClassLike(child)) return child;
        const target = reactiveWriteOperand(child);
        if (target && reportUnsafeWrite(child, target)) return child;
        return ts.visitEachChild(child, lowerNestedAssignmentValues, context);
      };

      lowerAssignmentExpression = (node, valueUsed) => {
        const atomName = !isHiddenTarget(node.left)
          ? atomReferenceName(node.left, atoms, atomMaps)
          : undefined;
        const field = atomName ? undefined : atomFieldWrite(node);
        if (!atomName && !field && !isScopeSetterWrite(node, node.left, scopeMembers) && reportUnsafeWrite(node, node.left)) return node;
        const loweredRight = ts.visitNode(node.right, lowerNestedAssignmentValues, ts.isExpression)!;
        if (field) {
          const right = rewriteAtomReads(loweredRight, atoms, atomMaps, context, node.right, isHidden, rejectedWrites, hasValueMember, checker);
          needsRuntimeImport = true;
          return factory.createCallExpression(factory.createIdentifier(WRITE_ATOM_FIELD), undefined, [
            field.root,
            factory.createArrayLiteralExpression(field.fields.map(key => factory.createStringLiteral(key))),
            right,
          ]);
        }
        if (!atomName) {
          // An ordinary target still participates in chains; only its right
          // side can contain atom writes. The surrounding pass rewrites reads.
          if (loweredRight === node.right) return undefined;
          return factory.updateBinaryExpression(node, node.left, node.operatorToken, loweredRight);
        }
        const right = rewriteAtomReads(loweredRight, atoms, atomMaps, context, node.right, isHidden, rejectedWrites, hasValueMember, checker);
        const atom = node.left;
        if (!isWritableTarget(atom, atomName)) {
          diagnostics.push(diagnostic(node, "error", `Cannot assign to read-only atom binding "${atomName}". Write to a writable source instead.`));
          return undefined;
        }
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          return valueUsed
            ? writeAtomResult(atom, right)
            : writeAtom(factory, atom, right);
        }
        const operator = compoundOperator(factory, node.operatorToken.kind);
        if (operator !== undefined) {
          const nextValue = factory.createBinaryExpression(
            factory.createPropertyAccessExpression(atom, "value"),
            operator,
            right,
          );
          return valueUsed
            ? writeAtomResult(atom, nextValue)
            : writeAtom(factory, atom, nextValue);
        }
        if (isLogicalAssignment(node.operatorToken.kind)) {
          const write = valueUsed
            ? writeAtomResult(atom, right)
            : writeAtom(factory, atom, right);
          return writeLogicalAtom(factory, atom, node.operatorToken.kind, write);
        }
        // The operator table and the write-operator predicate disagree;
        // leaving the statement unrewritten would write the atom object itself.
        diagnostics.push(diagnostic(node, "error", `Compound write "${node.operatorToken.getText(sourceFile)}" cannot be lowered for atom "${atomName}". Write ${atomName}.next(...) explicitly.`));
        return undefined;
      };
      const componentParameters = new Set<string>();
      for (const parameter of node.parameters) boundNames(parameter.name, componentParameters);
      // Hook bindings are emitted at component scope. A selection that closes
      // over a callback-local value (for example `items.map(item => map[item])`)
      // cannot be hoisted there without producing a temporal-dead-zone or an
      // undefined identifier. Only component parameters and known reactive
      // bases are safe to reference from the generated hook statement.
      const canHoistDynamicSource = (source: ts.Expression): boolean => {
        let safe = true;
        const inspect = (part: ts.Node): void => {
          if (!safe) return;
          if (ts.isIdentifier(part)) {
            if (isNamePosition(part)) return;
            if (!componentParameters.has(part.text) && !atoms.has(part.text) && !atomMaps.has(part.text)) safe = false;
            return;
          }
          ts.forEachChild(part, inspect);
        };
        inspect(source);
        return safe;
      };
      if (atoms.size === 0 && scopes.size === 0) return node;

      const bindings: ts.Statement[] = [];
      const atomBindings = new Map<string, ts.Identifier>();
      const scopeBindings = new Map<string, ts.Identifier>();
      // Source references subscribed by this component. The render trace
      // carries them so the runtime can attribute a commit to this component's
      // own writes instead of consuming a shared counter.
      const traceSources = new Map<string, ts.Expression>();
      // Every generated-binding reference site, recorded so the eager-read
      // guard can tell which closures would read a binding before it is
      // declared.
      const bindingReferenceSites: ts.Node[] = [];
      const bindingForAtom = (atomName: string, _source: ts.Node): ts.Identifier => {
        bindingReferenceSites.push(_source);
        traceSources.set(atomName, factory.createIdentifier(atomName));
        const existing = atomBindings.get(atomName);
        if (existing) return existing;
        const name = factory.createIdentifier(nextGeneratedName("__streamixBinding"));
        atomBindings.set(atomName, name);
        needsRuntimeImport = true;
        const statement = factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              name,
              undefined,
              undefined,
              asAny(
              factory.createCallExpression(factory.createIdentifier("useStreamixSource"), undefined, [
                  factory.createIdentifier(atomName),
                factory.createStringLiteral(atomName),
                ]),
              ),
            ),
          ], ts.NodeFlags.Const),
        );
        bindings.push(statement);
        return name;
      };
      const bindingForSource = (atomSource: ts.Expression, key: string, _source: ts.Node = atomSource): ts.Identifier => {
        bindingReferenceSites.push(_source);
        traceSources.set(key, atomSource);
        const existing = atomBindings.get(key);
        if (existing) return existing;
        const name = factory.createIdentifier(nextGeneratedName("__streamixBinding"));
        atomBindings.set(key, name);
        needsRuntimeImport = true;
        const statement = factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              name,
              undefined,
              undefined,
              asAny(
                factory.createCallExpression(factory.createIdentifier("useStreamixSource"), undefined, [
                  // Dynamic selections resolve to whatever atom lives at the
                  // key at runtime, so the source is deliberately type-agnostic:
                  // a heterogeneous union (string and number atoms) must still
                  // satisfy the subscription helper's parameter.
                  asAny(atomSource),
                  factory.createStringLiteral(key),
                ]),
              ),
            ),
          ], ts.NodeFlags.Const),
        );
        bindings.push(statement);
        return name;
      };
      const scopeSourceExpression = (
        scopeName: string,
        path: readonly string[],
      ): ts.Expression => createScopeSourceExpression(factory, scopeName, path);
      const bindingForScope = (
        scopeName: string,
        path: readonly string[],
        _source: ts.Node,
      ): ts.Identifier => {
        bindingReferenceSites.push(_source);
        const memberPath = path.join(".");
        const bindingKey = `${scopeName}.${memberPath}`;
        const existing = scopeBindings.get(bindingKey);
        if (existing) return existing;
        const name = factory.createIdentifier(nextGeneratedName("__streamixBinding"));
        scopeBindings.set(bindingKey, name);
        needsRuntimeImport = true;
        const sourceExpression = scopeSourceExpression(scopeName, path);
        traceSources.set(bindingKey, sourceExpression);
        const statement = factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              name,
              undefined,
              undefined,
              asAny(
                factory.createCallExpression(factory.createIdentifier("useStreamixSource"), undefined, [
                  sourceExpression,
                  factory.createStringLiteral(`${scopeName}.${memberPath}`),
                ]),
              ),
            ),
          ], ts.NodeFlags.Const),
        );
        bindings.push(statement);
        return name;
      };
      /**
       * Resolves a scope-rooted chain. Sources bridge only their source
       * prefix; methods, nested scopes, and unreadable nested definitions are
       * left as authored so the compiler never subscribes to a callable.
       */
      const rewriteScopeChain = (
        value: ts.Node,
        chain: { scope: string; path: readonly string[]; root: ts.Identifier },
      ): ts.Expression | undefined => {
        const resolution = resolveScopeMember(scopeMembers.get(chain.scope), chain.path);

        if (resolution.kind === "unknown") return undefined;

        if (resolution.kind === "source") {
          const prefix = chain.path.slice(0, resolution.depth);
          let expression: ts.Expression = bindingForScope(chain.scope, prefix, value);
          for (const segment of chain.path.slice(resolution.depth)) {
            expression = factory.createPropertyAccessExpression(expression, segment);
          }
          return expression;
        }

        if (resolution.kind === "missing") {
          diagnostics.push(diagnostic(
            value,
            "error",
            `Scope member "${`${chain.scope}.${chain.path.join(".")}`}" is not declared by the scope literal, ` +
            "so the compiler cannot bridge it.",
          ));
        } else if (resolution.kind === "opaque") {
          diagnostics.push(diagnostic(
            value,
            "error",
            `Scope member "${`${chain.scope}.${chain.path.join(".")}`}" crosses a nested scope the compiler ` +
            "cannot inspect. Use scope.get(...) with an explicit subscription instead.",
          ));
        }

        // Methods and nested scopes are callable values. Leaving the authored
        // chain intact keeps method calls and nested-scope references working.
        return value as ts.Expression;
      };
      const rewriteJsxValue = (expression: ts.Expression): ts.Expression => {
        const jsxValueVisitor: ts.Visitor = (value) => {
          const target = reactiveWriteOperand(value);
          if (target && reportUnsafeWrite(value, target)) return value;
          // Source positions in a call receive the atom; other arguments keep
          // their ordinary render-value lowering.
          if (ts.isCallExpression(value)) {
            const protectedIndexes = sourceArgumentIndexes(value, checker);
            if (protectedIndexes.size > 0) {
              let changed = false;
              const expression = ts.visitNode(value.expression, jsxValueVisitor) as ts.Expression;
              if (expression !== value.expression) changed = true;
              const args = value.arguments.map((argument, index) => {
                if (protectedIndexes.has(index)) return argument;
                const lowered = ts.visitNode(argument, jsxValueVisitor) as ts.Expression;
                if (lowered !== argument) changed = true;
                return lowered;
              });
              return changed
                ? factory.updateCallExpression(value, expression, value.typeArguments, args)
                : value;
            }
          }
          // An explicit `.value` read is still a JSX read of the atom. Lower
          // the whole expression to the subscription binding rather than
          // descending into the base identifier, which would leave the
          // binding (already the current value) with a second `.value`.
          const receiver = explicitValueReceiver(value);
          if (receiver && !isHiddenTarget(receiver)) {
            const baseName = atomReferenceName(receiver, atoms, atomMaps);
            if (baseName) return bindingForAtom(baseName, value);
            if (
              ts.isElementAccessExpression(receiver) &&
              ts.isIdentifier(receiver.expression) &&
              atomMaps.has(receiver.expression.text)
            ) {
              if (!canHoistDynamicSource(receiver)) {
                diagnostics.push(diagnostic(value, "error", "A dynamic atom selection captures a callback-local value and cannot be compiled into a component hook. Move the selection to component scope or use an explicit subscription."));
                return value;
              }
              return bindingForSource(receiver, receiver.getText(sourceFile), value);
            }
          }
          // Source API members (`safeValue`, `error`, `subscribe`, ...) stay
          // on the atom. Lowering the receiver to a value binding would read
          // the same property on the value instead of the source.
          if (isSourceApiMemberAccess(value, expression =>
            atomReferenceName(expression, atoms, atomMaps) !== undefined &&
            !isHiddenTarget(expression), hasValueMember)) return value;
          if (ts.isShorthandPropertyAssignment(value) && atoms.has(value.name.text) && !isHidden(value.name)) {
            return factory.createPropertyAssignment(value.name, bindingForAtom(value.name.text, value));
          }
          if (ts.isIdentifier(value) && atoms.has(value.text) && !isNamePosition(value) && !isHidden(value)) {
            return bindingForAtom(value.text, value);
          }
          if (
            ts.isPropertyAccessExpression(value) &&
            ts.isIdentifier(value.expression) &&
            atomMaps.has(value.expression.text) &&
            !isHidden(value.expression) &&
            atomFromMapAccess(value, atomMaps)
          ) {
            return bindingForAtom(atomFromMapAccess(value, atomMaps)!, value);
          }
          if (
            ts.isElementAccessExpression(value) &&
            ts.isIdentifier(value.expression) &&
            atomMaps.has(value.expression.text) &&
            !isHidden(value.expression)
          ) {
            if (!canHoistDynamicSource(value)) {
              diagnostics.push(diagnostic(value, "error", "A dynamic atom selection captures a callback-local value and cannot be compiled into a component hook. Move the selection to component scope or use an explicit subscription."));
              return value;
            }
            return bindingForSource(value, value.getText(sourceFile));
          }
          {
            const chain = scopeMemberChain(value, scopes);
            if (chain && !isHidden(chain.root)) {
              const rewritten = rewriteScopeChain(value, chain);
              if (rewritten) return rewritten;
            }
          }
          if (
            ts.isPropertyAccessExpression(value) &&
            ts.isIdentifier(value.expression) &&
            scopes.has(value.expression.text) &&
            !isHidden(value.expression)
          ) {
            return bindingForScope(value.expression.text, [value.name.text], value);
          }
          if (
            ts.isElementAccessExpression(value) &&
            ts.isIdentifier(value.expression) &&
            scopes.has(value.expression.text) &&
            !isHidden(value.expression) &&
            value.argumentExpression &&
            (ts.isStringLiteral(value.argumentExpression) || ts.isNumericLiteral(value.argumentExpression))
          ) {
            const key = value.argumentExpression.text;
            const resolution = resolveScopeMember(scopeMembers.get(value.expression.text), [key]);
            if (resolution.kind === "unknown" ||
                (resolution.kind === "source" && resolution.depth === 1)) {
              return bindingForScope(value.expression.text, [key], value);
            }
            if (resolution.kind === "missing") {
              diagnostics.push(diagnostic(
                value,
                "error",
                `Scope member "${`${value.expression.text}.${key}`}" is not declared by the scope literal, ` +
                "so the compiler cannot bridge it.",
              ));
            }
            return value;
          }
          if (
            ts.isElementAccessExpression(value) &&
            ts.isIdentifier(value.expression) &&
            scopes.has(value.expression.text) &&
            !isHidden(value.expression)
          ) {
            diagnostics.push(diagnostic(value, "error", "Dynamic scope-field reads are ambiguous. Use scope.get(key) with an explicit runtime boundary."));
            return value;
          }
          if (
            ts.isConditionalExpression(value) &&
            ts.isIdentifier(value.whenTrue) &&
            ts.isIdentifier(value.whenFalse) &&
            atoms.has(value.whenTrue.text) && !isHidden(value.whenTrue) &&
            atoms.has(value.whenFalse.text) && !isHidden(value.whenFalse)
          ) {
            if (!canHoistDynamicSource(value)) {
              diagnostics.push(diagnostic(value, "error", "A conditional atom selection captures a callback-local value and cannot be compiled into a component hook. Move the selection to component scope or use an explicit subscription."));
              return value;
            }
            return bindingForSource(value, value.getText(sourceFile));
          }
          return ts.visitEachChild(value, jsxValueVisitor, context);
        };
        return ts.visitNode(expression, jsxValueVisitor) as ts.Expression;
      };

      /**
       * Arithmetic and console logging in React hook callbacks read the live atom value at
       * invocation. Ambiguous bare reads still require an explicit value or
       * source reference. React owns when the callback runs.
       */
      const inspectedHookCallbacks = new Set<ts.Node>();
      /**
       * Resolve an inline callback or a directly referenced local/module
       * function so the boundary check covers `useEffect(handler)` as well as
       * `useEffect(() => ...)`.
       */
      const hookCallbackFor = (argument: ts.Expression | undefined): ts.FunctionLikeDeclarationBase | undefined => {
        if (!argument) return undefined;
        let callback = unwrapCast(argument);
        if (ts.isIdentifier(callback)) {
          const resolved = resolveNamedFormula(callback, unwrapCast, lexical);
          if (resolved) return resolved;
          const declaration = lexical.getSymbolAtLocation(callback)?.valueDeclaration;
          if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return undefined;
          callback = unwrapCast(declaration.initializer);
        }
        return ts.isArrowFunction(callback) || ts.isFunctionExpression(callback) ? callback : undefined;
      };
      const reportHookCallbackReads = (
        callback: ts.FunctionLikeDeclarationBase,
        hook: string,
      ): void => {
        if (inspectedHookCallbacks.has(callback)) return;
        inspectedHookCallbacks.add(callback);
        const local = callback.pos >= node.pos && callback.end <= node.end;
        const callbackAtoms = local ? atoms : moduleAtoms;
        const callbackMaps = local ? atomMaps : moduleAtomMaps;
        const hidden = local ? isHidden : (identifier: ts.Identifier) =>
          isShadowedName(identifier.text, identifier, sourceFile);
        const hiddenTarget = (expression: ts.Expression): boolean => isHiddenTarget(expression, hidden);
        const explicitAtomApis = new Set(["read", "write", "atomRef", "useAtomValue", "useWritable"]);
        const calledName = (callee: ts.Expression): string | undefined =>
          ts.isIdentifier(callee) ? callee.text :
            ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        const report = (site: ts.Node, atomName: string): void => {
          diagnostics.push(diagnostic(site, "error",
            `Atom "${atomName}" has an ambiguous use inside a ${hook} callback. Read ${atomName}.value, use read(${atomName}), capture useAtomValue(${atomName}) at component scope, or pass the source with atomRef(${atomName}).`));
        };
        const read = (expression: ts.Expression, atomName: string): void => {
          if (isArithmeticOperand(expression) || isConsoleLogArgument(expression, lexical)) sourceValueReads.add(expression);
          else report(expression, atomName);
        };
        const inspect = (child: ts.Node): void => {
          // JSX expressions receive subscription bindings; type positions are
          // not runtime reads.
          if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) ||
              ts.isJsxFragment(child) || ts.isJsxExpression(child) || ts.isTypeNode(child)) return;
          if (ts.isCallExpression(child)) {
            // Nested hook callbacks are reported by their own call site.
            if (reactNonJsxHook(child.expression)) return;
            if (factoryKind(child, imports, checker) === "derived") return;
            const api = calledName(child.expression);
            if (api && explicitAtomApis.has(api)) {
              // The first argument is the atom source itself; later arguments
              // are still value positions.
              child.arguments.forEach((argument, index) => { if (index > 0) inspect(argument); });
              return;
            }
            // Any call whose parameter expects a source keeps the atom; the
            // remaining arguments are still inspected as value positions.
            const protectedIndexes = sourceArgumentIndexes(child, checker);
            if (protectedIndexes.size > 0) {
              child.arguments.forEach((argument, index) => {
                if (!protectedIndexes.has(index)) inspect(argument);
              });
              return;
            }
          }
          // A write target and its right side are lowered as a unit.
          if (ts.isBinaryExpression(child) && isAssignmentOperator(child.operatorToken.kind) &&
              !hiddenTarget(child.left) && atomReferenceName(child.left, callbackAtoms, callbackMaps)) return;
          // Atom field writes lower the source object and the right side as a
          // unit too, so a bare atom read there is a value position.
          if (ts.isBinaryExpression(child) && isAssignmentOperator(child.operatorToken.kind) &&
              !hiddenTarget(child.left) && atomFieldWrite(child)) return;
          // An unresolvable atom-map write is reported by the write pass; its
          // right side is not lowered, so bare reads there still violate the
          // boundary.
          if (ts.isBinaryExpression(child) && isAssignmentOperator(child.operatorToken.kind) &&
              !hiddenTarget(child.left) && unresolvedAtomMapAccessBase(child.left, callbackMaps)) {
            inspect(child.right);
            return;
          }
          // Destructured atom writes lower the targets, not the right side.
          if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
              (ts.isObjectLiteralExpression(child.left) || ts.isArrayLiteralExpression(child.left)) &&
              destructuredAtomTargets(child.left, callbackAtoms, callbackMaps, hiddenTarget).length > 0) {
            inspect(child.right);
            return;
          }
          // ++/-- on an atom is a write, not a value read.
          if ((ts.isPrefixUnaryExpression(child) || ts.isPostfixUnaryExpression(child)) &&
              (child.operator === ts.SyntaxKind.PlusPlusToken || child.operator === ts.SyntaxKind.MinusMinusToken) &&
              !hiddenTarget(child.operand) && atomReferenceName(child.operand, callbackAtoms, callbackMaps)) return;
          // Same for unresolvable atom-map updates, reported by the write pass.
          if ((ts.isPrefixUnaryExpression(child) || ts.isPostfixUnaryExpression(child)) &&
              (child.operator === ts.SyntaxKind.PlusPlusToken || child.operator === ts.SyntaxKind.MinusMinusToken) &&
              !hiddenTarget(child.operand) && unresolvedAtomMapAccessBase(child.operand, callbackMaps)) return;
          // Any explicit atom member access (.value, .next, .subscribe, ...)
          // deliberately uses the source object.
          if ((ts.isPropertyAccessExpression(child) || ts.isElementAccessExpression(child)) &&
              !hiddenTarget(child.expression) &&
              atomReferenceName(unwrapCast(child.expression), callbackAtoms, callbackMaps)) return;
          if (ts.isShorthandPropertyAssignment(child) && callbackAtoms.has(child.name.text) && !hidden(child.name)) {
            report(child.name, child.name.text);
            return;
          }
          if (ts.isIdentifier(child) && callbackAtoms.has(child.text) && !isNamePosition(child) && !hidden(child)) {
            read(child, child.text);
            return;
          }
          if ((ts.isPropertyAccessExpression(child) || ts.isElementAccessExpression(child)) &&
              ts.isIdentifier(child.expression) && !hidden(child.expression)) {
            const atomName = atomFromMapAccess(child, callbackMaps);
            if (atomName) { read(child, atomName); return; }
            if (ts.isElementAccessExpression(child) && callbackMaps.has(child.expression.text)) {
              report(child, child.expression.text);
              return;
            }
          }
          ts.forEachChild(child, inspect);
        };
        ts.forEachChild(callback, inspect);
      };

      /**
       * Generated bindings initialize at the insertion point, so any
       * statement before it that reads a binding crashes with a temporal
       * dead zone error: either eagerly rendered JSX, or a closure invoked
       * before the declarations whose body — or an eagerly invoked inner
       * closure — renders reactive JSX. The conditional-return guard covers
       * returns; this covers eager reads. The shape is diagnosed, not
       * reordered, mirroring the conditional-return handling.
       */
      const reportEagerBindingReads = (): void => {
        if (insertionIndex === 0 || bindingReferenceSites.length === 0) return;
        const unwrap = (expression: ts.Expression): ts.Expression => {
          let current = expression;
          while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) ||
                 ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current) ||
                 ts.isSatisfiesExpression(current)) current = current.expression;
          return current;
        };
        const statementIndexOf = (target: ts.Node): number => {
          let current: ts.Node | undefined = target;
          while (current && current.parent && current.parent !== functionBody) current = current.parent;
          return current ? functionBody.statements.indexOf(current as ts.Statement) : -1;
        };
        /** The nearest enclosing closure: invoking it evaluates the site. */
        const enclosingClosure = (site: ts.Node): ts.FunctionLikeDeclarationBase | undefined => {
          let current: ts.Node | undefined = site;
          while (current && current !== functionBody && current !== node) {
            if (ts.isFunctionLike(current)) return current as ts.FunctionLikeDeclarationBase;
            current = current.parent;
          }
          return undefined;
        };
        const closures: ts.FunctionLikeDeclarationBase[] = [];
        const collectClosures = (child: ts.Node): void => {
          if (child !== node && ts.isFunctionLike(child)) closures.push(child as ts.FunctionLikeDeclarationBase);
          ts.forEachChild(child, collectClosures);
        };
        collectClosures(functionBody);
        const declaredName = (closure: ts.FunctionLikeDeclarationBase): string | undefined => {
          if (ts.isFunctionDeclaration(closure)) return closure.name?.text;
          if (ts.isVariableDeclaration(closure.parent) && ts.isIdentifier(closure.parent.name)) return closure.parent.name.text;
          return undefined;
        };
        const closureStatementIndex = new Map<ts.FunctionLikeDeclarationBase, number>(
          closures.map(closure => [closure, statementIndexOf(closure)]));
        /** Resolve an invoked name to component-body closures. */
        const resolveName = (identifier: ts.Identifier, statement: number): ts.FunctionLikeDeclarationBase[] => {
          if (isShadowedName(identifier.text, identifier, node)) return [];
          return closures.filter(closure => {
            if (declaredName(closure) !== identifier.text) return false;
            // Hoisted function declarations resolve from anywhere; bound
            // closures must already be declared at the call's statement.
            if (ts.isFunctionDeclaration(closure)) return true;
            const index = closureStatementIndex.get(closure) ?? -1;
            return index >= 0 && index <= statement;
          });
        };
        /** Calls and synchronous array methods that run their closure arguments immediately. */
        const syncInvokers = new Set(["map", "filter", "forEach", "find", "findIndex", "findLast", "findLastIndex",
          "some", "every", "reduce", "reduceRight", "flatMap", "sort", "toSorted"]);
        const invokedClosures = (call: ts.CallExpression, statement: number): ts.FunctionLikeDeclarationBase[] => {
          const resolved = new Set<ts.FunctionLikeDeclarationBase>();
          const consider = (expression: ts.Expression): void => {
            const value = unwrap(expression);
            if (ts.isFunctionLike(value)) resolved.add(value as ts.FunctionLikeDeclarationBase);
            else if (ts.isIdentifier(value)) for (const target of resolveName(value, statement)) resolved.add(target);
          };
          consider(call.expression);
          if (ts.isIdentifier(call.expression) && reactNonJsxHook(call.expression) === "useMemo" && call.arguments.length) {
            // useMemo runs its factory during the call, unlike the deferred
            // effect-style hooks.
            consider(call.arguments[0]);
          }
          if (ts.isPropertyAccessExpression(call.expression) && syncInvokers.has(call.expression.name.text)) {
            for (const argument of call.arguments) consider(argument);
          }
          return [...resolved];
        };
        // Direct references: the nearest enclosing closure reads the binding
        // when invoked; a site above any closure renders eagerly with its
        // statement.
        const siteSets = new Map<ts.FunctionLikeDeclarationBase, Set<ts.Node>>();
        for (const site of bindingReferenceSites) {
          const closure = enclosingClosure(site);
          if (closure) {
            let sites = siteSets.get(closure);
            if (!sites) siteSets.set(closure, sites = new Set());
            sites.add(site);
          } else {
            const index = statementIndexOf(site);
            if (index >= 0 && index < insertionIndex) {
              const statement = functionBody.statements[index];
              diagnostics.push(diagnostic(statement, "error",
                "This statement renders reactive JSX before the generated subscription bindings are declared, reading a binding before initialization. Move the statement below the reactive declarations, or move the reactive JSX read into a closure invoked after them."));
            }
          }
        }
        // A closure that eagerly invokes — or passes to a synchronous
        // invoker — another closure inherits its references, so chained
        // helpers are covered too.
        let changed = true;
        while (changed) {
          changed = false;
          for (const closure of closures) {
            if (!closure.body) continue;
            const inherit = (expression: ts.Expression): void => {
              const value = unwrap(expression);
              let source: ts.FunctionLikeDeclarationBase | undefined;
              if (ts.isFunctionLike(value)) source = value as ts.FunctionLikeDeclarationBase;
              else if (ts.isIdentifier(value)) {
                const targets = resolveName(value, closureStatementIndex.get(closure) ?? -1);
                if (targets.length === 1) source = targets[0];
              }
              if (!source || source === closure) return;
              const sites = siteSets.get(source);
              if (!sites?.size) return;
              let target = siteSets.get(closure);
              if (!target) siteSets.set(closure, target = new Set());
              for (const site of sites) if (!target.has(site)) { target.add(site); changed = true; }
            };
            const walkEager = (child: ts.Node): void => {
              if (ts.isFunctionLike(child) && child !== closure) return;
              if (ts.isCallExpression(child)) {
                inherit(child.expression);
                if (ts.isPropertyAccessExpression(child.expression) && syncInvokers.has(child.expression.name.text)) {
                  for (const argument of child.arguments) inherit(argument);
                }
              }
              ts.forEachChild(child, walkEager);
            };
            walkEager(closure.body);
          }
        }
        // A pre-insertion statement that eagerly invokes a closure holding
        // binding references crashes on every render.
        for (let index = 0; index < insertionIndex; index++) {
          const statement = functionBody.statements[index];
          const walkEager = (child: ts.Node): void => {
            if (ts.isFunctionLike(child)) return;
            if (ts.isCallExpression(child)) {
              for (const target of invokedClosures(child, index)) {
                const sites = siteSets.get(target);
                if (!sites?.size) continue;
                const name = declaredName(target);
                diagnostics.push(diagnostic(child, "error",
                  `This eager call runs before the generated subscription bindings are declared, so ${name ? `"${name}"` : "an inline closure"} would read a binding before initialization. Move the call below the reactive declarations, or move the reactive JSX out of the eagerly invoked closure.`));
                break;
              }
            }
            ts.forEachChild(child, walkEager);
          };
          walkEager(statement);
        }
      };

      const eagerReadSites: Array<{ read: ts.Node; statementIndex: number }> = [];
      const hasCompatibleRefValue = (expression: ts.Expression, atom: ts.Expression | undefined): boolean => {
        if (checker) {
          const expected = checker.getContextualType(expression);
          const sourceType = checker.getTypeAtLocation(atom ?? expression);
          const value = atom && sourceType.getProperty("value");
          const actual = value ? checker.getTypeOfSymbolAtLocation(value, atom!) : sourceType;
          if (expected && !(expected.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) &&
              !(actual.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) {
            return checker.isTypeAssignableTo(actual, expected);
          }
        }
        if (!atom || !ts.isIdentifier(atom)) return false;
        const declaration = lexical.getSymbolAtLocation(atom)?.valueDeclaration;
        if (!declaration || !ts.isVariableDeclaration(declaration) || !declaration.initializer) return false;
        const initializer = unwrapCast(declaration.initializer);
        // Without a semantic program, an explicit React ref type annotation
        // proves the slot is compatible. Type arguments on the factory call
        // (`atom<RefObject<T>>(...)`) are annotations too.
        const annotation = declaration.type?.getText(sourceFile) ??
          (ts.isCallExpression(initializer) && initializer.typeArguments?.length
            ? initializer.typeArguments.map(argument => argument.getText(sourceFile)).join(', ')
            : undefined);
        if (annotation &&
            /\b(?:Ref|RefObject|RefCallback|MutableRefObject|ForwardedRef)\b/.test(annotation)) {
          return true;
        }
        if (!ts.isCallExpression(initializer)) return false;
        const seed = initializer.arguments[0] && unwrapCast(initializer.arguments[0]);
        // `createRef()` returns a ref object without needing type resolution.
        if (seed && ts.isCallExpression(seed) && ts.isIdentifier(seed.expression) &&
            seed.expression.text === "createRef") {
          return true;
        }
        if (factoryKind(initializer, imports, checker) !== "atom" || !seed) return false;
        return ts.isArrowFunction(seed) || ts.isFunctionExpression(seed) ||
          ts.isObjectLiteralExpression(seed) && seed.properties.some(property =>
            (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
            staticPropertyName(property.name) === "current");
      };
      const visit: ts.Visitor = (child) => {
        if (ts.isCallExpression(child)) {
          const hook = reactNonJsxHook(child.expression);
          if (hook) {
            const callback = hookCallbackFor(child.arguments[0]);
            if (callback) reportHookCallbackReads(callback, hook);
          }
        }
        if (isDerivedCall(child)) {
          return lowerDerivedCallback(child, atoms, node, atomMaps, isHidden);
        }
        if (isComponent && ts.isVariableDeclaration(child) && localReactiveDeclarations.has(child) && child.initializer) {
          needsRuntimeImport = true;
          const initializer = ts.visitNode(child.initializer, visit) as ts.Expression;
          return factory.updateVariableDeclaration(
            child,
            child.name,
            child.exclamationToken,
            child.type,
            factory.createCallExpression(factory.createIdentifier("useStreamixLocal"), undefined, [
              factory.createArrowFunction(
                undefined,
                undefined,
                [],
                undefined,
                factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
                initializer,
              ),
            ]),
          );
        }
        if (
          ts.isBinaryExpression(child) &&
          child.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          (ts.isObjectLiteralExpression(child.left) || ts.isArrayLiteralExpression(child.left))
        ) {
          if (reportUnsafeWrite(child, child.left, true)) return child;
          if (reactiveWriteTarget(child.left, atoms, atomMaps, scopes, isHiddenTarget)) {
            const targets = destructuredAtomTargets(child.left, atoms, atomMaps, isHiddenTarget);
            const readOnly = targets.find(target => target.source && !isWritableTarget(target.source, target.atomName));
            if (readOnly) {
              diagnostics.push(diagnostic(child, "error", `Cannot assign to read-only atom binding \"${readOnly.atomName}\" through destructuring.`));
            } else if (targets.length > 0 && targets.every(target => target.known)) {
              return writeDestructuredAtoms(factory, child.right, targets, atoms, atomMaps, context, checker);
            } else {
              diagnostics.push(diagnostic(child, "error", "Mixed destructured atom assignment or unsupported atom target pattern. Use separate .next(value) calls for atom targets."));
            }
            // The JSX handler read pass must preserve the rejected lvalue.
            rejectedWrites.add(child);
            return child;
          }
        }
        if (ts.isBinaryExpression(child) && isAssignmentOperator(child.operatorToken.kind) &&
            !isHiddenTarget(child.left) && unresolvedAtomMapAccessBase(child.left, atomMaps)) {
          reportUnresolvedMapWrite(child.left);
          rejectedWrites.add(child);
          return child;
        }
        if (ts.isBinaryExpression(child) && isAssignmentOperator(child.operatorToken.kind) &&
            !isHiddenTarget(child.left) && (atomReferenceName(child.left, atoms, atomMaps) || atomFieldWrite(child))) {
          const lowered = lowerAssignmentExpression(child, assignmentValueUsed(child));
          return lowered ?? child;
        }
        if (ts.isPrefixUnaryExpression(child) || ts.isPostfixUnaryExpression(child)) {
          const operand = child.operand;
          const atomName = isHiddenTarget(operand) ? undefined : atomReferenceName(operand, atoms, atomMaps);
          const isIncrement = child.operator === ts.SyntaxKind.PlusPlusToken;
          const isDecrement = child.operator === ts.SyntaxKind.MinusMinusToken;
          if (atomName && (isIncrement || isDecrement)) {
            if (!isWritableTarget(operand, atomName)) {
              diagnostics.push(diagnostic(child, "error", `Cannot update read-only atom binding \"${atomName}\". Write to a writable source instead.`));
              return child;
            }
            return updateAtom(factory, operand, isIncrement, ts.isPostfixUnaryExpression(child));
          }
          if ((isIncrement || isDecrement) && !isHiddenTarget(operand) &&
              unresolvedAtomMapAccessBase(operand, atomMaps)) {
            reportUnresolvedMapWrite(operand);
            rejectedWrites.add(child);
            return child;
          }
        }
        const writeTarget = reactiveWriteOperand(child);
        if (writeTarget && !isScopeSetterWrite(child, writeTarget, scopeMembers) && reportUnsafeWrite(child, writeTarget)) return child;

        const receiver = ownsEagerReads && explicitValueReceiver(child);
        if (receiver && ts.isExpression(child) &&
            !isHiddenTarget(receiver) && atomReferenceName(receiver, atoms, atomMaps)) {
          const position = renderValuePosition(child, node);
          if (position) {
            const statementIndex = ts.isStatement(position) ? functionBody.statements.indexOf(position) : -1;
            if (statementIndex >= 0) eagerReadSites.push({ read: child, statementIndex });
            return rewriteJsxValue(child);
          }
        }

        if (ts.isJsxSpreadAttribute(child)) {
          // A spread places an object's properties on the element, so atom
          // reads inside it are value reads, not transport props. Plain
          // objects and arbitrary expressions stay untouched.
          const lowered = rewriteJsxValue(child.expression);
          return lowered === child.expression ? child : factory.updateJsxSpreadAttribute(child, lowered);
        }

        if (ts.isJsxExpression(child) && child.expression) {
          // A reactive native ref is a value read when its value fits the ref slot.
          if (ts.isJsxAttribute(child.parent) && child.parent.name.getText(sourceFile) === "ref" &&
              isNativeJsxAttribute(child.parent)) {
            const expression = unwrapCast(child.expression);
            const receiver = unwrapCast(explicitValueReceiver(expression) ?? expression);
            const atom = !isHiddenTarget(receiver) && atomReferenceName(receiver, atoms, atomMaps) ? receiver : undefined;
            if ((atom || isScopeMemberRead(receiver, scopes, isHidden)) && !hasCompatibleRefValue(child.expression, atom)) {
              diagnostics.push(diagnostic(child, "error",
                "React's ref slot needs a compatible ref object or callback. Pass a React ref, store a compatible ref in the atom, or use a different prop name to transport the atom."));
              return child;
            }
          }
          if (ts.isArrowFunction(child.expression) || ts.isFunctionExpression(child.expression)) {
            const lowered = ts.visitNode(child.expression, visit) as ts.Expression;
            return factory.updateJsxExpression(child, rewriteAtomReads(lowered, atoms, atomMaps, context, child.expression, isHidden, rejectedWrites, hasValueMember, checker));
          }
          if (isSharedAtomComponentProp(child, atoms, atomMaps)) {
            return child;
          }
          return factory.updateJsxExpression(child, rewriteJsxValue(child.expression));
        }

        return ts.visitEachChild(child, visit, context);
      };

      const body = ts.visitEachChild(functionBody, visit, context) as ts.Block;
      for (const site of eagerReadSites) {
        if (site.statementIndex < insertionIndex) diagnostics.push(diagnostic(site.read, "error",
          "This render-time atom read precedes the generated subscription. Move it below the reactive declarations or read it through useAtomValue at component scope."));
      }
      if (isComponent) reportEagerBindingReads();
      if (!isComponent && bindings.length > 0) {
        diagnostics.push(diagnostic(node, "error", "Reactive JSX in a non-component function cannot use generated React hooks. Rename it as a React component or use an explicit component boundary."));
        return node;
      }
      if (bindings.length === 0 && (!isComponent || localReactiveDeclarations.size === 0)) {
        // Write-only helpers still need their lowered bodies. Returning the
        // original node here discarded `count = value` and `count++` whenever
        // JSX did not introduce a subscription binding.
        return body === functionBody ? node : updateFunctionLike(factory, node, body);
      }

      // Trace only after React commits. Recording while the function body is
      // evaluated would itself be an observable render-phase side effect and
      // would lie for interrupted concurrent renders. Arrow and memo/forwardRef
      // components trace under their declared name.
      if (traceName && /^[A-Z]/.test(traceName)) {
        bindings.push(factory.createExpressionStatement(factory.createCallExpression(
          factory.createIdentifier("useStreamixAfterCommit"),
          undefined,
          [
            factory.createArrowFunction(
              undefined,
              undefined,
              [],
              undefined,
              factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
              factory.createBlock([
                factory.createExpressionStatement(factory.createCallExpression(
                  factory.createIdentifier("__streamixTrace"),
                  undefined,
                  [factory.createStringLiteral("render"), factory.createStringLiteral(traceName)],
                )),
              ], true),
            ),
            // Attribution list: the runtime traces this render only when one
            // of these sources was written since this component's last commit.
            factory.createArrayLiteralExpression([...traceSources.values()]),
          ],
        )));
      }

      const statements = [
        ...body.statements.slice(0, insertionIndex),
        ...bindings,
        ...body.statements.slice(insertionIndex),
      ];
      const updatedBody = factory.updateBlock(body, statements);
      return updateFunctionLike(factory, node, updatedBody);
    };

    const transformInitializer = (expr: ts.Expression, traceName?: string, wrappedByReact = false): ts.Expression => {
      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return transformFunction(expr, traceName, wrappedByReact);
      // A component-shaped callback remains a React render function when it is
      // passed through an application HOC.  React's built-ins are merely the
      // common case; restricting this rewrite to their spelling made ordinary
      // HOCs leave atom objects in JSX.
      if (ts.isCallExpression(expr) && expr.arguments.length > 0 &&
          (isReactWrapper(expr.expression) || (!!traceName && /^[A-Z]/.test(traceName)))) {
        const first = transformInitializer(expr.arguments[0], traceName, wrappedByReact || isReactWrapper(expr.expression));
        return first === expr.arguments[0] ? expr : factory.updateCallExpression(expr, expr.expression, expr.typeArguments, [first, ...expr.arguments.slice(1)]);
      }
      return expr;
    };

    const transformClassComponent = (node: ts.ClassDeclaration): readonly ts.Statement[] | undefined => {
      const isDefault = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
      // An anonymous class has no module binding to preserve, but a default
      // export is still a stable component boundary. Give both generated
      // declarations private names and keep the default export on the wrapper.
      if ((!node.name && !isDefault) || (node.name && !/^[A-Z]/.test(node.name.text))) return undefined;
      const publicName = node.name?.text ?? 'StreamixDefaultExport';
      let hasJsx = false;
      const findJsx = (child: ts.Node): void => {
        if (child !== node && ts.isClassLike(child)) return;
        if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) hasJsx = true;
        if (!hasJsx) ts.forEachChild(child, findJsx);
      };
      findJsx(node);
      if (!hasJsx) return undefined;

      const writeSource = (target: ts.Expression): string | undefined => {
        target = unwrapCast(target);
        let base = target;
        while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) base = base.expression;
        if (ts.isIdentifier(base) && isShadowedName(base.text, base, node)) return undefined;
        return atomReferenceName(target, moduleAtoms, moduleAtomMaps) ??
          (ts.isPropertyAccessExpression(target) && target.name.text === 'value'
            ? atomReferenceName(target.expression, moduleAtoms, moduleAtomMaps) : undefined);
      };
      const reportWrite = (target: ts.Expression, site: ts.Node): void => {
        const names = ts.isObjectLiteralExpression(target) || ts.isArrayLiteralExpression(target)
          ? destructuredAtomTargets(target, moduleAtoms, moduleAtomMaps)
              .filter(target => target.known && !isShadowedName(target.atomName, site, node)).map(target => target.atomName)
          : [writeSource(target)].filter((name): name is string => !!name);
        for (const name of new Set(names)) diagnostics.push(diagnostic(site, 'error',
          `Implicit atom writes inside class components are not supported. Use ${name}.next(value) to update the source.`));
        if (names.length > 0 || isScopeSetterWrite(site, target, moduleScopeMembers)) return;
        const unsupported = reactiveWriteTarget(target, moduleAtoms, moduleAtomMaps, moduleScopes, expression => {
          let base = unwrapCast(expression);
          while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) base = unwrapCast(base.expression);
          return ts.isIdentifier(base) && isShadowedName(base.text, base, node);
        });
        if (unsupported) diagnostics.push(diagnostic(unsupported, 'error',
          'Implicit reactive writes inside class components are not supported. Use the source\'s .next(value) or scope.set(key, value) API.'));
      };
      const inspectWrites = (child: ts.Node): void => {
        if (child !== node && ts.isClassLike(child)) return;
        const target = reactiveWriteOperand(child);
        if (target) reportWrite(target, child);
        ts.forEachChild(child, inspectWrites);
      };
      inspectWrites(node);
      const atomSources = new Set<string>();
      const scopeSources = new Map<string, Set<string>>();
      // The outer function owns both the subscriptions and their snapshots.
      // Keeping the snapshots in a private prop gives the class a normal
      // render input rather than making it re-read mutable sources itself.
      const snapshot = (key: string): ts.Expression => factory.createElementAccessExpression(
        factory.createPropertyAccessExpression(
          asAny(factory.createPropertyAccessExpression(factory.createThis(), "props")),
          "__streamixBindings",
        ),
        factory.createStringLiteral(key),
      );
      const recordScope = (scope: string, path: readonly string[]): void => {
        let properties = scopeSources.get(scope);
        if (!properties) scopeSources.set(scope, properties = new Set());
        properties.add(path.join('.'));
      };
      const rewriteExpression = (expression: ts.Expression): ts.Expression => {
        const visit: ts.Visitor = value => {
          // Snapshots are render inputs, never assignment targets. Keep the
          // authored lvalue even when a diagnostic rejects an implicit write.
          if (ts.isBinaryExpression(value) && isAssignmentOperator(value.operatorToken.kind)) {
            return factory.updateBinaryExpression(value, value.left, value.operatorToken,
              ts.visitNode(value.right, visit) as ts.Expression);
          }
          if ((ts.isPrefixUnaryExpression(value) || ts.isPostfixUnaryExpression(value)) &&
              (value.operator === ts.SyntaxKind.PlusPlusToken || value.operator === ts.SyntaxKind.MinusMinusToken)) return value;
          if (ts.isDeleteExpression(value)) return value;
          if (ts.isForOfStatement(value)) return factory.updateForOfStatement(value, value.awaitModifier, value.initializer,
            ts.visitNode(value.expression, visit) as ts.Expression, ts.visitNode(value.statement, visit) as ts.Statement);
          if (ts.isForInStatement(value)) return factory.updateForInStatement(value, value.initializer,
            ts.visitNode(value.expression, visit) as ts.Expression, ts.visitNode(value.statement, visit) as ts.Statement);
          // Explicit source methods (especially .next) must keep their source
          // receiver. Their call arguments still descend through the visitor.
          if ((ts.isPropertyAccessExpression(value) || ts.isElementAccessExpression(value)) &&
              !explicitValueReceiver(value) &&
              writeSource(value.expression)) return value;
          if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) &&
              moduleScopes.has(value.expression.text) && ['get', 'set', 'dispose', 'subscribe'].includes(value.name.text) &&
              !isShadowedName(value.expression.text, value, node)) return value;
          {
            // Class snapshots follow the same member classification as JSX:
            // nested scopes bridge through their leaves, methods stay calls.
            const chain = scopeMemberChain(value, moduleScopes);
            if (chain && !isShadowedName(chain.root.text, chain.root, node)) {
              const resolution = resolveScopeMember(moduleScopeMembers.get(chain.scope), chain.path);
              if (resolution.kind === 'source') {
                const prefix = chain.path.slice(0, resolution.depth);
                recordScope(chain.scope, prefix);
                let expression: ts.Expression = snapshot(`${chain.scope}.${prefix.join('.')}`);
                for (const segment of chain.path.slice(resolution.depth)) {
                  expression = factory.createPropertyAccessExpression(expression, segment);
                }
                return expression;
              }
              if (resolution.kind === 'missing' || resolution.kind === 'opaque') {
                diagnostics.push(diagnostic(
                  value,
                  'error',
                  resolution.kind === 'missing'
                    ? `Scope member "${`${chain.scope}.${chain.path.join('.')}`}" is not declared by the scope literal, so the compiler cannot bridge it.`
                    : `Scope member "${`${chain.scope}.${chain.path.join('.')}`}" crosses a nested scope the compiler cannot inspect. Use scope.get(...) with an explicit subscription instead.`,
                ));
                return value;
              }
              if (resolution.kind !== 'unknown') return value;
            }
          }
          if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) &&
              moduleScopes.has(value.expression.text) && !isShadowedName(value.expression.text, value, node)) {
            recordScope(value.expression.text, [value.name.text]);
            return snapshot(`${value.expression.text}.${value.name.text}`);
          }
          const receiver = explicitValueReceiver(value);
          const atomName = receiver && writeSource(receiver);
          if (atomName) {
            atomSources.add(atomName);
            return snapshot(atomName);
          }
          if (ts.isIdentifier(value) && moduleAtoms.has(value.text) && !isNamePosition(value) &&
              !isShadowedName(value.text, value, node)) {
            atomSources.add(value.text);
            return snapshot(value.text);
          }
          return ts.visitEachChild(value, visit, context);
        };
        return ts.visitNode(expression, visit) as ts.Expression;
      };
      const render = node.members.find((member): member is ts.MethodDeclaration =>
        ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.name.text === 'render');
      const visit: ts.Visitor = child => {
        if (ts.isJsxExpression(child) && child.expression &&
            !isSharedAtomComponentProp(child, moduleAtoms, moduleAtomMaps))
          return factory.updateJsxExpression(child, rewriteExpression(child.expression));
        const receiver = render && explicitValueReceiver(child);
        if (render && receiver && ts.isExpression(child) && writeSource(receiver) &&
            renderValuePosition(child, render)) return rewriteExpression(child);
        return ts.visitEachChild(child, visit, context);
      };
      const rewritten = ts.visitEachChild(node, visit, context) as ts.ClassDeclaration;
      if (atomSources.size === 0 && scopeSources.size === 0) return undefined;

      const internalName = factory.createIdentifier(`__Streamix${publicName}`);
      const classModifiers = node.modifiers?.filter(modifier =>
        modifier.kind !== ts.SyntaxKind.ExportKeyword && modifier.kind !== ts.SyntaxKind.DefaultKeyword);
      const internal = factory.updateClassDeclaration(rewritten, classModifiers, internalName,
        rewritten.typeParameters, rewritten.heritageClauses, rewritten.members);
      const wrapperModifiers = node.modifiers?.filter(modifier =>
        modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DefaultKeyword);
      const hookStatements: ts.Statement[] = [];
      const snapshots: ts.ObjectLiteralElementLike[] = [];
      for (const atomName of atomSources) {
        const binding = factory.createIdentifier(nextGeneratedName("__streamixClassBinding"));
        needsRuntimeImport = true;
        hookStatements.push(factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
          factory.createVariableDeclaration(binding, undefined, undefined, factory.createCallExpression(
            factory.createIdentifier("useStreamixSource"), undefined,
            [factory.createIdentifier(atomName), factory.createStringLiteral(atomName)],
          )),
        ], ts.NodeFlags.Const)));
        snapshots.push(factory.createPropertyAssignment(atomName, binding));
      }
      for (const [scopeName, properties] of scopeSources) for (const memberPath of properties) {
        const path = memberPath.split('.');
        const key = `${scopeName}.${memberPath}`;
        const binding = factory.createIdentifier(nextGeneratedName("__streamixClassBinding"));
        needsRuntimeImport = true;
        hookStatements.push(factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
          factory.createVariableDeclaration(binding, undefined, undefined, factory.createCallExpression(
            factory.createIdentifier("useStreamixSource"), undefined,
            [createScopeSourceExpression(factory, scopeName, path), factory.createStringLiteral(key)],
          )),
        ], ts.NodeFlags.Const)));
        snapshots.push(factory.createPropertyAssignment(factory.createStringLiteral(key), binding));
      }
      const props = factory.createIdentifier("props");
      const parameter = factory.createParameterDeclaration(undefined, undefined, props, undefined,
        isJavaScript ? undefined : factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword));
      const wrappedClass = factory.createJsxSelfClosingElement(internalName, undefined,
        factory.createJsxAttributes([
          factory.createJsxSpreadAttribute(props),
          factory.createJsxAttribute(factory.createIdentifier("__streamixBindings"),
            factory.createJsxExpression(undefined, factory.createObjectLiteralExpression(snapshots, false))),
        ]));
      const wrapper = factory.createFunctionDeclaration(wrapperModifiers, undefined, factory.createIdentifier(publicName),
        undefined, [parameter], undefined, factory.createBlock([
          ...hookStatements,
          factory.createReturnStatement(wrappedClass),
        ], true));
      return [internal, wrapper];
    };
    return file => {
      const statements: ts.Statement[] = [];
      for (const statement of file.statements) {
        if (ts.isClassDeclaration(statement)) {
          const adopted = transformClassComponent(statement);
          if (adopted) { statements.push(...adopted); continue; }
        }
        if (ts.isFunctionDeclaration(statement)) {
          const isDefault = statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.DefaultKeyword);
          statements.push(transformFunction(statement, isDefault ? "DefaultExport" : statement.name?.text));
          continue;
        }
        if (ts.isVariableStatement(statement)) {
          const declarations = statement.declarationList.declarations.map(declaration => {
            if (!declaration.initializer) return declaration;
            const init = ts.visitNode(declaration.initializer, lowerModuleFormulas) as ts.Expression;
            if (!ts.isIdentifier(declaration.name)) {
              return init === declaration.initializer ? declaration : factory.updateVariableDeclaration(declaration, declaration.name, declaration.exclamationToken, declaration.type, init);
            }
            const updated = transformInitializer(init, declaration.name.text);
            return updated === declaration.initializer ? declaration : factory.updateVariableDeclaration(declaration, declaration.name, declaration.exclamationToken, declaration.type, updated);
          });
          statements.push(factory.updateVariableStatement(statement, statement.modifiers,
            factory.updateVariableDeclarationList(statement.declarationList, declarations)));
          continue;
        }
        if (ts.isExportAssignment(statement)) {
          const init = ts.visitNode(statement.expression, lowerModuleFormulas) as ts.Expression;
          const expr = transformInitializer(init, statement.isExportEquals ? undefined : "DefaultExport");
          statements.push(expr === statement.expression ? statement : factory.updateExportAssignment(statement, statement.modifiers, expr));
          continue;
        }
        statements.push(ts.isExpressionStatement(statement)
          ? ts.visitNode(statement, lowerModuleFormulas, ts.isStatement)!
          : statement);
      }
      return factory.updateSourceFile(file, statements);
    };
  };

  // Nested components need an independent hook lifetime. The top-level class
  // adapter above provides that lifetime through its generated wrapper.
  const localFormulas = findLocalFormulaCallbacks(sourceFile, unwrapCast, isDerivedCall, checker);
  const visitedNamed = new Set<ts.Node>();
  const inspectSkipped = (node: ts.Node): void => {
    // Validate authored calls independently of adoption, including standalone
    // calls, nested formulas, and classes that need no JSX adapter.
    if (isDerivedCall(node) && node.arguments[0]) {
      const argument = unwrapCast(node.arguments[0]);
      const named = ts.isIdentifier(argument);
      const callback = named ? resolveNamedFormula(argument, unwrapCast, checker) : argument;
      if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback) || ts.isFunctionDeclaration(callback)) &&
          !visitedNamed.has(callback)) {
        if (named) visitedNamed.add(callback);
        if (ts.getModifiers(callback)?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
          diagnostics.push(diagnostic(argument, "error",
            "derived() formulas must return synchronously. Use flow() for async work."));
        } else if (named && callback.body) {
          const isReactiveRead = (expression: ts.Expression): boolean => {
            const reference = unwrapCast(expression);
            if (!ts.isIdentifier(reference)) return false;
            if (moduleAtoms.has(reference.text) && !isShadowedName(reference.text, reference, sourceFile)) return true;
            const symbol = ts.isShorthandPropertyAssignment(reference.parent)
              ? lexical.getShorthandAssignmentValueSymbol(reference.parent)
              : lexical.getSymbolAtLocation(reference);
            const declaration = symbol?.valueDeclaration;
            const initializer = declaration && ts.isVariableDeclaration(declaration) &&
              declaration.initializer && unwrapCast(declaration.initializer);
            if (!initializer || !ts.isCallExpression(initializer)) return false;
            const kind = factoryKind(initializer, imports, lexical);
            return kind === 'atom' || kind === 'derived' || kind === 'flow';
          };
          const tracked = new Set(callback.parameters.flatMap(parameter =>
            ts.isIdentifier(parameter.name) ? [parameter.name.text] : []));
          const shared = !localFormulas.has(callback);
          let explicitRead: ts.Identifier | undefined;
          const collectRead = (read: ts.Identifier): void => {
            if (shared && !isArithmeticOperand(read) && !isConsoleLogArgument(read, lexical)) explicitRead ??= read;
            else sourceValueReads.add(read);
          };
          const collectReads = (child: ts.Node): void => {
            if (ts.isTypeNode(child) || isDerivedCall(child)) return;
            if (ts.isCallExpression(child)) {
              const callee = child.expression;
              const reader = ts.isPropertyAccessExpression(callee) && ["read", "use"].includes(callee.name.text)
                ? callee.expression : callee;
              if (ts.isIdentifier(reader) && tracked.has(reader.text) &&
                  !isShadowedName(reader.text, reader, callback.body!)) return;
              // Source-expecting arguments are transport, not implicit reads.
              const protectedIndexes = sourceArgumentIndexes(child, checker);
              if (protectedIndexes.size > 0) {
                child.arguments.forEach((argument, index) => {
                  if (!protectedIndexes.has(index)) collectReads(argument);
                });
                collectReads(child.expression);
                return;
              }
            }
            if (isSourceApiMemberAccess(child, isReactiveRead, hasValueMember)) return;
            if (ts.isShorthandPropertyAssignment(child) && isReactiveRead(child.name)) {
              collectRead(child.name);
              return;
            }
            if (ts.isIdentifier(child) && !isNamePosition(child) && isReactiveRead(child)) collectRead(child);
            ts.forEachChild(child, collectReads);
          };
          collectReads(callback.body);
          if (explicitRead) {
            diagnostics.push(diagnostic(explicitRead, "error",
              `A named derived() formula must read ${explicitRead.text}.value explicitly or use the formula tracker.`));
          }
        }
      }
    }
    // Nested components have their own hook lifetime. Transforming only the
    // outer component would leave their implicit reads unbound, while blindly
    // lifting hooks into the parent would violate React's Rules of Hooks.
    // A component is nested when a block or function body sits between it and
    // the module. Module-scope arrow components — `const Widget = () => ...`
    // — are ordinary adoption targets even when they read module atoms, so
    // they must not be flagged.
    const nested = (): boolean => {
      for (let ancestor = node.parent; ancestor && ancestor !== sourceFile; ancestor = ancestor.parent) {
        if (ts.isBlock(ancestor)) return true;
      }
      return false;
    };
    if (nested() && (
      ts.isFunctionDeclaration(node) && !!node.name && /^[A-Z]/.test(node.name.text) ||
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /^[A-Z]/.test(node.name.text) &&
        !!node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    )) {
      const name = ts.isFunctionDeclaration(node) ? node.name!.text : (node as ts.VariableDeclaration).name.getText(sourceFile);
      const reactiveAncestors = new Set([...moduleAtoms, ...moduleScopes]);
      for (let ancestor = node.parent; ancestor && ancestor !== sourceFile; ancestor = ancestor.parent) {
        if (!ts.isBlock(ancestor)) continue;
        for (const statement of ancestor.statements) {
          if (!ts.isVariableStatement(statement)) continue;
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && declaration.initializer &&
                ["atom", "derived", "flow", "scope"].includes(factoryKind(declaration.initializer, imports, checker) ?? ""))
              reactiveAncestors.add(declaration.name.text);
          }
        }
      }
      if ([...reactiveAncestors].some(atomName => new RegExp(`\\b${atomName}\\b`).test(node.getText(sourceFile)))) {
        diagnostics.push(diagnostic(node, "error", `Nested component ${name} requires an independent compilation boundary. Move it to module scope or use explicit React hooks.`));
      }
    }
    ts.forEachChild(node, inspectSkipped);
  };
  inspectSkipped(sourceFile);
  const lowerSourceValueReads: ts.TransformerFactory<ts.SourceFile> = context => {
    const { factory } = context;
    const visit: ts.Visitor = child => {
      if (ts.isShorthandPropertyAssignment(child) && sourceValueReads.has(child.name)) {
        return factory.createPropertyAssignment(child.name, factory.createPropertyAccessExpression(child.name, "value"));
      }
      if (ts.isExpression(child) && sourceValueReads.has(child)) {
        return factory.createPropertyAccessExpression(child, "value");
      }
      if (ts.isPropertyAccessExpression(child) && child.name.text === "value" && sourceValueReads.has(child.expression)) {
        return child;
      }
      return ts.visitEachChild(child, visit, context);
    };
    return file => sourceValueReads.size ? ts.visitEachChild(file, visit, context) : file;
  };
  const transformed = ts.transform(sourceFile, [transformer, lowerSourceValueReads]).transformed[0] as ts.SourceFile;
  const printer = ts.createPrinter({ newLine: ts.NewLineKind.LineFeed });
  const printed = printer.printFile(transformed);
  const directive = printed.match(/^(\s*["']use client["'];?\s*\n)/);
  // A `"use client"` directive must remain the first statement, and
  // TypeScript only honors `@ts-check` / `@ts-nocheck` within leading
  // comments. The generated import goes after such a head instead of at
  // the very top, so an authored pragma stays effective.
  const head = directive?.[0] ??
    /^\s*(?:\/\/[^\n]*\n)*\s*\/\/[^\n]*@ts-(?:no)?check\b[^\n]*\n/.exec(printed)?.[0] ??
    "";
  const code = needsRuntimeImport && /\b(?:useStreamixSource|useStreamixLocal|useStreamixAfterCommit|__streamixWriteAtomField)\s*\(/.test(printed)
    ? `${head}${runtimePreludeFor(printed)}\n${printed.slice(head.length)}`
    : printed;

  // A generated call cannot be rebound to an authored helper without changing
  // behavior, so a conflicting authored binding is a build error rather than a
  // silently shadowed import.
  const usedRuntimeNames = new Set<string>(
    REACT_RUNTIME_NAMES.filter(name => new RegExp(`\\b${name}\\s*\\(`).test(printed)),
  );
  for (const conflict of findRuntimeNameConflicts(sourceFile, usedRuntimeNames)) {
    diagnostics.push(diagnostic(
      conflict.node,
      "error",
      `Generated Streamix React runtime name "${conflict.name}" collides with an existing binding. ` +
      "Rename the authored declaration or import.",
    ));
  }

  return {
    code,
    bindingCount,
    diagnostics,
    sourceMap: createTokenSourceMap(sourceFile.text, code, sourceFile.fileName),
  };
}

/**
 * Emits original-source anchors for generated bindings and preserved tokens.
 * Generated runtime imports intentionally remain unmapped, while compiler
 * bindings map directly to their JSX source expression. Bundlers can compose
 * this with their normal TSX/JS maps without exposing the virtual source tree.
 */
/**
 * A bare atom supplied to a user component is a transport of shared state,
 * not a render read. Preserve the reference so the receiving component can
 * subscribe, write, or pass it on. Native DOM attributes still receive a
 * snapshot through the regular JSX rewrite.
 */
/** True for intrinsic JSX tags (`div`, `my-element`), whose `ref` slot is
 * reserved by React. Capitalized and member-expression tags are components. */
function isNativeJsxAttribute(attribute: ts.JsxAttribute): boolean {
  const attributes = attribute.parent;
  const opening = attributes?.parent;
  return (ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening)) &&
    ts.isIdentifier(opening.tagName) && /^[a-z]/.test(opening.tagName.text);
}

/** A direct scope-member read on a live scope container. */
function isScopeMemberRead(
  expression: ts.Expression,
  scopes: ReadonlySet<string>,
  isHidden: (identifier: ts.Identifier) => boolean,
): boolean {
  return ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
    scopes.has(expression.expression.text) && !isHidden(expression.expression);
}

function isSharedAtomComponentProp(
  expression: ts.JsxExpression,
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
): boolean {
  if (!expression.expression || !isAtomReferenceExpression(expression.expression, atoms, atomMaps)) {
    return false;
  }
  if (!ts.isJsxAttribute(expression.parent)) return false;
  // `atomRef()` is an explicit transport marker and is therefore valid for
  // custom elements and third-party components too. A bare atom remains
  // implicit only for conventional capitalized React component boundaries.
  if (ts.isCallExpression(expression.expression)) return true;
  const attributes = expression.parent.parent;
  const opening = attributes?.parent;
  const tagName = ts.isJsxOpeningElement(opening) || ts.isJsxSelfClosingElement(opening)
    ? opening.tagName
    : undefined;
  return tagName !== undefined && (
    ts.isIdentifier(tagName) && /^[A-Z]/.test(tagName.text) ||
    ts.isPropertyAccessExpression(tagName) && ts.isIdentifier(tagName.expression) && /^[A-Z]/.test(tagName.expression.text)
  );
}

function isAtomReferenceExpression(
  expression: ts.Expression,
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
): boolean {
  if (ts.isIdentifier(expression)) return atoms.has(expression.text);
  if ((ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) && atomFromMapAccess(expression, atomMaps)) return true;
  return ts.isCallExpression(expression) &&
    ts.isIdentifier(expression.expression) && expression.expression.text === "atomRef" &&
    expression.arguments.length === 1 &&
    ts.isIdentifier(expression.arguments[0]) && atoms.has(expression.arguments[0].text);
}

const REACT_RUNTIME_NAMES = [
  "useStreamixAfterCommit",
  "useStreamixLocal",
  "__streamixTrace",
  "useStreamixSource",
  WRITE_ATOM_FIELD,
] as const;

function runtimePreludeFor(code: string): string {
  const names: string[] = REACT_RUNTIME_NAMES.filter(name => code.includes(`${name}(`));
  // An authored import already binds the identifier; injecting our own line
  // for the same name would be a duplicate declaration (TS2300).
  const authored = new Set<string>();
  const file = ts.createSourceFile("prelude.ts", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause ||
        statement.importClause.isTypeOnly ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== "@epikodelabs/streamix/react" ||
        !statement.importClause.namedBindings ||
        !ts.isNamedImports(statement.importClause.namedBindings)) continue;
    for (const element of statement.importClause.namedBindings.elements) {
      // Type-only and aliased specifiers do not bind the canonical value.
      if (!element.isTypeOnly && !element.propertyName && names.includes(element.name.text)) {
        authored.add(element.name.text);
      }
    }
  }
  const missing = names.filter(name => !authored.has(name));
  return missing.length > 0
    ? `import { ${missing.join(", ")} } from "@epikodelabs/streamix/react";`
    : "";
}

/** Every authored identifier, used to keep generated binding names unique. */
function collectIdentifierTexts(file: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) names.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return names;
}

function bindingIdentifiers(name: ts.BindingName, out: ts.Identifier[]): void {
  if (ts.isIdentifier(name)) {
    out.push(name);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element)) continue;
    bindingIdentifiers(element.name, out);
  }
}

/**
 * Authored bindings that would duplicate or shadow a generated runtime import.
 * Unaliased value imports from the Streamix React module are reused and are
 * not conflicts; type-only, aliased, and foreign bindings are.
 */
function findRuntimeNameConflicts(
  file: ts.SourceFile,
  names: ReadonlySet<string>,
): Array<{ name: string; node: ts.Identifier }> {
  const conflicts: Array<{ name: string; node: ts.Identifier }> = [];
  const seen = new Set<string>();
  const record = (identifier: ts.Identifier): void => {
    if (!names.has(identifier.text) || seen.has(identifier.text)) return;
    seen.add(identifier.text);
    conflicts.push({ name: identifier.text, node: identifier });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      if (clause) {
        const runtimeModule = ts.isStringLiteral(node.moduleSpecifier) &&
          node.moduleSpecifier.text === "@epikodelabs/streamix/react";
        if (clause.name) record(clause.name);
        const bindings = clause.namedBindings;
        if (bindings && ts.isNamespaceImport(bindings)) {
          record(bindings.name);
        } else if (bindings && ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            const reusable = runtimeModule && !clause.isTypeOnly &&
              !element.isTypeOnly && !element.propertyName;
            if (!reusable) record(element.name);
          }
        }
      }
      return;
    }

    if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
      const identifiers: ts.Identifier[] = [];
      bindingIdentifiers(node.name, identifiers);
      identifiers.forEach(record);
    } else if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) ||
                ts.isFunctionExpression(node) || ts.isClassExpression(node)) && node.name) {
      record(node.name);
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const identifiers: ts.Identifier[] = [];
      bindingIdentifiers(node.variableDeclaration.name, identifiers);
      identifiers.forEach(record);
    }

    ts.forEachChild(node, visit);
  };

  visit(file);
  return conflicts;
}

function collectImportedReactiveSources(file: ts.SourceFile, checker?: ts.TypeChecker): Set<string> {
  const names = new Set<string>();
  if (!checker) return names;
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        /^@epikodelabs\/streamix(?:\/|$)/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    const candidates: ts.Identifier[] = [];
    if (clause.name) candidates.push(clause.name);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings))
      candidates.push(...clause.namedBindings.elements.map(element => element.name));
    for (const identifier of candidates) {
      const type = checker.getTypeAtLocation(identifier);
      if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) continue;
      const value = type.getProperty("value");
      const subscribe = type.getProperty("subscribe");
      if (!value || !subscribe) continue;
      const subscriptionType = checker.getTypeOfSymbolAtLocation(subscribe, identifier);
      if (subscriptionType.getCallSignatures().length > 0) names.add(identifier.text);
    }
  }
  return names;
}

function collectModuleBindings(
  sourceFile: ts.SourceFile,
  factoryName: string,
  imports: FactoryImports,
  checker?: ts.TypeChecker,
): Set<string> {
  const names = new Set<string>();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer ? unwrapCast(declaration.initializer) : undefined;
      if (!ts.isIdentifier(declaration.name) || !initializer || !ts.isCallExpression(initializer)) continue;
      if (factoryKind(initializer, imports, checker) === factoryName) {
        names.add(declaration.name.text);
      }
    }
  }
  return names;
}

/** Performs the same conservative alias analysis for module-owned atoms. */
function collectModuleAtomMaps(
  sourceFile: ts.SourceFile,
  atoms: Set<string>,
  writableBindings: Set<string>,
): Map<string, Map<string, string>> {
  const maps = new Map<string, Map<string, string>>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        if (!declaration.initializer) continue;
        if (
          ts.isIdentifier(declaration.name) &&
          ts.isIdentifier(declaration.initializer) &&
          atoms.has(declaration.initializer.text) &&
          !atoms.has(declaration.name.text)
        ) {
          atoms.add(declaration.name.text);
          if (writableBindings.has(declaration.initializer.text)) writableBindings.add(declaration.name.text);
          changed = true;
        }
        if (ts.isIdentifier(declaration.name) && ts.isObjectLiteralExpression(declaration.initializer)) {
          const entries = new Map<string, string>();
          for (const property of declaration.initializer.properties) {
            const propertyName = ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
              ? staticPropertyName(property.name)
              : undefined;
            const value = ts.isPropertyAssignment(property)
              ? property.initializer
              : ts.isShorthandPropertyAssignment(property) ? property.name : undefined;
            if (!propertyName || !value || !ts.isIdentifier(value) || !atoms.has(value.text)) {
              entries.clear();
              break;
            }
            entries.set(propertyName, value.text);
          }
          if (entries.size > 0 && !maps.has(declaration.name.text)) {
            maps.set(declaration.name.text, entries);
            changed = true;
          }
        }
        if (
          ts.isObjectBindingPattern(declaration.name) &&
          ts.isIdentifier(declaration.initializer) &&
          maps.has(declaration.initializer.text)
        ) {
          const map = maps.get(declaration.initializer.text)!;
          for (const element of declaration.name.elements) {
            const propertyName = element.propertyName
              ? staticPropertyName(element.propertyName)
              : ts.isIdentifier(element.name) ? element.name.text : undefined;
            if (!propertyName || !ts.isIdentifier(element.name)) continue;
            const atomName = map.get(propertyName);
            if (!atomName || atoms.has(element.name.text)) continue;
            atoms.add(element.name.text);
            if (writableBindings.has(atomName)) writableBindings.add(element.name.text);
            changed = true;
          }
        }
      }
    }
  }
  return maps;
}

function collectTypedAtomProps(
  node: ts.FunctionLikeDeclarationBase,
  knownAtoms: ReadonlySet<string>,
  atoms: Set<string>,
): void {
  for (const parameter of node.parameters) {
    if (!ts.isObjectBindingPattern(parameter.name) || !parameter.type || !ts.isTypeLiteralNode(parameter.type)) {
      continue;
    }
    const typedProperties = new Map<string, string>();
    for (const member of parameter.type.members) {
      if (!ts.isPropertySignature(member) || !member.type || !member.name || !ts.isTypeQueryNode(member.type)) continue;
      const propertyName = staticPropertyName(member.name);
      const typeName = ts.isIdentifier(member.type.exprName) ? member.type.exprName.text : undefined;
      if (propertyName && typeName && knownAtoms.has(typeName)) typedProperties.set(propertyName, typeName);
    }
    for (const element of parameter.name.elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const propertyName = element.propertyName
        ? staticPropertyName(element.propertyName)
        : element.name.text;
      if (propertyName && typedProperties.has(propertyName)) atoms.add(element.name.text);
    }
  }
}

/** Recognizes destructured scope props annotated as `typeof someScope`. */
function collectTypedScopeProps(
  node: ts.FunctionLikeDeclarationBase,
  knownScopes: ReadonlySet<string>,
  scopes: Set<string>,
): void {
  for (const parameter of node.parameters) {
    if (!ts.isObjectBindingPattern(parameter.name) || !parameter.type || !ts.isTypeLiteralNode(parameter.type)) {
      continue;
    }
    const typedProperties = new Set<string>();
    for (const member of parameter.type.members) {
      if (!ts.isPropertySignature(member) || !member.type || !member.name || !ts.isTypeQueryNode(member.type)) continue;
      const propertyName = staticPropertyName(member.name);
      const typeName = ts.isIdentifier(member.type.exprName) ? member.type.exprName.text : undefined;
      if (propertyName && typeName && knownScopes.has(typeName)) typedProperties.add(propertyName);
    }
    for (const element of parameter.name.elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const propertyName = element.propertyName
        ? staticPropertyName(element.propertyName)
        : element.name.text;
      if (propertyName && typedProperties.has(propertyName)) scopes.add(element.name.text);
    }
  }
}

function diagnostic(node: ts.Node, category: ReactJsxDiagnostic["category"], message: string): ReactJsxDiagnostic {
  return { category, message, start: node.getStart(), length: node.getWidth() };
}

/**
 * React may discard a development Strict Mode render before it commits. Local
 * Streamix factories are therefore allowed to construct reactive objects but
 * not to start observable work while computing their initial configuration.
 * This deliberately conservative check catches the common unsafe forms while
 * allowing literals, identifiers, property reads, and nested Streamix
 * construction.
 */
function reportLocalFactoryImpurity(
  factoryCall: ts.CallExpression,
  diagnostics: ReactJsxDiagnostic[],
  imports?: FactoryImports,
): void {
  const knownPureFactories = new Set([
    "atom", "scope", "derived", "flow", "method", "derivedExpr", "flowExpr",
  ]);
  // Resolve named and namespace imports before judging a nested call: an
  // aliased `method`/`atom` helper is as pure as its unaliased spelling.
  const pureCall = (expression: ts.Expression): boolean => {
    if (ts.isIdentifier(expression)) {
      return knownPureFactories.has(imports?.aliases.get(expression.text) ?? expression.text);
    }
    if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression) &&
        imports?.namespaces.has(expression.expression.text)) {
      return knownPureFactories.has(expression.name.text);
    }
    return false;
  };
  let impurity: ts.Node | undefined;
  const visit = (node: ts.Node): void => {
    if (impurity || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return;
    if (ts.isCallExpression(node)) {
      if (!pureCall(node.expression)) {
        impurity = node;
        return;
      }
    }
    if (
      ts.isNewExpression(node) ||
      ts.isAwaitExpression(node) ||
      ts.isYieldExpression(node) ||
      ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind) ||
      ts.isPrefixUnaryExpression(node) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) ||
      ts.isPostfixUnaryExpression(node)
    ) {
      impurity = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  for (const argument of factoryCall.arguments) visit(argument);
  if (impurity) {
    diagnostics.push(diagnostic(
      impurity,
      "error",
      "Component-local reactive initialization must be render-pure. Move this work to an effect, event, route loader, or explicit resource preload.",
    ));
  }
}

function isAssignmentOperator(kind: ts.SyntaxKind): boolean {
  return kind === ts.SyntaxKind.EqualsToken || compoundOperator(ts.factory, kind) !== undefined || isLogicalAssignment(kind);
}

function staticPropertyName(name: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text;
  return undefined;
}

function atomFromMapAccess(
  expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string | undefined {
  if (!ts.isIdentifier(expression.expression)) return undefined;
  const map = atomMaps.get(expression.expression.text);
  if (!map) return undefined;
  const key = ts.isPropertyAccessExpression(expression)
    ? expression.name.text
    : expression.argumentExpression && (ts.isStringLiteral(expression.argumentExpression) || ts.isNumericLiteral(expression.argumentExpression))
      ? expression.argumentExpression.text
      : undefined;
  return key ? map.get(key) : undefined;
}

function atomReferenceName(
  expression: ts.Expression,
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string | undefined {
  if (ts.isIdentifier(expression)) return atoms.has(expression.text) ? expression.text : undefined;
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    return atomFromMapAccess(expression, atomMaps);
  }
  return undefined;
}

function reactiveWriteOperand(node: ts.Node): ts.Expression | undefined {
  if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) return node.left;
  if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) return node.operand;
  if (ts.isDeleteExpression(node)) return node.expression;
  if ((ts.isForOfStatement(node) || ts.isForInStatement(node)) && !ts.isVariableDeclarationList(node.initializer)) {
    return node.initializer;
  }
  return undefined;
}

/** Ordinary assignments to scope leaves already publish through the runtime setter. */
function isScopeSetterWrite(
  site: ts.Node,
  target: ts.Expression,
  scopeMembers: ReadonlyMap<string, readonly ScopeMemberShape[]>,
): boolean {
  if (ts.isDeleteExpression(site)) return false;
  const path: string[] = [];
  let base = unwrapCast(target);
  while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
    const key = ts.isPropertyAccessExpression(base) ? base.name.text
      : ts.isStringLiteralLike(base.argumentExpression) || ts.isNumericLiteral(base.argumentExpression)
        ? base.argumentExpression.text
        : undefined;
    if (key === undefined) return false;
    path.unshift(key);
    base = unwrapCast(base.expression);
  }
  if (path.length === 0 || !ts.isIdentifier(base)) return false;
  const member = resolveScopeMember(scopeMembers.get(base.text), path);
  return member.kind === "source" && member.depth === path.length;
}

/** Finds an authored target on a known reactive binding without looking into computed keys or defaults. */
function reactiveWriteTarget(
  target: ts.Expression,
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
  scopes: ReadonlySet<string>,
  isHidden: (target: ts.Expression) => boolean,
): ts.Expression | undefined {
  return findAssignmentTarget(target, expression => {
    if (isHidden(expression)) return false;
    let base = expression;
    let firstAccess: ts.PropertyAccessExpression | ts.ElementAccessExpression | undefined;
    while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) {
      firstAccess = base;
      base = unwrapCast(base.expression);
    }
    if (!ts.isIdentifier(base)) return false;
    if (atoms.has(base.text) || scopes.has(base.text)) return true;
    const map = atomMaps.get(base.text);
    if (!map || !firstAccess) return false;
    const key = ts.isPropertyAccessExpression(firstAccess) ? firstAccess.name.text
      : ts.isStringLiteralLike(firstAccess.argumentExpression) || ts.isNumericLiteral(firstAccess.argumentExpression)
        ? firstAccess.argumentExpression.text
        : undefined;
    return key === undefined || map.has(key);
  }, unwrapCast);
}

/**
 * The base identifier of an element access on a known atom map when the key
 * cannot be statically resolved to one of its known atom entries. Such a
 * write can never be lowered onto the atom — `.value` is getter-only, and
 * plain JavaScript would silently replace the atom reference — so the
 * component pass reports it and the lvalue keeps its authored form.
 */
function unresolvedAtomMapAccessBase(
  expression: ts.Expression,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
): ts.Identifier | undefined {
  if (!ts.isElementAccessExpression(expression) || !ts.isIdentifier(expression.expression)) return undefined;
  if (!atomMaps.has(expression.expression.text)) return undefined;
  return atomFromMapAccess(expression, atomMaps) ? undefined : expression.expression;
}

interface DestructuredAtomTarget {
  readonly atomName: string;
  readonly source?: ts.Expression;
  readonly key: string | number;
  /** False when a destructuring member is not a known atom target. */
  readonly known: boolean;
}

function destructuredAtomTargets(
  pattern: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression,
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
  isHidden: (target: ts.Expression) => boolean = () => false,
): DestructuredAtomTarget[] {
  const targets: DestructuredAtomTarget[] = [];
  if (ts.isArrayLiteralExpression(pattern)) {
    pattern.elements.forEach((element, index) => {
      if (ts.isOmittedExpression(element)) return;
      const atomName = ts.isExpression(element) && !isHidden(element) ? atomReferenceName(element, atoms, atomMaps) : undefined;
      targets.push(atomName ? { atomName, source: element, key: index, known: true } : { atomName: "", key: index, known: false });
    });
    return targets;
  }
  for (const property of pattern.properties) {
    const key = ts.isShorthandPropertyAssignment(property) || ts.isPropertyAssignment(property)
      ? staticPropertyName(property.name)
      : undefined;
    const target = ts.isShorthandPropertyAssignment(property)
      ? property.name
      : ts.isPropertyAssignment(property) && ts.isExpression(property.initializer)
        ? property.initializer
        : undefined;
    const atomName = key && target && !isHidden(target) ? atomReferenceName(target, atoms, atomMaps) : undefined;
    targets.push(atomName && key !== undefined
      ? { atomName, source: target, key, known: true }
      : { atomName: "", key: key ?? "", known: false });
  }
  return targets;
}

function writeDestructuredAtoms(
  factory: ts.NodeFactory,
  right: ts.Expression,
  targets: readonly DestructuredAtomTarget[],
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
  context: ts.TransformationContext,
  checker?: ts.TypeChecker,
): ts.CallExpression {
  const value = factory.createUniqueName("__streamixAssigned");
  const statements: ts.Statement[] = [
    factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
      factory.createVariableDeclaration(value, undefined, undefined, rewriteAtomReads(right, atoms, atomMaps, context, undefined, undefined, undefined, undefined, checker)),
    ], ts.NodeFlags.Const)),
  ];
  for (const target of targets) {
    const property = typeof target.key === "number"
      ? factory.createElementAccessExpression(value, factory.createNumericLiteral(target.key))
      : factory.createPropertyAccessExpression(value, target.key);
    statements.push(factory.createExpressionStatement(writeAtom(
      factory,
      target.source!,
      property,
    )));
  }
  statements.push(factory.createReturnStatement(value));
  return factory.createCallExpression(
    factory.createParenthesizedExpression(factory.createArrowFunction(
      undefined,
      undefined,
      [],
      undefined,
      factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      factory.createBlock(statements, true),
    )),
    undefined,
    [],
  );
}

function writeAtom(factory: ts.NodeFactory, atom: ts.Expression, value: ts.Expression): ts.CallExpression {
  return factory.createCallExpression(
    factory.createPropertyAccessExpression(atom, "next"),
    undefined,
    [value],
  );
}

/** Preserves JavaScript prefix/postfix update result semantics in an IIFE. */
function updateAtom(
  factory: ts.NodeFactory,
  atom: ts.Expression,
  increment: boolean,
  postfix: boolean,
): ts.CallExpression {
  const previous = factory.createUniqueName("__streamixPrevious");
  const nextValue = factory.createBinaryExpression(
    previous,
    increment ? factory.createToken(ts.SyntaxKind.PlusToken) : factory.createToken(ts.SyntaxKind.MinusToken),
    factory.createNumericLiteral(1),
  );
  return factory.createCallExpression(
    factory.createParenthesizedExpression(factory.createArrowFunction(
      undefined,
      undefined,
      [],
      undefined,
      factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
      factory.createBlock([
        factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
          factory.createVariableDeclaration(previous, undefined, undefined, factory.createPropertyAccessExpression(atom, "value")),
        ], ts.NodeFlags.Const)),
        factory.createExpressionStatement(writeAtom(factory, atom, nextValue)),
        factory.createReturnStatement(postfix ? previous : nextValue),
      ], true),
    )),
    undefined,
    [],
  );
}

function compoundOperator(factory: ts.NodeFactory, kind: ts.SyntaxKind): ts.BinaryOperatorToken | undefined {
  switch (kind) {
    case ts.SyntaxKind.PlusEqualsToken: return factory.createToken(ts.SyntaxKind.PlusToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.MinusEqualsToken: return factory.createToken(ts.SyntaxKind.MinusToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.AsteriskEqualsToken: return factory.createToken(ts.SyntaxKind.AsteriskToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.SlashEqualsToken: return factory.createToken(ts.SyntaxKind.SlashToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.PercentEqualsToken: return factory.createToken(ts.SyntaxKind.PercentToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.AmpersandEqualsToken: return factory.createToken(ts.SyntaxKind.AmpersandToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.BarEqualsToken: return factory.createToken(ts.SyntaxKind.BarToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.CaretEqualsToken: return factory.createToken(ts.SyntaxKind.CaretToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.AsteriskAsteriskEqualsToken: return factory.createToken(ts.SyntaxKind.AsteriskAsteriskToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.LessThanLessThanEqualsToken: return factory.createToken(ts.SyntaxKind.LessThanLessThanToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.GreaterThanGreaterThanEqualsToken: return factory.createToken(ts.SyntaxKind.GreaterThanGreaterThanToken) as ts.BinaryOperatorToken;
    case ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken: return factory.createToken(ts.SyntaxKind.GreaterThanGreaterThanGreaterThanToken) as ts.BinaryOperatorToken;
    default: return undefined;
  }
}

/** True for the short-circuiting assignment operators. */
function isLogicalAssignment(kind: ts.SyntaxKind): boolean {
  return kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken ||
    kind === ts.SyntaxKind.BarBarEqualsToken ||
    kind === ts.SyntaxKind.QuestionQuestionEqualsToken;
}

/**
 * Lowers `atom &&= right`, `atom ||= right`, and `atom ??= right` while
 * preserving JavaScript's short-circuit and result semantics: the right side
 * runs only when the operator's condition assigns, and the expression evaluates
 * to the assigned value on a write. The short-circuit form keeps the right side in
 * the enclosing expression; a generated synchronous arrow would make `await`
 * and `yield` invalid in async and generator functions.
 */
function writeLogicalAtom(
  factory: ts.NodeFactory,
  atom: ts.Expression,
  kind: ts.SyntaxKind,
  write: ts.Expression,
): ts.BinaryExpression {
  const value = factory.createPropertyAccessExpression(atom, "value");
  const operator = kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
    ? ts.SyntaxKind.AmpersandAmpersandToken
    : kind === ts.SyntaxKind.BarBarEqualsToken
      ? ts.SyntaxKind.BarBarToken
      : ts.SyntaxKind.QuestionQuestionToken;
  return factory.createBinaryExpression(value, factory.createToken(operator), write);
}

function rewriteAtomReads(
  expression: ts.Expression,
  atoms: ReadonlySet<string>,
  atomMaps: ReadonlyMap<string, ReadonlyMap<string, string>>,
  context: ts.TransformationContext,
  lexicalOrigin: ts.Node = expression,
  isHidden?: (id: ts.Identifier) => boolean,
  rejectedWrites?: Readonly<WeakSet<ts.Node>>,
  hasValueMember?: (expression: ts.Expression, name: string) => boolean,
  checker?: ts.TypeChecker,
): ts.Expression {
  let boundary: ts.Node | undefined = lexicalOrigin.parent;
  while (boundary && !ts.isFunctionLike(boundary) && !ts.isSourceFile(boundary)) boundary = boundary.parent;
  // Component-aware resolution must include the handler's own locals and
  // parameters; the nearest function boundary alone can miss those shadows.
  const shadowed = (id: ts.Identifier) => isHidden
    ? isHidden(id)
    : isShadowedName(id.text, id, boundary ?? expression);
  const visitor: ts.Visitor = (node) => {
    if (rejectedWrites?.has(node)) return node;
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === WRITE_ATOM_FIELD) return node;
    // Methods that expect atoms receive the source object. Only the value
    // positions of the same call are lowered.
    if (ts.isCallExpression(node)) {
      const protectedIndexes = sourceArgumentIndexes(node, checker);
      if (protectedIndexes.size > 0) {
        let changed = false;
        const expression = ts.visitNode(node.expression, visitor) as ts.Expression;
        if (expression !== node.expression) changed = true;
        const args = node.arguments.map((argument, index) => {
          if (protectedIndexes.has(index)) return argument;
          const lowered = ts.visitNode(argument, visitor) as ts.Expression;
          if (lowered !== argument) changed = true;
          return lowered;
        });
        return changed
          ? context.factory.updateCallExpression(node, expression, node.typeArguments, args)
          : node;
      }
    }
    // Keep invalid read-only lvalues intact; the original assignment has a
    // compiler diagnostic and must not be changed into a property write.
    if (ts.isBinaryExpression(node) && isAtomWriteOperator(node.operatorToken.kind) &&
        atomReferenceName(node.left, atoms, atomMaps)) return node;
    // An atom-map write whose key cannot be statically resolved to a known
    // entry keeps its authored lvalue: appending `.value` would write a
    // getter-only accessor. The component pass has reported the write; the
    // right side is still an ordinary read position.
    if (ts.isBinaryExpression(node) && isAtomWriteOperator(node.operatorToken.kind)) {
      const base = unresolvedAtomMapAccessBase(node.left, atomMaps);
      if (base && !shadowed(base)) {
        const right = ts.visitNode(node.right, visitor) as ts.Expression;
        return right === node.right ? node :
          context.factory.updateBinaryExpression(node, node.left, node.operatorToken, right);
      }
    }
    // Only increment/decrement stay untouched: they are writes, and lowering
    // their operand would produce an invalid `.value++` on the atom. Pure
    // read operators (`!`, `-`, `+`, `~`, `typeof`) must descend, or a
    // boolean toggle like `atom = !atom` keeps reading the atom object and
    // always writes `false`.
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) &&
        atomReferenceName(node.operand, atoms, atomMaps)) return node;
    // Same contract for increment and decrement on an unresolvable atom-map
    // entry; the update has no value side to preserve.
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      const base = unresolvedAtomMapAccessBase(node.operand, atomMaps);
      if (base && !shadowed(base)) return node;
    }
    // An explicit value read already observes the atom's current value, and
    // source API members (`safeValue`, `set`, `subscribe`, ...) must stay on
    // the atom object. Leave the whole expression untouched; descending would
    // produce a nonsensical second `.value` on the resolved value.
    if (isSourceApiMemberAccess(node, expression =>
      atomReferenceName(expression, atoms, atomMaps) !== undefined, hasValueMember)) {
      return node;
    }
    // Object shorthand is both a value read and a property name. Expanding it
    // avoids generating the invalid `{ value.value }` form.
    if (ts.isShorthandPropertyAssignment(node) && atoms.has(node.name.text) &&
        !shadowed(node.name)) {
      return context.factory.createPropertyAssignment(
        node.name,
        context.factory.createPropertyAccessExpression(node.name, "value"),
      );
    }
    if (ts.isIdentifier(node) && atoms.has(node.text) && !isNamePosition(node) &&
        !shadowed(node)) {
      return context.factory.createPropertyAccessExpression(node, "value");
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
        ts.isIdentifier(node.expression) && !shadowed(node.expression)) {
      const atomName = atomFromMapAccess(node, atomMaps);
      if (atomName) return context.factory.createPropertyAccessExpression(context.factory.createIdentifier(atomName), "value");
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        atomMaps.has(node.expression.text)
      ) {
        return context.factory.createPropertyAccessExpression(node, "value");
      }
    }
    return ts.visitEachChild(node, visitor, context);
  };
  return ts.visitNode(expression, visitor) as ts.Expression;
}

function updateFunctionLike<T extends ts.FunctionLikeDeclarationBase>(
  factory: ts.NodeFactory,
  node: T,
  body: ts.Block,
): T {
  if (ts.isFunctionDeclaration(node)) {
    return factory.updateFunctionDeclaration(
      node,
      node.modifiers,
      node.asteriskToken,
      node.name,
      node.typeParameters,
      node.parameters,
      node.type,
      body,
    ) as unknown as T;
  }
  if (ts.isArrowFunction(node)) {
    return factory.updateArrowFunction(
      node,
      node.modifiers,
      node.typeParameters,
      node.parameters,
      node.type,
      node.equalsGreaterThanToken,
      body,
    ) as unknown as T;
  }
  if (ts.isFunctionExpression(node)) return factory.updateFunctionExpression(node, node.modifiers, node.asteriskToken, node.name, node.typeParameters, node.parameters, node.type, body) as unknown as T;
  return node;
}
