import ts from 'typescript';
import { firstStatementAfterPrologue } from './introspection-activation';
import { getLexicalChecker } from './lexical-scope';

const debugHook = '__streamixDebug';
const subscribeHook = '__streamixSubscribe';

export interface SxIntrospectionTransformOptions {
  readonly file: ts.SourceFile;
  readonly checker: ts.TypeChecker;
  readonly sourcePath: string;
  readonly enabled: boolean;
}

function isStreamixModule(node: ts.Expression): boolean {
  return ts.isStringLiteral(node) && /^@epikodelabs\/streamix(?:\/|$)/.test(node.text);
}

/** @internal Recognizes the Streamix hook inserted around a factory call. */
export function isStreamixDebugCall(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (!call.arguments.length || !ts.isIdentifier(callee) || !/^__streamixDebug_*$/.test(callee.text)) return false;

  const symbol = getLexicalChecker(callee.getSourceFile()).getSymbolAtLocation(callee);
  return symbol?.declarations?.some(declaration => {
    if (!ts.isImportSpecifier(declaration) || declaration.isTypeOnly ||
        (declaration.propertyName ?? declaration.name).text !== debugHook) return false;

    const clause = declaration.parent.parent;
    const { moduleSpecifier } = clause.parent;
    return !clause.isTypeOnly && ts.isStringLiteral(moduleSpecifier) && moduleSpecifier.text === '@epikodelabs/streamix';
  }) ?? false;
}

