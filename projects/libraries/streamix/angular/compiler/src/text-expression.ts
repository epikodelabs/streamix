import ts from 'typescript';
import { jsStringLiteral } from './codegen';
import { localPathSpans } from './expression-spans';
import type { SxReactiveSourceResolver } from './source-resolution';

export type SxTextExpressionMode =
  | 'direct'
  | 'expression'
  | 'unsupported';

export interface SxTextExpressionAnalysis {
  /** Expression used by Angular after source-transparent normalization. */
  readonly expression: string;
  /** Component paths whose `.value` reads make the expression reactive. */
  readonly dependencies: readonly string[];
  /** How the compiler should execute the interpolation. */
  readonly mode: SxTextExpressionMode;
  /** Present when the interpolation is exactly `<source>.value`. */
  readonly directSource?: string;
  /** True when one or more source-transparent paths were rewritten to `.value`. */
  readonly sourceTransparent: boolean;
}

interface DependencyRead {
  readonly start: number;
  readonly end: number;
  readonly source: string;
  readonly text: string;
}

const SIMPLE_VALUE_READ =
  /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.value$/;

const VALUE_READ_AT_START =
  /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.value\b/;

/**
 * Scope members read through their public accessor, e.g.
 * `model.get('count').value`. The resolver emits this form for
 * source-transparent scope reads, so the analyzer and the expression rewriter
 * must recognize it as a read rather than as a call on component state.
 */
