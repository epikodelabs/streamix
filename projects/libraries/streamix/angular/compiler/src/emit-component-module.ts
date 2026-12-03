import { SX_SOURCE_REFERENCES_FIELD, SX_TEMPLATE_READ_FIELD, SX_TEMPLATE_WRITE_FIELD, SX_VIEW_SOURCE_FIELD } from './generated-names';

/**
 * Runtime primitives referenced by emitted setup functions. Generated setup is
 * inlined into the component module, so these symbols join the component's
 * runtime import.
 */
export const SX_SETUP_RUNTIME_SYMBOLS = [
  'createBindingTable',
  'ɵdestroySxResources',
  'ɵcreateSxConditionalBlock',
  'ɵcreateSxCompiledBlock',
  'ɵcreateSxKeyedBlock',
  'ɵsxBlockAnchor',
  'ɵsxFindTarget',
  'ɵsxReadLocal',
  'ɵsxViewSource',
  'ɵsxRestoreBlockMarker',
  'ɵsxString',
  'ɵsxAttribute',
  'ɵsxAttributeExpression',
  'ɵsxClass',
  'ɵsxClassExpression',
  'ɵsxClassMap',
  'ɵsxListener',
  'ɵsxProperty',
  'ɵsxPropertyExpression',
  'ɵsxStyle',
  'ɵsxStyleExpression',
  'ɵsxStyleMap',
  'ɵsxText',
  'ɵsxTextNode',
  'ɵsxTextExpression',
  'ɵsxTextExpressionNode',
] as const;

/**
 * Generated component-field initializer.
 *
 * Example:
 *
 *   private readonly ɵsx = ɵinstallSxCompiledView(
 *     this,
 *     ɵsetupSxBindings,
 *   );
 *
 * The helper returns void; the field exists only to execute setup in Angular's
 * injection context.
 */
export interface SxLifecycleInitializerOptions {
  readonly sourceReferences?: readonly string[];
  readonly angularSourceFields?: readonly string[];
  readonly usesTemplateWriter?: boolean;
  /** The template calls `atomRef(...)`, which Angular resolves on the class. */
  readonly usesAtomRef?: boolean;
  /** Component-owned `scope(...)` class fields disposed with the component. */
  readonly ownedScopes?: readonly string[];
}

/**
 * Generated per-component source-reference registry.
 *
 * The field is public because compiler-rewritten structural microsyntax reads
 * `__streamixRefs.<field>` from the Angular template. Authored code does not need to
 * reference it.
 */
export function emitSourceReferenceInitializer(
  sourceReferences: readonly string[],
  angularSourceFields: readonly string[] = [],
): string {
  const fields = [...new Set([...sourceReferences, ...angularSourceFields])];
  return [
    `public readonly ${SX_SOURCE_REFERENCES_FIELD} = ɵinstallSxSourceReferences(`,
    `  this,`,
    `  ${JSON.stringify(fields)},`,
    `);`,
    ...(sourceReferences.length > 0 ? [`public readonly ${SX_VIEW_SOURCE_FIELD} = ɵsxViewSource;`] : []),
    ...(angularSourceFields.length > 0 ? [
      `public readonly ${SX_TEMPLATE_READ_FIELD} = ɵinstallSxTemplateReader(this, this.${SX_SOURCE_REFERENCES_FIELD}, ${JSON.stringify(angularSourceFields)});`,
    ] : []),
  ].join('\n');
}

/**
 * Generated source-reference and template-reader fields, also used when a
 * component needs no binding table.
 */
export function emitComponentFieldInitializers(options: {
  readonly sourceReferences?: readonly string[];
  readonly angularSourceFields?: readonly string[];
  readonly usesTemplateWriter?: boolean;
  readonly usesAtomRef?: boolean;
}): string {
  const sourceReferences = options.sourceReferences ?? [];
  const angularSourceFields = options.angularSourceFields ?? [];

  return [
    ...(sourceReferences.length > 0 || angularSourceFields.length > 0
      ? [emitSourceReferenceInitializer(sourceReferences, angularSourceFields)] : []),
    ...(options.usesTemplateWriter ? [`public readonly ${SX_TEMPLATE_WRITE_FIELD} = ɵsxWriteValue;`] : []),
    ...(options.usesAtomRef ? ['public readonly atomRef = atomRef;'] : []),
  ].join('\n');
}

export function emitLifecycleInitializer(
  // `undefined` explicitly emits a scope-only install with no setup. A
  // default parameter would silently substitute the setup name here.
  setupName: string | undefined,
  options: SxLifecycleInitializerOptions = {},
): string {
  const sourceReferences = options.sourceReferences ?? [];
  const ownedScopes = options.ownedScopes ?? [];
  const lines: string[] = [];
  const fields = emitComponentFieldInitializers(options);

  if (fields) {
    lines.push(fields);
    lines.push('');
  }

  lines.push(
    `protected readonly ɵsx = ɵinstallSxCompiledView(`,
    `  this,`,
    `  ${setupName ?? 'undefined'},`,
  );

  const optionLines: string[] = [];
  if (sourceReferences.length > 0) {
    const references = `this.${SX_SOURCE_REFERENCES_FIELD}`;
    const hasAngularOnlyFields = options.angularSourceFields?.some(field => !sourceReferences.includes(field));
    const direct = hasAngularOnlyFields ? `{ ${sourceReferences.map(field => {
      const key = JSON.stringify(field);
      return `[${key}]: ${references}[${key}]`;
    }).join(', ')} }` : references;
    optionLines.push(`    sourceReferences: ${direct},`);
  }
  if (ownedScopes.length > 0) {
    optionLines.push(
      `    ownedScopes: () => [${ownedScopes.map(field => `this.${field}`).join(', ')}],`,
    );
  }

  if (optionLines.length > 0) {
    lines.push(`  {`, ...optionLines, `  },`);
  }

  lines.push(`);`);
  return lines.join('\n');
}
