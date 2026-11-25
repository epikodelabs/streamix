import type {
  ParsedSxTemplate,
  SxElementPath,
} from './angular-template-parser';
import type { SxBindingPlanEntry } from './binding-plan';
import type {
  SxCompiledBlockBody,
  SxCompiledNestedBlock,
  SxCompiledValue,
} from './block-template-compiler';
import {
  indent,
  jsStringLiteral,
} from './codegen';
import { HELD_KEY_MODIFIERS, KEY_MODIFIER_KEYS } from './event-binding';
import type {
  SxLoweredBlock,
  SxLoweredValue,
} from './structural-lowering';
import {
  rewriteDependencyReads,
  rewriteLocalReads,
  rewriteSxTextExpression,
} from './text-expression';

function source(entrySource: string): string {
  return `ctx.${entrySource}`;
}

function sources(dependencies: readonly string[] | undefined): string {
  return `[${(dependencies ?? []).map(source).join(', ')}]`;
}

function viewReads(expression: string, dependencies: readonly string[] = []): string {
  return rewriteDependencyReads(expression, dependencies.map(source), read => `ɵsxViewSource.read(${read})`);
}

function bindingReader(entry: SxBindingPlanEntry): string {
  return viewReads(rewriteSxTextExpression(entry.source, 'ctx', true), entry.dependencies);
}

/**
 * The casts a generated local read may take. Kept closed on purpose: this
 * text is spliced verbatim into generated code, so only compiler-owned
 * literals belong here — never template-derived text.
 */
type LoweredValueCast = 'Iterable<unknown>';

/**
 * Emits a lowered reactive value: a direct source object, or an expression
 * object carrying its sources and a reader evaluated once per flush. `cast`
 * widens a `local` read whose runtime value only the call site knows.
 */
function loweredValue(
  value: SxLoweredValue | SxCompiledValue,
  cast?: LoweredValueCast,
): string {
  if (value.kind === 'source') {
    return source(value.source);
  }

  if (value.kind === 'local') {
    const read = rewriteLocalReads(value.expression, 'currentContext');
    const readExpression = cast ? `(${read}) as ${cast}` : read;

    return `{ sources: [], read: () => ${readExpression} }`;
  }

  const expression = 'contextual' in value && value.contextual ? value.expression : rewriteSxTextExpression(value.expression);
  return (
    `{ sources: ${sources(value.dependencies)}, ` +
    `read: () => ${viewReads(expression, value.dependencies)} }`
  );
}

function elementPathExpression(path: SxElementPath): string {
  if (path.length === 0) {
    return 'host';
  }

  let expression = 'host';
  for (const index of path) {
    expression += `.children[${index}]`;
  }

  return expression;
}

/** Use the authored marker when Angular control flow changes child indices. */
function targetExpression(parsed: ParsedSxTemplate, nodeId: string): string {
  const markerPath = parsed.nodeMarkerPaths[nodeId];
  return markerPath
    ? `ɵsxFindTarget(host, ${JSON.stringify(markerPath)})`
    : elementPathExpression(parsed.nodePaths[nodeId]);
}