/** Inserts metadata around original calls without reprinting or re-evaluating them. */
export function instrumentStreamixSource({ file, checker, sourcePath, enabled }: SxIntrospectionTransformOptions): string {
  if (!enabled) return file.text;
  const identifiers = new Set<string>();
  const collectIdentifiers = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) identifiers.add(node.text);
    ts.forEachChild(node, collectIdentifiers);
  };
  collectIdentifiers(file);
  const availableName = (name: string): string => {
    while (identifiers.has(name)) name += '_';
    return name;
  };
  const helper = availableName(debugHook);
  const subscribeHelper = availableName(subscribeHook);
  let usesDebug = false;
  let usesSubscribe = false;
  const removals = new Map<number, number>();
  const inserts = new Map<number, string[]>();
  const insert = (offset: number, text: string) => {
    const edits = inserts.get(offset);
    if (edits) edits.push(text);
    else inserts.set(offset, [text]);
  };
  const sourceFileName = sourcePath.replace(/\\/g, '/');
  const location = (node: ts.Node) => {
    const position = file.getLineAndCharacterOfPosition(node.getStart(file));
    return { file: sourceFileName, line: position.line + 1, column: position.character + 1 };
  };
  const discriminatorType = (type: ts.Type, node: ts.Node): string | undefined => {
    const discriminator = type.getProperty('type');
    return discriminator && checker.typeToString(checker.getTypeOfSymbolAtLocation(discriminator, node));
  };
  function imported(node: ts.Expression): string | undefined {
    const symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node);
    if (!symbol) return undefined;
    for (const declaration of symbol.declarations ?? []) {
      if (ts.isImportSpecifier(declaration) && isStreamixModule(declaration.parent.parent.parent.moduleSpecifier)) {
        return (declaration.propertyName ?? declaration.name).text;
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const namespace = checker.getSymbolAtLocation(node.expression);
      if (namespace?.declarations?.some(declaration => ts.isNamespaceImport(declaration) &&
        isStreamixModule(declaration.parent.parent.moduleSpecifier))) return node.name.text;
    }
    return undefined;
  }
  function context(node: ts.Node) {
    const parts: string[] = [];
    const classes: string[] = [];
    let binding: string | undefined;
    let member = false;
    let bound = false;
    const fields: string[] = [];
    const direct = (value: ts.Node | undefined): boolean => {
      while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value))) value = value.expression;
      return value === node;
    };
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (!binding && ts.isPropertyAssignment(ancestor) && !ts.isComputedPropertyName(ancestor.name)) {
        fields.unshift(ancestor.name.getText(file).replace(/^['"]|['"]$/g, ''));
        bound ||= direct(ancestor.initializer);
      }
      if (!binding && (ts.isVariableDeclaration(ancestor) || ts.isPropertyDeclaration(ancestor))) {
        binding = [ancestor.name.getText(file), ...fields].join('.');
        member = ts.isPropertyDeclaration(ancestor);
        bound ||= direct(ancestor.initializer);
      }
      if (!binding && ts.isBinaryExpression(ancestor) && ancestor.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        binding = ancestor.left.getText(file).replace(/^this\./, '');
        member = ts.isPropertyAccessExpression(ancestor.left) && ancestor.left.expression.kind === ts.SyntaxKind.ThisKeyword;
        bound ||= direct(ancestor.right);
      }
      if ((ts.isMethodDeclaration(ancestor) || ts.isFunctionDeclaration(ancestor) || ts.isClassDeclaration(ancestor)) && ancestor.name) parts.unshift(ancestor.name.getText(file));
      if (ts.isClassDeclaration(ancestor) && ancestor.name) classes.unshift(ancestor.name.text);
    }
    const ownerClass = classes.join('.') || undefined;
    return { enclosing: parts.join('.'), binding, member, bound, ownerClass,
      prefix: member && ownerClass ? ownerClass : parts.join('.') };
  }
  function metadataFor(node: ts.CallExpression, kind: string, factory: string) {
    const contextInfo = context(node);
    const site = location(node);
    const literal = factory === 'on' ? node.expression.getText(file) + '(' + (node.arguments[0]?.getText(file) ?? '') + ')' : factory;
    const suffix = contextInfo.bound && contextInfo.binding ? contextInfo.binding : literal + '@' + site.line + ':' + site.column;
    // A field belongs to the class; its method is only the creation context.
    const prefix = contextInfo.bound ? contextInfo.prefix : contextInfo.ownerClass ?? contextInfo.enclosing;
    return { kind, name: [prefix, suffix].filter(Boolean).join('.'), enclosing: contextInfo.enclosing,
      ...(contextInfo.ownerClass ? { ownerClass: contextInfo.ownerClass } : {}),
      ...(contextInfo.member && contextInfo.bound ? { field: contextInfo.binding } : {}), ...site };
  }

  function factoryKind(node: ts.CallExpression, factory: string): string | undefined {
    const type = checker.getTypeAtLocation(node);
    const runtimeKind = discriminatorType(type, node);
    if (factory === 'scope' || runtimeKind === '"scope"') return 'scope';
    if (['pipe', 'flow', 'fromIterator'].includes(factory)) return 'flow';
    if (factory === 'derived') return 'derived';
    if (factory === 'atom') return 'atom';
    if (runtimeKind === '"operator"') return 'operator';
    if (type.getProperty('subscribe') && (runtimeKind === '"source"' || type.getProperty('value'))) return 'source';
    return undefined;
  }

  function members(config: ts.ObjectLiteralExpression, parent: string): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const property of config.properties) {
      if ((!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) || ts.isComputedPropertyName(property.name)) continue;
      const key = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) ? property.name.text : property.name.getText(file);
      const name = parent + '.' + key;
      const initializer = ts.isPropertyAssignment(property) ? property.initializer : property.name;
      let kind: string | undefined;
      if (ts.isCallExpression(initializer)) {
        const factory = imported(initializer.expression);
        if (factory) {
          kind = factory === 'derivedExpr' ? 'derived'
            : factory === 'pipeExpr' || factory === 'flowExpr' ? 'flow'
            : factoryKind(initializer, factory);
        }
      }
      kind ??= ts.isObjectLiteralExpression(initializer) ? 'scope'
        : ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer) ? 'derived' : 'atom';
      result[key] = { kind, name, ...location(property), ...(ts.isObjectLiteralExpression(initializer) ? { members: members(initializer, name) } : {}) };
    }
    return result;
  }
  function instrumentSubscription(node: ts.CallExpression) {
    const callee = node.expression;
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'subscribe') return;
    const receiver = callee.expression;
    const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
    if (!type.getProperty('subscribe')) return;
    const names = discriminatorType(type, receiver)?.split(/\s*\|\s*/);
    // Readonly source wrappers and optional receivers can have these discriminators too.
    if (!names?.every(name => name === '"atom"' || name === '"source"' || name === '"flow"' || name === 'undefined')) return;

    const metadata = { ...metadataFor(node, 'subscription', 'subscribe'), ...location(callee.name) };
    insert(receiver.getStart(file), subscribeHelper + '(');
    insert(receiver.end, ', ' + JSON.stringify(metadata) + ')');
    removals.set(receiver.end, callee.end - receiver.end);
    // Keep the short circuit for a?.subscribe() and a?.b.subscribe().
    // For a.subscribe?.(), the original call's ?. remains in place.
    if (ts.isOptionalChain(callee) && !node.questionDotToken) insert(callee.end, '?.');
    usesSubscribe = true;
  }

  function scopeConfig(node: ts.CallExpression): ts.ObjectLiteralExpression | undefined {
    let config: ts.Expression | undefined = node.arguments[0];
    if (config && (ts.isArrowFunction(config) || ts.isFunctionExpression(config))) {
      const body = config.body;
      config = ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body;
    }
    while (config && ts.isParenthesizedExpression(config)) config = config.expression;
    return config && ts.isObjectLiteralExpression(config) ? config : undefined;
  }

  function instrumentFactory(node: ts.CallExpression) {
    const factory = imported(node.expression);
    if (!factory) return;
    const kind = factoryKind(node, factory);
    if (!kind) return;

    const base = metadataFor(node, kind, factory);
    const config = kind === 'scope' ? scopeConfig(node) : undefined;
    const metadata = config ? { ...base, members: members(config, base.name) } : base;
    insert(node.getStart(file), helper + '(');
    insert(node.end, ', ' + JSON.stringify(metadata) + ')');
    usesDebug = true;
  }

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      instrumentSubscription(node);
      instrumentFactory(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  if (!inserts.size) return file.text;
  let result = file.text;
  for (const offset of [...inserts.keys()].sort((a, b) => b - a)) {
    const texts = inserts.get(offset)!;
    // Inner calls must close before outer calls ending at the same offset.
    const text = texts[0].startsWith(', ') ? texts.reverse().join('') : texts.join('');
    result = result.slice(0, offset) + text + result.slice(offset + (removals.get(offset) ?? 0));
  }
  const imports: string[] = [];
  if (usesDebug) imports.push(helper === debugHook ? debugHook : `${debugHook} as ${helper}`);
  if (usesSubscribe) imports.push(subscribeHelper === subscribeHook ? subscribeHook : `${subscribeHook} as ${subscribeHelper}`);
  const offset = firstStatementAfterPrologue(file)?.getStart(file) ?? 0;
  return result.slice(0, offset) + `import { ${imports.join(', ')} } from '@epikodelabs/streamix';\n` + result.slice(offset);
}
