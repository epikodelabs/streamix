/**
 * Native event recognition shared by the template parser and the compiled
 * block compiler. Both need the same allow-list and modifier vocabulary; only
 * the argument rules differ (a compiled binding can rewrite value arguments,
 * a top-level binding must handle literals and `$event` only).
 */

import ts from 'typescript';

/** Native events the compiler installs itself. */
export const NATIVE_EVENT_TYPES = new Set([
  'click', 'dblclick', 'input', 'change', 'submit', 'reset', 'focus', 'blur',
  'focusin', 'focusout', 'keydown', 'keyup', 'keypress', 'pointerdown',
  'pointerup', 'pointermove', 'pointercancel', 'pointerenter', 'pointerleave',
  'mousedown', 'mouseup', 'mousemove', 'mouseenter', 'mouseleave', 'mouseover',
  'mouseout', 'wheel', 'scroll', 'contextmenu', 'dragstart', 'drag', 'dragend',
  'dragenter', 'dragover', 'dragleave', 'drop', 'touchstart', 'touchend',
  'touchmove', 'touchcancel', 'animationend', 'animationstart',
  'transitionend', 'load', 'error',
]);

/** Angular event modifiers the generated listener can reproduce. */
export const EVENT_MODIFIERS = new Set([
  'stop', 'prevent', 'self', 'once', 'capture',
]);

/** Keyboard modifiers that filter `KeyboardEvent.key`. */
export const KEY_MODIFIER_KEYS: Readonly<Record<string, string>> = {
  enter: 'Enter',
  escape: 'Escape',
  space: ' ',
  tab: 'Tab',
  backspace: 'Backspace',
  delete: 'Delete',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
};

/** Held keyboard modifiers are flags, not values of `KeyboardEvent.key`. */
export const HELD_KEY_MODIFIERS: Readonly<Record<string, string>> = {
  alt: 'altKey',
  shift: 'shiftKey',
  control: 'ctrlKey',
  meta: 'metaKey',
};

/** A recognized `(event.modifier)="method(...)"` binding. */
export interface SxParsedNativeEvent {
  readonly type: string;
  readonly modifiers: readonly string[];
  readonly method: string;
  readonly argumentText: string;
}

const LITERAL_ARGUMENT =
  /^'[^']*'$|^"[^"]*"$|^-?\d+(\.\d+)?$|^(?:true|false|null|undefined)$/;

/**
 * Parses a method-call handler with balanced argument parentheses.
 *
 * Lowered writes produce nested calls — `count.set(count.value + 1)` or
 * `this.__streamixWriteField.field(this.form, ["name"], value)` — which the
 * previous `[^()]*` pattern rejected as unsupported.
 */
function parseMethodCall(handler: string): { method: string; argumentText: string } | undefined {
  const file = ts.createSourceFile('handler.ts', `(${handler});`, ts.ScriptTarget.Latest, true);
  // A handler that chains statements cannot be reproduced as one listener call.
  if (file.statements.length !== 1) return undefined;
  const statement = file.statements[0];
  if (!ts.isExpressionStatement(statement)) return undefined;
  let expression = statement.expression;
  while (ts.isParenthesizedExpression(expression)) expression = expression.expression;
  if (!ts.isCallExpression(expression)) return undefined;

  const callee = expression.expression;
  const method = callee.getText(file);
  if (!/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(method)) return undefined;
  // Reject optional/type arguments and computed calls; generated listeners
  // only reproduce a plain dotted call.
  const text = expression.getText(file);
  const rest = text.slice(method.length).trimStart();
  if (!rest.startsWith('(') || !rest.endsWith(')')) return undefined;
  return { method, argumentText: rest.slice(1, -1) };
}

/**
 * Splits a call's argument text on top-level commas only. A plain `split(',')`
 * cut through string literals — `select('a,b')` became the arguments `'a` and
 * `b'`, and the rewritten call silently passed `"a, b"` instead of `"a,b"`.
 */
export function splitArguments(text: string): readonly string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | '`' | undefined;
  let escaped = false;
  let depth = 0;

  for (const char of text) {
    if (quote) {
      current += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === quote) {
        quote = undefined;
      }
      continue;
    }

    if (char === '"' || char === "'" || char === '`') {
      quote = char;
      current += char;
      continue;
    }

    if (char === '(' || char === '[' || char === '{') {
      depth += 1;
    } else if (char === ')' || char === ']' || char === '}') {
      depth = Math.max(0, depth - 1);
    }

    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }

    current += char;
  }

  parts.push(current.trim());
  return parts;
}

/**
 * Recognizes a native event binding. Returns `undefined` for animations,
 * `window:`/`document:` targets, component/custom-element outputs, unknown
 * event names or modifiers, and handler shapes the generated listener cannot
 * reproduce.
 */
export function parseNativeEventBinding(
  elementName: string,
  eventName: string,
  phase: string | null,
  target: string | null,
  handler: string,
  options: { allowValueArguments?: boolean } = {},
): SxParsedNativeEvent | undefined {
  if (phase != null || target != null || elementName.includes('-')) {
    return undefined;
  }

  const [type, ...modifiers] = eventName.split('.');

  if (!NATIVE_EVENT_TYPES.has(type)) {
    return undefined;
  }

  for (const modifier of modifiers) {
    if (
      !EVENT_MODIFIERS.has(modifier) &&
      !(modifier in KEY_MODIFIER_KEYS) &&
      !(modifier in HELD_KEY_MODIFIERS)
    ) {
      return undefined;
    }
  }

  const call = parseMethodCall(handler);

  if (!call) {
    return undefined;
  }

  const argumentText = call.argumentText;

  if (!options.allowValueArguments) {
    for (const argument of splitArguments(argumentText)) {
      if (!argument || argument === '$event') {
        continue;
      }

      if (!LITERAL_ARGUMENT.test(argument)) {
        return undefined;
      }
    }
  }

  return {
    type,
    modifiers,
    method: call.method,
    argumentText,
  };
}

/** True when an event argument is a literal the compiler can emit verbatim. */
export function isLiteralArgument(argument: string): boolean {
  return argument === '$event' || LITERAL_ARGUMENT.test(argument);
}