export function emitComponentSetup(
  parsed: ParsedSxTemplate,
  functionName = 'ɵsetupSxBindings',
  blocks: readonly SxLoweredBlock[] = [],
): string {
  // Parameters are named for their use: generated setup may be inlined into
  // the component module, where `noUnusedParameters` applies and there is no
  // ts-nocheck escape hatch.
  const hasBlocks = blocks.length > 0;
  const hasListeners = parsed.plan.bindings.some(
    entry => entry.kind === 'event',
  );
  const usesHost = hasBlocks || parsed.plan.bindings.length > 0;
  // Structural blocks read their sources and factories from `ctx` too.
  const usesCtx = hasBlocks || parsed.plan.bindings.length > 0;

  const parameters = [
    `${usesHost ? 'host' : '_host'}: Element`,
    `${usesCtx ? 'ctx' : '_ctx'}: any`,
  ];

  if (hasBlocks || hasListeners) {
    // The runtime reports whether this setup is running during server
    // rendering, where block markers must stay in place for hydration and
    // event listeners must not be attached.
    parameters.push('server = false');
  }

  const lines: string[] = [
    `function ${functionName}(`,
    ...parameters.map(parameter => `  ${parameter},`),
    `) {`,
    // Runs inside the component's injection context: reactive source failures
    // in compiled views deliver through the application's ErrorHandler.
    `  const table = createBindingTable(${parsed.plan.size});`,
  ];

  const declared = new Set<string>();

  for (const entry of parsed.plan.bindings) {
    if (!declared.has(entry.node)) {
      declared.add(entry.node);
      const path = parsed.nodePaths[entry.node];

      if (!path) {
        throw new Error(`Missing static DOM path for ${entry.node}.`);
      }

      lines.push(
        `  const ${entry.node} = ${targetExpression(parsed, entry.node)} as HTMLElement;`,
      );
    }

    switch (entry.kind) {
      case 'text':
        lines.push(
          `  ɵsxText(table, ${entry.slot}, ${entry.node}, ${source(entry.source)});`,
        );
        break;
      case 'text-node':
        lines.push(
          `  ɵsxTextNode(table, ${entry.slot}, ${entry.node}, ${source(entry.source)}${entry.name === undefined ? '' : ', ' + entry.name}${entry.textChildIndex === undefined ? '' : ', ' + entry.textChildIndex});`,
        );
        break;
      case 'text-expression':
        lines.push(
          `  ɵsxTextExpression(table, ${entry.slot}, ${entry.node}, ${sources(entry.dependencies)}, () => ${bindingReader(entry)});`,
        );
        break;
      case 'text-expression-node':
        lines.push(
          `  ɵsxTextExpressionNode(table, ${entry.slot}, ${entry.node}, ${sources(entry.dependencies)}, () => ${bindingReader(entry)}${entry.name === undefined ? '' : ', ' + entry.name}${entry.textChildIndex === undefined ? '' : ', ' + entry.textChildIndex});`,
        );
        break;
      case 'property':
        lines.push(
          `  ɵsxProperty(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${source(entry.source)});`,
        );
        break;
      case 'property-expression':
        lines.push(
          `  ɵsxPropertyExpression(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${sources(entry.dependencies)}, () => ${bindingReader(entry)});`,
        );
        break;
      case 'attribute':
        lines.push(
          `  ɵsxAttribute(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${source(entry.source)});`,
        );
        break;
      case 'attribute-expression':
        lines.push(
          `  ɵsxAttributeExpression(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${sources(entry.dependencies)}, () => ${bindingReader(entry)});`,
        );
        break;
      case 'class':
        lines.push(
          `  ɵsxClass(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${source(entry.source)});`,
        );
        break;
      case 'class-expression':
        lines.push(
          `  ɵsxClassExpression(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${sources(entry.dependencies)}, () => ${bindingReader(entry)});`,
        );
        break;
      case 'class-map':
        lines.push(
          `  ɵsxClassMap(table, ${entry.slot}, ${entry.node}, ${source(entry.source)});`,
        );
        break;
      case 'style':
        lines.push(
          `  ɵsxStyle(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${source(entry.source)});`,
        );
        break;
      case 'style-expression':
        lines.push(
          `  ɵsxStyleExpression(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${sources(entry.dependencies)}, () => ${bindingReader(entry)});`,
        );
        break;
      case 'style-map':
        lines.push(
          `  ɵsxStyleMap(table, ${entry.slot}, ${entry.node}, ${source(entry.source)});`,
        );
        break;
      case 'event':
        lines.push(
          `  ɵsxListener(table, ${entry.slot}, ${entry.node}, ${jsStringLiteral(entry.name)}, ${eventHandler(entry)}, ${eventOptions(entry)}, server);`,
        );
        break;
    }
  }

  if (blocks.length > 0) {
    lines.push(`  const doc = host.ownerDocument!;`);
    const structural = emitStructuralBlocks(parsed, blocks);
    lines.push(...structural.lines);
    lines.push(`  return {`);
    lines.push(`    destroy() {`);
    lines.push(`      return ɵdestroySxResources(`);
    lines.push(`        () => { return table.destroy(); },`);

    for (const entry of structural.teardown) {
      // Server rendering creates no block instances, so teardown is optional.
      lines.push(`        () => { return ${entry.block}?.destroy(); },`);
    }

    lines.push(`      );`);
    lines.push(`    },`);
    lines.push(`    ɵrestoreMarkers() {`);

    for (const entry of structural.teardown) {
      // Only a rebind restores the markers: the final teardown must leave
      // Angular's own destroy pass untouched.
      lines.push(`      ɵsxRestoreBlockMarker(${entry.anchor}, ${entry.marker});`);
    }

    lines.push(`    },`);
    lines.push(`  };`);
  } else {
    lines.push('  return table;');
  }

  lines.push('}');
  return lines.join('\n');
}

