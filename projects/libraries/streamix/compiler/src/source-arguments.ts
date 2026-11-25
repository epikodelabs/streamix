import ts from 'typescript';

/**
 * Streamix APIs whose listed argument positions consume source objects rather
 * than values.
 *
 * A compiler must never replace an atom read in one of these positions with
 * the atom's value: `pipe(count)`, `useWritable(count)`, and `atomRef(count)`
 * all need the source object itself. `'all'` marks variadic source APIs.
 */
export const SOURCE_ARGUMENT_APIS: Readonly<
  Record<string, readonly number[] | 'all'>
> = {
  pipe: [0],
  gate: [0],
  correlate: [0],
  concat: 'all',
  from: [0],
  toAsyncIterable: [0],
  firstValueFrom: [0],
  lastValueFrom: [0],
  get: [0],
  set: [0],
  asReadable: [0],
  registerWithCurrentScope: [0],
  onAtomDirtyChange: [0],
  onAtomEmit: [0],
  read: [0],
  write: [0],
  atomRef: [0],
  useAtomValue: [0],
  useWritable: [0],
  useIterable: [0],
  useScope: [0],
  useScopeMember: [0],
  createIterableBridge: [0],
  useStreamixSource: [0],
};

/**
 * Names that are source positions only for free-function calls. Member calls
 * with these names are ordinary APIs (`atom.set(value)`, `scope.get(key)`,
 * `map.get(item)`), so the compiler must not protect their arguments.
 */
const FREE_CALL_ONLY_APIS = new Set(['get', 'set', 'read', 'write', 'from', 'concat']);

/** Type names that denote a Streamix source. */
const SOURCE_TYPE_NAMES = new Set([
  'Readable',
  'Writable',
  'DependencySource',
  'Atom',
  'Derived',
  'Flow',
]);

/**
 * True when a type is a Streamix source, a source factory or scope value
 * declines, or a foreign atom-like source with the structural contract.
 *
 * Unions count as sources only when every constituent does: a parameter typed
 * `Readable<number> | number` still accepts a plain value, so the compiler
 * keeps lowering there unless the API name marks the position as a source.
 */
export function isSourceType(type: ts.Type, checker: ts.TypeChecker): boolean {
  if (type.isUnion()) {
    return type.types.length > 0 && type.types.every(part => isSourceType(part, checker));
  }

  const name = type.aliasSymbol?.getName() ?? type.symbol?.getName();
  if (name && SOURCE_TYPE_NAMES.has(name)) {
    return true;
  }

  const discriminator = checker.getPropertyOfType(type, 'type');
  if (discriminator?.declarations?.[0]) {
    const discriminatorType = checker.getTypeOfSymbolAtLocation(
      discriminator,
      discriminator.declarations[0],
    );
    if ((discriminatorType.flags & ts.TypeFlags.StringLiteral) !== 0 &&
        (discriminatorType as ts.StringLiteralType).value === 'atom') {
      return true;
    }
  }

  // `DependencySource` is structural and deliberately accepts foreign
  // atom-like sources without the `type: "atom"` discriminator.
  return !!checker.getPropertyOfType(type, 'value') &&
    !!checker.getPropertyOfType(type, 'subscribe');
}

/** The callee name of a free or member call, if it is statically readable. */
function calleeName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/**
 * Argument indexes of a call that expect source objects.
 *
 * Known Streamix APIs are recognized without type information, so template
 * compilers without a checker still keep `pipe(atom)` and `atomRef(atom)`
 * intact. When a checker is available, parameter types add user-defined
 * methods such as `send(source: Readable<number>)`.
 */
export function sourceArgumentIndexes(
  call: ts.CallExpression,
  checker?: ts.TypeChecker,
): ReadonlySet<number> {
  const indexes = new Set<number>();
  const name = calleeName(call.expression);
  const known = name && !(ts.isPropertyAccessExpression(call.expression) && FREE_CALL_ONLY_APIS.has(name))
    ? SOURCE_ARGUMENT_APIS[name]
    : undefined;

  if (known === 'all') {
    for (let index = 0; index < call.arguments.length; index += 1) indexes.add(index);
  } else if (known) {
    for (const index of known) {
      if (index < call.arguments.length) indexes.add(index);
    }
  }

  if (checker) {
    for (let index = 0; index < call.arguments.length; index += 1) {
      if (indexes.has(index)) continue;
      if (parameterExpectsSource(call, index, checker)) indexes.add(index);
    }
  }

  return indexes;
}

/**
 * True when the node is nested in an argument position that expects a source,
 * such as the first argument of `pipe(atom)`.
 *
 * The immediate enclosing call decides: a value read elsewhere in the same
 * expression is still lowered.
 */
export function isSourceArgument(node: ts.Node, checker?: ts.TypeChecker): boolean {
  let current: ts.Node = node;

  for (let parent = current.parent; parent; current = parent, parent = parent.parent) {
    if (ts.isExpressionStatement(parent) || ts.isStatement(parent) ||
        ts.isSourceFile(parent) || ts.isTypeNode(parent) || ts.isFunctionLike(parent)) {
      return false;
    }
    if (ts.isCallExpression(parent) || ts.isNewExpression(parent)) {
      const argument = current as ts.Expression;
      const index = parent.arguments?.indexOf(argument) ?? -1;
      if (index < 0) return false;
      if (ts.isCallExpression(parent)) {
        return sourceArgumentIndexes(parent, checker).has(index);
      }
      return checker ? parameterExpectsSource(parent, index, checker) : false;
    }
  }

  return false;
}

function parameterExpectsSource(
  call: ts.CallExpression | ts.NewExpression,
  index: number,
  checker: ts.TypeChecker,
): boolean {
  const signature = checker.getResolvedSignature(call);
  const parameters = signature?.getParameters();
  if (!parameters || parameters.length === 0) return false;

  let parameterIndex = index;
  if (parameterIndex >= parameters.length) {
    const last = parameters[parameters.length - 1];
    const declaration = last?.valueDeclaration;
    if (!declaration || !ts.isParameter(declaration) || !declaration.dotDotDotToken) return false;
    parameterIndex = parameters.length - 1;
  }

  const parameter = parameters[parameterIndex];
  const declaration = parameter?.valueDeclaration;
  if (!declaration || !ts.isParameter(declaration)) return false;

  let type = checker.getTypeOfSymbolAtLocation(parameter, declaration);
  if (declaration.dotDotDotToken) {
    const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number);
    if (!element) return false;
    type = element;
  }

  if (isSourceType(type, checker)) return true;

  // A parameter that accepts the atom but not the atom's value can only be
  // receiving the source object (for example an `AsyncIterable` parameter).
  // Picking the value there would turn a valid call into a type error.
  const argument = call.arguments?.[index];
  if (!argument) return false;

  const argumentType = checker.getTypeAtLocation(argument);
  // Only a source argument can need transport. Without this guard, an
  // ordinary object with a `value` field could protect unrelated calls.
  if (!isSourceType(argumentType, checker)) return false;

  const valueProperty = checker.getPropertyOfType(argumentType, 'value');
  const valueDeclaration = valueProperty?.declarations?.[0];
  if (!valueProperty || !valueDeclaration) return false;

  const valueType = checker.getTypeOfSymbolAtLocation(valueProperty, valueDeclaration);
  return checker.isTypeAssignableTo(argumentType, type) &&
    !checker.isTypeAssignableTo(valueType, type);
}