const SCOPE_VALUE_READ_AT_START =
  /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\.get\(\s*(?:'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*")\s*\))+)\.value\b/;

const PATH_AT_START =
  /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/;

const ALLOWED_BARE_IDENTIFIERS = new Set([
  'true',
  'false',
  'null',
  'undefined',
  'NaN',
  'Infinity',
  'typeof',
  'void',
  // JavaScript globals that are also safe in Angular expressions and can be
  // evaluated directly by generated code without component-state tracking.
  'Math',
  'Number',
  'String',
  'Boolean',
  'BigInt',
  'Date',
  'JSON',
  'Array',
  'Object',
]);

/**
 * Recognizes an Angular expression that reads one or more Streamix values.
 *
 * With a source resolver, source-transparent expressions such as `count` and
 * `count * 2` are normalized to Angular-safe SSR fallbacks (`count.value`,
 * `count.value * 2`) before the usual dependency analysis, so `dependencies`
 * and `directSource` are already-resolved source expressions.
 *
 * Execution modes:
 *
 * - `direct`: exactly one source read; compiled as a normal direct binding.
 * - `expression`: every dynamic root is a Streamix read (plus safe
 *   literals/operators/globals); compiled to a direct multi-source binding.
 * - `unsupported`: the expression reads Streamix values but uses Angular-only
 *   features (pipes, assignments, template strings) or mixes them with
 *   component state. Angular would evaluate it once and never update it, so
 *   callers must refuse it instead of binding.
 *
 * Returns `undefined` when the expression reads no Streamix value at all; such
 * expressions are ordinary Angular bindings.
 */
/**
 * Removes Angular's `$any(...)` cast, keeping whatever it wraps.
 *
 * Angular erases the cast in its own output, but the compiled view emits
 * plain JavaScript, where no `$any` exists. Treating it as transparent keeps
 * it available as the per-expression way to silence the editor's template
 * type checker — which refuses a bare atom in operator positions
 * (`{{ count * 2 }}`, `@if (count > 3)`) and as a `@for` iterable — while the
 * build still compiles, and stays reactive about, the expression inside.
 *
 * A cast whose parentheses never close, and a cast that is member-accessed
 * (`$any(count).value`), are left alone: the expression then fails analysis
 * exactly as before, instead of being silently truncated into something
 * weaker.
 */
export function stripAnyCasts(expression: string): string {
  if (!expression.includes('$any')) {
    return expression;
  }

  let stripped = '';
  let index = 0;

  while (index < expression.length) {
    const char = expression[index];

    if (char === '"' || char === "'" || char === '`') {
      const end = endOfString(expression, index);
      stripped += expression.slice(index, end);
      index = end;
      continue;
    }

    if (
      char === '$' &&
      expression.startsWith('$any', index) &&
      !isPathContinuation(expression[index - 1]) &&
      !isPathContinuation(expression[index + 4])
    ) {
      let open = index + 4;

      while (open < expression.length && /\s/.test(expression[open])) {
        open += 1;
      }

      if (expression[open] === '(') {
        const close = matchingParen(expression, open);

        if (close !== -1 && expression[close + 1] !== '.') {
          stripped += stripAnyCasts(expression.slice(open + 1, close).trim());
          index = close + 1;
          continue;
        }
      }
    }

    stripped += char;
    index += 1;
  }

  return stripped;
}

function endOfString(expression: string, start: number): number {
  const quote = expression[start];
  let escaped = false;

  for (let index = start + 1; index < expression.length; index += 1) {
    const char = expression[index];

    if (escaped) {
      escaped = false;
    } else if (char === '\\') {
      escaped = true;
    } else if (char === quote) {
      return index + 1;
    }
  }

  return expression.length;
}

function matchingParen(expression: string, open: number): number {
  let depth = 0;

  for (let index = open; index < expression.length; index += 1) {
    const char = expression[index];

    if (char === '"' || char === "'" || char === '`') {
      index = endOfString(expression, index) - 1;
      continue;
    }

    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;

      if (depth === 0) {
        return index;
      }
    }
  }

  return -1;
}

export function analyzeSxExpression(
  expressionSource: string,
  resolveReactiveSource?: SxReactiveSourceResolver,
  samplePlainState = false,
  localNames?: ReadonlySet<string>,
): SxTextExpressionAnalysis | undefined {
  if (resolveReactiveSource) {
    const resolve = resolveReactiveSource;
    resolveReactiveSource = path => resolve(path.replace(/^this\./, ''));
    resolveReactiveSource.hasValueMember = (path, member) =>
      resolve.hasValueMember?.(path.replace(/^this\./, ''), member) ?? false;
  }
  const authoredExpression = stripAnyCasts(expressionSource.trim());

  if (!authoredExpression) {
    return undefined;
  }

  // Template-local bindings (loop aliases, `@let`) win over component
  // sources with the same name: `item.name` inside `@for (item of items)`
  // is the row, even when a source named `item` also exists.
  const isLocal = (path: string): boolean => {
    const root = /^[A-Za-z_$][\w$]*/.exec(path.trim())?.[0];
    return !!root && !!localNames?.has(root);
  };

  // Scope exposes value-facing getters (for example `model.count`) and a
  // public atom accessor. Bind to that atom without rewriting the authored
  // Angular expression.
  const transparentPath = extractComponentSourcePath(authoredExpression);
  const transparentSource = transparentPath && !isLocal(transparentPath)
    ? resolveReactiveSource?.(transparentPath)
    : undefined;
  if (transparentSource && transparentSource.includes('.get(')) {
    return {
      expression: authoredExpression,
      dependencies: [transparentSource],
      directSource: transparentSource,
      mode: 'direct',
      sourceTransparent: false,
    };
  }

  const normalized = normalizeSourceTransparentExpression(
    authoredExpression,
    resolveReactiveSource,
    undefined,
    localNames,
  );
  const expression = normalized.expression;

  const direct = SIMPLE_VALUE_READ.exec(expression);
  // An authored `.value` is ordinary Angular state unless the component
  // resolver proves that the receiver is a Streamix source.  Treating every
  // object with a `value` member as subscribable made refs, forms and DTOs
  // crash setup.
  const directSource = direct && !isLocal(direct[1])
    ? resolveReactiveSource?.(direct[1])
    : undefined;
  if (direct && !isLocal(direct[1]) && (!resolveReactiveSource || directSource)) {
    return {
      expression,
      dependencies: [directSource ?? direct[1].replace(/^this\./, '')],
      directSource: directSource ?? direct[1].replace(/^this\./, ''),
      mode: 'direct',
      sourceTransparent: normalized.changed,
    };
  }

  const reads = findDependencyReads(expression).filter(read => (read.text.startsWith('this.') || !isLocal(read.source)) &&
    (!resolveReactiveSource || resolveReactiveSource(read.source) ||
      resolveReactiveSource(read.source.replace(/\.get\(\s*['"]([^'"]+)['"]\s*\)/g, '.$1'))));
  if (reads.length === 0) {
    return undefined;
  }

  const dependencies: string[] = [];
  const seen = new Set<string>();

  for (const read of reads) {
    if (!seen.has(read.source)) {
      seen.add(read.source);
      dependencies.push(read.source);
    }
  }

  return {
    expression,
    dependencies,
    mode: isSupportedDirectExpression(expression, reads, samplePlainState)
      ? 'expression'
      : 'unsupported',
    sourceTransparent: normalized.changed,
  };
}

/**
 * Recognizes a text interpolation that reads one or more Streamix values.
 */
export function analyzeSxTextInterpolation(
  interpolationSource: string,
  resolveReactiveSource?: SxReactiveSourceResolver,
): SxTextExpressionAnalysis | undefined {
  const match = /^\s*\{\{([\s\S]*?)\}\}\s*$/.exec(interpolationSource);
  const authoredExpression = match?.[1]?.trim();

  if (!authoredExpression) {
    return undefined;
  }

  return analyzeSxExpression(authoredExpression, resolveReactiveSource);
}

/** Extracts `<source>` from an exact `<source>.value` expression. */
export function extractDirectValueSource(
  expression: string,
): string | undefined {
  return SIMPLE_VALUE_READ.exec(expression.trim())?.[1].replace(/^this\./, '');
}

/** Extracts a plain component path such as `busy` or `model.busy`. */
export function extractComponentSourcePath(
  expression: string,
): string | undefined {
  const trimmed = expression.trim();
  return /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(trimmed)
    ? trimmed
    : undefined;
}

/**
 * Rewrites every dotted-path read of a loop-local expression to a context
 * lookup, so `item.price * 2` compiles to
 * `ɵsxReadLocal(context, "item.price") * 2`. Reads already prefixed with the
 * component context (`ctx.…`) and safe globals are left alone.
 */
export function rewriteLocalReads(
  expression: string,
  contextName: string,
): string {
  const spans = localPathSpans(expression);

  if (spans.length === 0) {
    return expression;
  }

  let rewritten = '';
  let cursor = 0;

  for (const span of spans) {
    if (span.start < cursor) {
      continue;
    }

    const [root] = span.text.split('.');

    if (root === contextName || root === 'ctx' || ALLOWED_BARE_IDENTIFIERS.has(root)) {
      continue;
    }

    rewritten += expression.slice(cursor, span.start);
    rewritten += `ɵsxReadLocal(${contextName}, ${jsStringLiteral(span.text)})`;
    cursor = span.end;
  }

  return rewritten + expression.slice(cursor);
}

/** Prefixes compiler-recognized Streamix reads with the component context. */
export function rewriteSxTextExpression(
  expression: string,
  contextName = 'ctx',
  samplePlainState = false,
  preserveNames: ReadonlySet<string> = new Set(),
): string {
  if (samplePlainState) return rewriteComponentReads(expression, contextName, preserveNames);
  const reads = findDependencyReads(expression);
  if (reads.length === 0) {
    return expression;
  }

  let rewritten = '';
  let cursor = 0;

  for (const read of reads) {
    rewritten += expression.slice(cursor, read.start);
    rewritten += `${contextName}.${read.text.replace(/^this\./, '')}`;
    cursor = read.end;
  }

  rewritten += expression.slice(cursor);
  return rewritten;
}

/** Formats the recognized source reads without touching literals or ordinary properties. */
export function rewriteDependencyReads(
  expression: string,
  dependencies: readonly string[],
  formatRead: (source: string) => string,
): string {
  const sources = new Set(dependencies);
  let rewritten = '';
  let cursor = 0;
  for (const read of findDependencyReads(expression)) {
    if (!sources.has(read.source)) continue;
    rewritten += expression.slice(cursor, read.start) + formatRead(read.text.slice(0, -'.value'.length));
    cursor = read.end;
  }
  return rewritten + expression.slice(cursor);
}

/**
 * Members that belong to the source object itself. Normalizing a bare source
 * read into `source.value` before one of them would read the wrong API
 * (`source.value.set(...)`) or unwrap twice (`source.value.safeValue`).
 */
export const SOURCE_API_MEMBERS: ReadonlySet<string> = new Set([
  'value', 'safeValue', 'previous', 'disposed', 'dirty', 'error',
  'hasValue', 'peek', 'valueOr',
  'subscriberCount', 'subscribe', 'onError', 'dispose',
  'next', 'set', 'fail', 'recover', 'clearError',
]);

/**
 * Classifies the member access that follows a resolved source prefix.
 * `api` means the source object itself is being used, `value` means the
 * access reads the source's value, and `undefined` means no access follows.
 */
function sourceTrailingAccess(
  expression: string,
  offset: number,
  hasValueMember: (member: string) => boolean,
): 'api' | 'value' | undefined {
  let index = offset;
  while (index < expression.length && /\s/.test(expression[index])) index += 1;

  if (expression[index] === '?' && expression[index + 1] === '.') {
    index += 2;
  } else if (expression[index] === '.') {
    index += 1;
  } else if (expression[index] === '[') {
    return sourceElementAccessKind(expression, index, hasValueMember);
  } else {
    return undefined;
  }

  const name = /^[A-Za-z_$][\w$]*/.exec(expression.slice(index))?.[0];
  if (!name) return undefined;
  return SOURCE_API_MEMBERS.has(name) && (name === 'value' || !hasValueMember(name)) ? 'api' : 'value';
}

/**
 * A literal source-API key stays on the source. Everything else is an index
 * into the value, including dynamic keys and ordinary literal keys.
 */
function sourceElementAccessKind(
  expression: string,
  open: number,
  hasValueMember: (member: string) => boolean,
): 'api' | 'value' {
  let index = open + 1;
  while (index < expression.length && /\s/.test(expression[index])) index += 1;

  const quote = expression[index];

  if (quote === '"' || quote === "'") {
    const end = endOfString(expression, index);
    const key = expression.slice(index + 1, end - 1);
    let close = end;
    while (close < expression.length && /\s/.test(expression[close])) close += 1;
    if (expression[close] === ']' && SOURCE_API_MEMBERS.has(key) &&
        (key === 'value' || !hasValueMember(key))) return 'api';
  }

  return 'value';
}

function normalizeSourceTransparentExpression(
  expression: string,
  resolveReactiveSource?: SxReactiveSourceResolver,
  formatRead: (source: string) => string = source => `${source}.value`,
  localNames?: ReadonlySet<string>,
): { expression: string; changed: boolean } {
  if (!resolveReactiveSource) {
    return { expression, changed: false };
  }

  const explicitReads = findDependencyReads(expression);
  const occupied = explicitReads.map(read => ({ start: read.start, end: read.end }));
  const replacements: Array<{ start: number; end: number; text: string }> = [];

  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;

  for (let index = 0; index < expression.length;) {
    const char = expression[index];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      index += 1;
      continue;
    }

    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      index += 1;
      continue;
    }

    const containing = occupied.find(range => index >= range.start && index < range.end);
    if (containing) {
      index = containing.end;
      continue;
    }

    if (isIdentifierStart(char) && !isPathContinuation(expression[index - 1])) {
      const match = PATH_AT_START.exec(expression.slice(index));
      const path = match?.[1];

      if (path) {
        const root = /^[A-Za-z_$][\w$]*/.exec(path)?.[0];
        // A loop alias shadows a component source of the same name.
        if (root && localNames?.has(root)) {
          index += path.length;
          continue;
        }

        // `atomRef(source)` is explicit atom transport: its argument names
        // the source object, not the source's value. Normalize it with an
        // identity read so a scope member becomes its atom accessor while an
        // atom field stays the field itself.
        if ((path === 'atomRef' || path === 'this.atomRef') && !localNames?.has('atomRef')) {
          let open = index + path.length;
          while (open < expression.length && /\s/.test(expression[open])) open += 1;
          const close = expression[open] === '(' ? matchingParen(expression, open) : -1;

          if (close !== -1) {
            const argument = expression.slice(open + 1, close);
            const normalizedArgument = normalizeSourceTransparentExpression(
              argument,
              resolveReactiveSource,
              source => source,
              localNames,
            );

            if (normalizedArgument.changed) {
              replacements.push({
                start: open + 1,
                end: close,
                text: normalizedArgument.expression,
              });
            }

            index = close + 1;
            continue;
          }
        }

        const resolved = longestReactiveSourcePrefix(path, resolveReactiveSource);
        if (resolved) {
          // `source.safeValue`, `source.set(...)`, `source[key]` and
          // `source['value']` belong to the source API, not its value.
          const trailing = sourceTrailingAccess(
            expression,
            index + resolved.valuePath.length,
            member => resolveReactiveSource.hasValueMember?.(resolved.valuePath, member) ?? false,
          );
          if (trailing === 'api') {
            index += path.length;
            continue;
          }

          replacements.push({
            start: index,
            end: index + resolved.valuePath.length,
            text: formatRead(resolved.sourcePath),
          });
          index += resolved.valuePath.length;
          continue;
        }

        index += path.length;
        continue;
      }
    }

    index += 1;
  }

  if (replacements.length === 0) {
    return { expression, changed: false };
  }

  let normalized = expression;
  for (const replacement of replacements.reverse()) {
    normalized =
      normalized.slice(0, replacement.start) +
      replacement.text +
      normalized.slice(replacement.end);
  }

  return { expression: normalized, changed: true };
}