function emitStructuralBlocks(
  parsed: ParsedSxTemplate,
  blocks: readonly SxLoweredBlock[],
): {
  readonly lines: readonly string[];
  readonly teardown: readonly {
    readonly block: string;
    readonly anchor: string;
    readonly marker: string;
  }[];
} {
  const lines: string[] = [];
  const teardown: {
    block: string;
    anchor: string;
    marker: string;
  }[] = [];

  // Resolve every marker before any anchor replaces one: replacement removes
  // an element, which shifts the element indices of all later siblings.
  blocks.forEach((block, index) => {
    const nodeId = parsed.markers[block.marker];
    const path = nodeId ? parsed.nodePaths[nodeId] : undefined;

    if (!path) {
      throw new Error(`Missing static DOM path for structural marker ${block.marker}.`);
    }

    lines.push(`  const marker${index} = ${targetExpression(parsed, nodeId!)} as Element;`);
  });

  blocks.forEach((block, index) => {
    const marker = `marker${index}`;
    const anchor = `anchor${index}`;
    const variable = `sxBlock${index}`;

    lines.push(`  const ${anchor} = ɵsxBlockAnchor(${marker}, ${JSON.stringify(`sx:${index}`)}, server);`);

    // Server rendering keeps the marker empty: the client's template declares
    // an empty marker, so injecting block content inside it makes hydration
    // mismatch and Angular re-render the whole subtree. The compiled view
    // fills the marker right after hydration instead.
    if (block.kind === 'conditional') {
      lines.push(`  const ${variable} = server ? undefined : ɵcreateSxConditionalBlock(${anchor}, [`);

      for (const branch of block.branches) {
        const condition = branch.condition
          ? loweredValue(branch.condition)
          : 'null';
        const roots = branch.compiled.rootNodes;

        lines.push(`    {`);
        lines.push(`      source: ${condition},`);

        if (branch.match !== undefined) {
          lines.push(`      match: ${branch.match},`);
        }

        lines.push(`      factory: () => {`);
        lines.push(indent(branch.compiled.createBody, 8));
        lines.push(...emitBodyContent(branch.compiled, 8));
        lines.push(
          ...bodyInstanceLines(branch.compiled, 8, roots),
        );
        lines.push(`      },`);
        lines.push(`    },`);
      }

      lines.push(`  ], table.scheduler);`);
    } else {
      const compiled = block.compiled;
      const roots = compiled.rootNodes;

      lines.push(`  const ${variable} = server ? undefined : ɵcreateSxKeyedBlock(`);
      lines.push(`    ${anchor},`);
      lines.push(`    ${loweredValue(block.source)},`);
      lines.push(`    {`);
      const contextObject = contextLocals(block.item, block.aliases);

      lines.push(`      create(${block.item}, index, count) {`);
      lines.push(`        let currentContext = { ${contextObject} };`);
      lines.push(indent(compiled.createBody, 8));
      lines.push(...emitBodyContent(compiled, 8, 'currentContext'));
      const rootRange = rootsReference(roots, lines, '        ');
      lines.push(`        return ɵcreateSxCompiledBlock(`);
      lines.push(`          ${rootRange.first},`);
      lines.push(`          ${rootRange.last},`);
      lines.push(`          (context) => {`);
      lines.push(`            currentContext = context;`);
      lines.push(indent(compiled.updateBody, 12));
      lines.push(...blockContextRefreshLines(compiled, 12));
      lines.push(...nestedRefreshLines(compiled, 12));
      lines.push(`          },`);
      lines.push(`          currentContext,`);

      if (compiled.bindings.length > 0 || compiled.nested.length > 0) {
        lines.push(`          () => {`);
        lines.push(...compiledInstanceDestroyLines(compiled, '            '));
        lines.push(`          },`);
      }

      lines.push(`        );`);
      lines.push(`      },`);
      lines.push(`      update(instance, ${block.item}, index, count) {`);
      lines.push(`        instance.update({ ${contextObject} });`);
      lines.push(`      },`);
      lines.push(`    },`);
      lines.push(`    ${block.trackBy},`);

      if (block.empty) {
        const emptyRoots = block.empty.rootNodes;
        lines.push(`    () => {`);
        lines.push(indent(block.empty.createBody, 6));
        lines.push(...emitBodyContent(block.empty, 6));
        lines.push(
          ...compiledBodyInstanceLines(block.empty, 6, emptyRoots, '{}'),
        );
        lines.push(`    },`);
      } else {
        lines.push(`    undefined,`);
      }
      lines.push(`    table.scheduler,`);
      lines.push(`  );`);
    }

    teardown.push({ block: variable, anchor, marker });
  });

  return { lines, teardown };
}

