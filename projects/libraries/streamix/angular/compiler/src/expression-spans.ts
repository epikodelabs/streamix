import ts from 'typescript';

/** A dotted-path read found in an expression, with its source offsets. */
export interface SxPathSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/**
 * Locates dotted-path reads including `$`-prefixed template variables
 * (`$index`, `$count`). The rejection scanner deliberately ignores those, but
 * the compiled-block rewriter must resolve them against the loop context.
 */
export function localPathSpans(expression: string): readonly SxPathSpan[] {
  const spans: SxPathSpan[] = [];
  const pattern = /\$?[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/g;

  const strings = stringSpans(expression);
  let stringIndex = 0;
  for (const match of expression.matchAll(pattern)) {
    const start = match.index ?? 0;

    while (strings[stringIndex]?.end <= start) stringIndex++;
    if (strings[stringIndex] && strings[stringIndex].start <= start) {
      continue;
    }

    // Skip identifiers that are part of a longer token, such as the
    // `sxReadLocal` inside an emitted `ɵsxReadLocal(...)` call.
    const previous = start > 0 ? expression[start - 1] : '';
    if (previous && /[A-Za-z0-9_$ɵ.]/.test(previous)) {
      continue;
    }

    spans.push({ start, end: start + match[0].length, text: match[0] });
  }

  return spans;
}

function stringSpans(expression: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, expression);
  const templateDepths: number[] = [];
  const record = () => spans.push({ start: scanner.getTokenStart(), end: scanner.getTokenEnd() });

  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.StringLiteral || token === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
      record();
    } else if (token === ts.SyntaxKind.TemplateHead) {
      record();
      templateDepths.push(0);
    } else if (templateDepths.length) {
      const current = templateDepths.length - 1;
      if (token === ts.SyntaxKind.OpenBraceToken) templateDepths[current]++;
      if (token === ts.SyntaxKind.CloseBraceToken) {
        if (templateDepths[current] > 0) {
          templateDepths[current]--;
        } else {
          const continuation = scanner.reScanTemplateToken(false);
          record();
          if (continuation === ts.SyntaxKind.TemplateTail) templateDepths.pop();
        }
      }
    }
  }
  return spans;
}