function longestReactiveSourcePrefix(
  path: string,
  resolveReactiveSource: SxReactiveSourceResolver,
): { valuePath: string; sourcePath: string } | undefined {
  const segments = path.split('.');

  for (let count = segments.length; count >= 1; count -= 1) {
    const valuePath = segments.slice(0, count).join('.');
    const sourcePath = resolveReactiveSource(valuePath);
    if (sourcePath) {
      return { valuePath, sourcePath };
    }
  }

  return undefined;
}

function findDependencyReads(expression: string): DependencyRead[] {
  const reads: DependencyRead[] = [];
  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;

  for (let index = 0; index < expression.length;) {
    const char = expression[index];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      index += 1;
      continue;
    }

    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      index += 1;
      continue;
    }

    if (isIdentifierStart(char) && !isPathContinuation(expression[index - 1])) {
      const remaining = expression.slice(index);
      const match = SCOPE_VALUE_READ_AT_START.exec(remaining) ??
        VALUE_READ_AT_START.exec(remaining);
      if (match) {
        const text = match[0];
        const source = match[1].replace(/^this\./, '');

        // A source path itself containing `.value.` is ambiguous: the first
        // `.value` could be ordinary object state rather than a Streamix read.
        if (!source.includes('.value.')) {
          reads.push({
            start: index,
            end: index + text.length,
            source,
            text,
          });
          index += text.length;
          continue;
        }
      }
    }

    index += 1;
  }

  return reads;
}