/**
 * The listener body for one event binding: modifier guards, then the authored
 * method call with `$event` bound to the DOM event.
 */
function eventHandler(entry: SxBindingPlanEntry): string {
  const call = entry.handler ??
    `ctx.${entry.source.replace(/^this\./, '').replace(/\$event\b/g, 'event')}`;

  return eventHandlerBody(call, entry.modifiers);
}

/** The listener arrow for a handler call, with modifier guards up front. */
function eventHandlerBody(
  call: string,
  modifiers: readonly string[] | undefined,
): string {
  const guards: string[] = [];

  // Source order is significant: (click.prevent.self) prevents the default
  // even for descendants, while (click.self.prevent) does not.
  for (const modifier of modifiers ?? []) {
    if (modifier === 'self') {
      guards.push('if (event.target !== event.currentTarget) return;');
    } else if (modifier === 'prevent') {
      guards.push('event.preventDefault();');
    } else if (modifier === 'stop') {
      guards.push('event.stopPropagation();');
    }
    const key = KEY_MODIFIER_KEYS[modifier];
    if (key) guards.push(`if (event.key !== ${JSON.stringify(key)}) return;`);
    const held = HELD_KEY_MODIFIERS[modifier];
    if (held) guards.push(`if (!event.${held}) return;`);
  }

  // The parameter is omitted when nothing reads it: generated components are
  // compiled with `noUnusedParameters`.
  const parameter = guards.length > 0 || /(^|[^\w$])event\b/.test(call)
    ? '(event)'
    : '()';

  return `${parameter} => { ${guards.join(' ')}${guards.length > 0 ? ' ' : ''}${call}; }`;
}

/** `addEventListener` options implied by the binding's modifiers. */
function eventOptions(entry: SxBindingPlanEntry): string {
  const modifiers = entry.modifiers ?? [];
  const options: string[] = [];

  if (modifiers.includes('once')) {
    options.push('once: true');
  }

  if (modifiers.includes('capture')) {
    options.push('capture: true');
  }

  return options.length > 0 ? `{ ${options.join(', ')} }` : 'undefined';
}

/**
 * Emits the per-block binding table. Each generated factory is its own
 * function scope, so the table variable is always named `blockTable`.
 */
function blockBindingLines(
  compiled: SxCompiledBlockBody,
  spaces: number,
): readonly string[] {
  if (compiled.bindings.length === 0) {
    return [];
  }

  const pad = ' '.repeat(spaces);

  return [
    `${pad}const blockTable = createBindingTable(${compiled.bindings.length}, table.scheduler);`,
    ...compiled.bindings.map((binding, slot) => {
      if (binding.kind === 'event') {
        return (
          `${pad}ɵsxListener(blockTable, ${slot}, ${binding.node}, ${jsStringLiteral(binding.name)}, ` +
          `${eventHandlerBody(binding.handler, binding.modifiers)}, undefined, server);`
        );
      }

      const expression = binding.contextual ? binding.source : rewriteSxTextExpression(binding.source);
      const reader = viewReads(expression, binding.dependencies);
      if (binding.kind !== 'text') {
        const helper = {
          property: 'ɵsxProperty', attribute: 'ɵsxAttribute',
          class: 'ɵsxClass', style: 'ɵsxStyle',
        }[binding.kind];
        return binding.dependencies
          ? `${pad}${helper}Expression(blockTable, ${slot}, ${binding.node}, ${jsStringLiteral(binding.name)}, ${sources(binding.dependencies)}, () => ${reader});`
          : `${pad}${helper}(blockTable, ${slot}, ${binding.node}, ${jsStringLiteral(binding.name)}, ctx.${binding.source});`;
      }

      // Block bodies build their own DOM, so the binding targets the text
      // node directly instead of Angular's rendered interpolation node.
      return binding.dependencies
        ? `${pad}ɵsxTextExpression(blockTable, ${slot}, ${binding.node}, ${sources(binding.dependencies)}, () => ${reader});`
        : `${pad}ɵsxText(blockTable, ${slot}, ${binding.node}, ctx.${binding.source});`;
    }),
  ];
}

/**
 * Keyed identity can remain stable while the row object, index, or a parent
 * loop context changes. A mixed expression must refresh against that new
 * context even when none of its Streamix dependencies emitted.
 */
function blockContextRefreshLines(
  body: SxCompiledBlockBody,
  spaces: number,
): readonly string[] {
  const pad = ' '.repeat(spaces);
  return body.bindings.flatMap((binding, slot) =>
    binding.kind !== 'event' && binding.contextual
      ? [`${pad}blockTable.refreshExpression(${slot});`] : [],
  );
}

/**
 * Emits the construction code of one nested block. `context` names the loop
 * context variable in scope, if any: a nested block whose condition or
 * collection reads locals evaluates against it and is refreshed by the
 * enclosing update.
 */
function emitNestedBlock(
  nested: SxCompiledNestedBlock,
  spaces: number,
  context?: string,
): readonly string[] {
  const pad = ' '.repeat(spaces);
  const lines: string[] = [];

  if (nested.kind === 'conditional') {
    lines.push(
      `${pad}const ${nested.variable} = ɵcreateSxConditionalBlock(${nested.anchor}, [`,
    );

    for (const branch of nested.branches) {
      lines.push(`${pad}  {`);
      lines.push(`${pad}    source: ${nestedValue(branch.condition)},`);

      if (branch.match !== undefined) {
        lines.push(`${pad}    match: ${branch.match},`);
      }

      const roots = branch.body.rootNodes;

      lines.push(`${pad}    factory: () => {`);
      lines.push(indent(branch.body.createBody, spaces + 6));
      lines.push(...emitBodyContent(branch.body, spaces + 6, context));
      // A conditional nested in a collection closes over `currentContext`.
      // Return a compiled instance so an item replacement writes local text
      // before the conditional is refreshed again.
      lines.push(...compiledBodyInstanceLines(
        branch.body,
        spaces + 6,
        roots,
        context,
      ));
      lines.push(`${pad}    },`);
      lines.push(`${pad}  },`);
    }

    lines.push(`${pad}], table.scheduler);`);
    return lines;
  }

  const innerPad = spaces + 6;
  const roots = nested.body.rootNodes;

  // The row's `let currentContext` shadows the enclosing variable for its
  // whole body, so the spread in its own initializer cannot read the enclosing
  // context by name. Capture it under a per-block name before the block.
  const parentContext = context ? `${nested.variable}Parent` : undefined;
  if (parentContext) {
    lines.push(`${pad}const ${parentContext} = () => ${context};`);
  }

  lines.push(`${pad}const ${nested.variable} = ɵcreateSxKeyedBlock(`);
  lines.push(`${pad}  ${nested.anchor},`);
  // A loop-local collection read types as `unknown`; the keyed block source
  // contract only needs an Iterable at runtime.
  lines.push(`${pad}  ${nested.source?.kind === 'local'
    ? loweredValue(nested.source, 'Iterable<unknown>')
    : nestedValue(nested.source)},`);
  lines.push(`${pad}  {`);
  lines.push(`${pad}    create(${nested.item}, index, count) {`);
  lines.push(
    `${pad}      ${nestedContextDeclaration(nested, parentContext && `${parentContext}()`)}`,
  );
  lines.push(indent(nested.body.createBody, innerPad));
  lines.push(...emitBodyContent(nested.body, innerPad, 'currentContext'));
  const rootRange = rootsReference(roots, lines, `${pad}      `);
  lines.push(`${pad}      return ɵcreateSxCompiledBlock(`);
  lines.push(`${pad}        ${rootRange.first},`);
  lines.push(`${pad}        ${rootRange.last},`);
  lines.push(`${pad}        (context) => {`);
  lines.push(`${pad}          currentContext = context;`);
  lines.push(indent(nested.body.updateBody, innerPad + 2));
  lines.push(...blockContextRefreshLines(nested.body, innerPad + 2));
  lines.push(...nestedRefreshLines(nested.body, innerPad + 2));
  lines.push(`${pad}        },`);
  lines.push(`${pad}        currentContext,`);

  if (nested.body.bindings.length > 0 || nested.body.nested.length > 0) {
    lines.push(`${pad}        () => {`);
    lines.push(...compiledInstanceDestroyLines(nested.body, `${pad}          `));
    lines.push(`${pad}        },`);
  }

  lines.push(`${pad}      );`);
  lines.push(`${pad}    },`);
  lines.push(`${pad}    update(instance, ${nested.item}, index, count) {`);
  lines.push(
    `${pad}      instance.update({ ${parentContext ? `...${parentContext}(), ` : ''}${contextLocals(nested.item, nested.aliases)} });`,
  );
  lines.push(`${pad}    },`);
  lines.push(`${pad}  },`);
  lines.push(`${pad}  ${nestedTrackBy(nested)},`);

  if (nested.empty) {
    const emptyRoots = nested.empty.rootNodes;
    lines.push(`${pad}  () => {`);
    lines.push(indent(nested.empty.createBody, innerPad));
    lines.push(...emitBodyContent(nested.empty, innerPad, context));
    lines.push(
      ...compiledBodyInstanceLines(nested.empty, innerPad, emptyRoots, context ?? '{}'),
    );
    lines.push(`${pad}  },`);
  } else {
    lines.push(`${pad}  undefined,`);
  }
  lines.push(`${pad}  table.scheduler,`);
  lines.push(`${pad});`);
  return lines;
}