function isSupportedDirectExpression(
  expression: string,
  reads: readonly DependencyRead[],
  samplePlainState = false,
): boolean {
  // Angular pipes, template strings and mutations need Angular-specific
  // evaluation semantics, so they cannot be emitted as direct JavaScript.
  if (expression.includes('`')) {
    return false;
  }

  const masked = maskStringsAndReads(expression, reads);

  // Angular pipes: logical OR (`||`) is fine; a solitary `|` is not.
  if (/(^|[^|])\|([^|]|$)/.test(masked)) {
    return false;
  }

  if (/(?:\+\+|--|(?<![=!<>])=(?!=)|\+=|-=|\*=|\/=|%=)/.test(masked)) {
    return false;
  }

  const identifier = /[A-Za-z_$][\w$]*/g;
  let match: RegExpExecArray | null;

  while ((match = identifier.exec(masked))) {
    const name = match[0];
    const start = match.index;

    if (/^__sx\d+$/.test(name) || ALLOWED_BARE_IDENTIFIERS.has(name)) {
      continue;
    }

    // Property/method names reached from a reactive value or allowed global
    // are not independent dependencies: `name.value.length`,
    // `Math.round(...)`, etc.
    let previous = start - 1;
    while (previous >= 0 && /\s/.test(masked[previous])) {
      previous -= 1;
    }

    if (masked[previous] === '.') {
      continue;
    }

    // Sampled component fields are re-read on reactive emissions, without
    // installing notifications on ordinary JavaScript variables.
    if (!samplePlainState) return false;
  }

  return true;
}