/** Loop-context entries shared by every compiled collection body. */
function contextLocals(
  item: string,
  aliases: readonly { name: string; value: string }[] = [],
): string {
  const locals = [
    item,
    'index',
    '$index: index',
    'count',
    '$count: count',
    'first: index === 0',
    '$first: index === 0',
    'last: index === count - 1',
    '$last: index === count - 1',
    'even: index % 2 === 0',
    '$even: index % 2 === 0',
    'odd: index % 2 === 1',
    '$odd: index % 2 === 1',
  ];

  const emitted = new Set(locals.map(local => local.split(':')[0]));
  for (const alias of aliases) {
    const value = loopContextValue(alias.value);
    if (value && !emitted.has(alias.name)) {
      emitted.add(alias.name);
      locals.push(`${alias.name}: ${value}`);
    }
  }

  return locals.join(', ');
}

function loopContextValue(value: string): string | undefined {
  switch (value) {
    case '$index': return 'index';
    case '$count': return 'count';
    case '$first': return 'index === 0';
    case '$last': return 'index === count - 1';
    case '$even': return 'index % 2 === 0';
    case '$odd': return 'index % 2 === 1';
    default: return undefined;
  }
}

/** The loop context of a nested collection, extending the enclosing one. */
function nestedContextDeclaration(
  nested: Extract<SxCompiledNestedBlock, { kind: 'collection' }>,
  context?: string,
): string {
  const locals = contextLocals(nested.item, nested.aliases);

  return context
    ? `let currentContext = { ...${context}, ${locals} };`
    : `let currentContext = { ${locals} };`;
}

function nestedRefreshLines(
  body: SxCompiledBlockBody,
  spaces: number,
): readonly string[] {
  const pad = ' '.repeat(spaces);

  return body.nested.map(
    nested => `${pad}${nested.variable}.refresh();`,
  );
}

function nestedTrackBy(
  nested: Extract<SxCompiledNestedBlock, { kind: 'collection' }>,
): string {
  const text = nested.trackBy.trim();
  // The collection source arrives through `ctx: any`, so the inferred item
  // type is unknown; the generated lambda annotates its parameters instead.
  const parameters = `(_index: any, ${nested.item}: any)`;

  if (text === nested.item) {
    return `${parameters} => ${nested.item}`;
  }

  return text === '_index'
    ? '(_index: any) => _index'
    : `${parameters} => ${text}`;
}

/** The nested blocks and binding table of one body. */
function emitBodyContent(
  body: SxCompiledBlockBody,
  spaces: number,
  context?: string,
): readonly string[] {
  const lines: string[] = [];

  for (const nested of body.nested) {
    lines.push(...emitNestedBlock(nested, spaces, context));
  }

  lines.push(...blockBindingLines(body, spaces));
  return lines;
}