function maskStringsAndReads(
  expression: string,
  reads: readonly DependencyRead[],
): string {
  const chars = [...expression];
  let quote: '"' | "'" | undefined;
  let escaped = false;

  for (let index = 0; index < chars.length; index += 1) {
    const char = chars[index];

    if (quote) {
      chars[index] = ' ';
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      chars[index] = ' ';
    }
  }

  let masked = chars.join('');

  // Replace from right to left so source offsets stay valid.
  [...reads].reverse().forEach((read, reverseIndex) => {
    const index = reads.length - reverseIndex - 1;
    const token = `__sx${index}`;
    masked =
      masked.slice(0, read.start) +
      token.padEnd(read.end - read.start, ' ') +
      masked.slice(read.end);
  });

  return masked;
}

function isIdentifierStart(char: string | undefined): boolean {
  return !!char && /[A-Za-z_$]/.test(char);
}

function isPathContinuation(char: string | undefined): boolean {
  return !!char && /[A-Za-z0-9_$.]/.test(char);
}

/** Qualifies sampled component reads while preserving keys, strings and globals. */
function rewriteComponentReads(expression: string, contextName: string, preserveNames: ReadonlySet<string>): string {
  const file = ts.createSourceFile('expression.ts', '(' + expression + ')', ts.ScriptTarget.Latest, true);
  const edits: Array<{ start: number; end: number; text: string }> = [];
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.ThisKeyword) {
      edits.push({ start: node.getStart(file) - 1, end: node.end - 1, text: contextName });
    }
    if (ts.isIdentifier(node) && node.text !== contextName &&
        !ALLOWED_BARE_IDENTIFIERS.has(node.text) && !preserveNames.has(node.text)) {
      const parent = node.parent;
      const key = (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node) ||
        (ts.isMethodDeclaration(parent) && parent.name === node);
      if (!key) edits.push({ start: node.getStart(file) - 1, end: node.end - 1,
        text: ts.isShorthandPropertyAssignment(parent)
          ? node.text + ': ' + contextName + '.' + node.text
          : contextName + '.' + node.text });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    expression = expression.slice(0, edit.start) + edit.text + expression.slice(edit.end);
  }
  return expression;
}