/**
 * The destroy body of a compiled block instance: its binding table (declared
 * only when the body has direct bindings) and every nested block. Keyed rows
 * destroy their compiled instance on removal, so a body that owns nested
 * blocks must release them even with no direct bindings — a skipped nested
 * block keeps subscribing to its sources and rendering into detached DOM.
 */
function compiledInstanceDestroyLines(
  body: SxCompiledBlockBody,
  pad: string,
): readonly string[] {
  const lines: string[] = [];
  const cleanup: string[] = [];

  if (body.bindings.length > 0) {
    cleanup.push('blockTable');
  }

  for (const nested of body.nested) {
    cleanup.push(nested.variable);
  }

  if (cleanup.length > 0) {
    lines.push(`${pad}return ɵdestroySxResources(`);
    for (const name of cleanup) lines.push(`${pad}  () => { return ${name}.destroy(); },`);
    lines.push(`${pad});`);
  }
  return lines;
}

/**
 * The `{ first, last, destroy }` instance a factory returns.
 *
 * A body with several roots collects them in an array: the runtime only needs
 * the range ends, and referencing every root keeps intermediate text nodes
 * from tripping `noUnusedLocals`.
 */
function bodyInstanceLines(
  body: SxCompiledBlockBody,
  spaces: number,
  roots: readonly string[],
): readonly string[] {
  const pad = ' '.repeat(spaces);
  const lines: string[] = [];
  const { first, last } = rootsReference(roots, lines, pad);

  lines.push(`${pad}return {`);
  lines.push(`${pad}  first: ${first},`);
  lines.push(`${pad}  last: ${last},`);
  lines.push(`${pad}  destroy() {`);
  lines.push(...compiledInstanceDestroyLines(body, `${pad}    `));
  lines.push(`${pad}  },`);
  lines.push(`${pad}};`);
  return lines;
}

/**
 * Like `bodyInstanceLines`, but preserves a loop-local update callback for a
 * nested conditional branch. Without this wrapper, branch-local text was
 * created empty and only the branch selection refreshed on collection edits.
 */
function compiledBodyInstanceLines(
  body: SxCompiledBlockBody,
  spaces: number,
  roots: readonly string[],
  context?: string,
): readonly string[] {
  if (!context || (!body.updateBody && body.nested.length === 0)) {
    return bodyInstanceLines(body, spaces, roots);
  }

  const pad = ' '.repeat(spaces);
  const lines: string[] = [];
  const range = rootsReference(roots, lines, pad);
  lines.push(`${pad}return ɵcreateSxCompiledBlock(`);
  lines.push(`${pad}  ${range.first},`);
  lines.push(`${pad}  ${range.last},`);
  lines.push(`${pad}  () => {`);
  lines.push(indent(body.updateBody, spaces + 4));
  lines.push(...blockContextRefreshLines(body, spaces + 4));
  lines.push(...nestedRefreshLines(body, spaces + 4));
  lines.push(`${pad}  },`);
  lines.push(`${pad}  ${context},`);
  if (body.bindings.length > 0 || body.nested.length > 0) {
    lines.push(`${pad}  () => {`);
    lines.push(...compiledInstanceDestroyLines(body, `${pad}    `));
    lines.push(`${pad}  },`);
  }
  lines.push(`${pad});`);
  return lines;
}

/**
 * Returns the range-end expressions for a body's roots, emitting a roots array
 * when the range has more than one node.
 */
function rootsReference(
  roots: readonly string[],
  lines: string[],
  pad: string,
): { first: string; last: string } {
  if (roots.length <= 1) {
    const node = roots[0];

    // Empty bodies — top-level or nested — are anchored by the block
    // compiler, so an empty roots array here would render an invalid range;
    // refuse it loudly instead of emitting undefined.
    if (node === undefined) {
      throw new Error(
        'sx compiled block body has no root nodes. ' +
        'An empty block body must be anchored by the block compiler.',
      );
    }

    return { first: node, last: node };
  }

  const array = `${roots[0]}Roots`;
  lines.push(`${pad}const ${array} = [${roots.join(', ')}];`);

  return {
    first: `${array}[0]`,
    last: `${array}[${array}.length - 1]`,
  };
}

/** Emits a nested condition/collection value. */
function nestedValue(value: SxCompiledValue | null): string {
  return value === null ? 'null' : loweredValue(value);
}
