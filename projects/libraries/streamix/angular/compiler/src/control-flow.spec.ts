import {
  transformAngularComponentTemplate,
} from './build-transform';

describe('standard Angular atom templates', () => {
  const resolveReactiveSource = (path: string) => ({
    count: 'count',
    total: 'total',
    items: 'items',
    more: 'more',
    // Also a loop alias in the shadowing tests below.
    item: 'item',
    'model.ready': "model.get('ready')",
    'model.message': "model.get('message')",
    'model.items': "model.get('items')",
    'model.status': "model.get('status')",
    'model.total': "model.get('total')",
  } as Record<string, string>)[path];

  it('compiles standard static Angular bindings', () => {
    const result = transformAngularComponentTemplate(
      '<button [disabled]="count">{{ count }}</button>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toContain('[disabled]="__streamixViewSource.ready([count]) ? (__streamixViewSource.read(count)) : undefined"');
    expect(result.template).toContain('{{ __streamixViewSource.ready([count]) ? (__streamixViewSource.read(count)) : undefined }}');
    expect(result.setup).toContain('ɵsxProperty');
    expect(result.setup).toContain('ɵsxTextNode');
  });

  it('keeps component sources and authored aliases distinct inside a nested @for', () => {
    const result = transformAngularComponentTemplate(
      '@for (item of items; track item) { @for (child of more; track child; let rowCount = $count) { <p>{{ count.value }} / {{ rowCount }}</p> } }',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ctx.count');
    expect(result.setup).not.toContain('ɵsxReadLocal(currentContext, "count.value")');
    expect(result.setup).toContain('rowCount');
  });

  it('resolves component event arguments inside @if against the component context', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > 0) { <button (click)="save(plainProp)">Save</button> }',
      'inline.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );

    expect(result.setup).toContain('ctx.save(ctx.plainProp)');
    expect(result.setup).not.toContain('ɵsxReadLocal(currentContext, "plainProp")');
  });

  it('compiles lowered compound writes inside @if with balanced arguments', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > 0) { <button (click)="count = count + 1">Add</button> }',
      'inline.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );

    expect(result.setup).toContain('ɵsxListener');
    expect(result.setup).toContain('ctx.count.set(ctx.count.value + 1)');
    expect(result.setup).not.toContain('currentContext');
  });

  it('lowers a pure @if/@else block to a direct-DOM conditional block', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) { <p class="msg">{{ model.message }}</p> } @else { <p>waiting</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain("ctx.model.get('ready')");
    expect(result.setup).toContain(
      "ɵsxText(blockTable, 0, text1, ctx.model.get('message'))",
    );
    expect(result.sourceReferenceFields).toContain('model');
  });

  it('lowers classic *ngIf and *ngFor on a single element', () => {
    const result = transformAngularComponentTemplate(`
      <p *ngIf="model.ready">{{ model.message }}</p>
      <li *ngFor="let item of model.items; trackBy: trackRow">{{ item.name }}</li>
    `, 'inline.html', { resolveReactiveSource });

    expect(result.template).toBe(
      '\n      <span data-sx-block="0"></span>\n      <span data-sx-block="1"></span>\n    ',
    );
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    expect(result.setup).toContain("ctx.model.get('ready')");
    expect(result.setup).toContain("ctx.model.get('items')");
    expect(result.setup).toContain('ctx.trackRow(_index, item)');
  });

  it('lets Angular resolve a plain component field inside *ngFor', () => {
    const result = transformAngularComponentTemplate(
      '<li *ngFor="let item of model.items">{{ heading.name }} {{ item.name }}</li>',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.structuralBlockCount).toBe(0);
    expect(result.template).toContain("*ngFor=\"let item of this.__streamixRead(0, this.model.get('items'))\"");
    expect(result.template).toContain('{{ heading.name }} {{ item.name }}');
  });

  it('lowers legacy loop aliases from the row context', () => {
    const result = transformAngularComponentTemplate(
      '<li *ngFor="let item of model.items; index as row; let start = first">{{ row }} {{ start }} {{ item.name }}</li>',
      'inline.html', { resolveReactiveSource },
    );
    expect(result.setup).toContain('row: index');
    expect(result.setup).toContain('start: index === 0');
    expect(result.setup).toContain('ɵsxReadLocal(currentContext, "row")');
  });

  it('lets a loop alias shadow a component source of the same name', () => {
    const result = transformAngularComponentTemplate(
      '<li *ngFor="let item of items">{{ item.name }}</li>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ɵsxReadLocal(currentContext, "item.name")');
    expect(result.setup).not.toContain('item.value.name');
  });

  it('keeps source API members raw and value methods reactive', () => {
    const api = transformAngularComponentTemplate(
      '<button (click)="count.set(1)">{{ count.safeValue }} {{ count.hasValue }} {{ count.peek() }} {{ count.valueOr(0) }}</button>',
      'inline.html',
      { resolveReactiveSource },
    );
    // The native event is installed directly, calling the atom API as authored.
    expect(api.setup).toContain('count.set(1)');
    expect(api.setup).not.toContain('count.value.set');
    expect(api.template).toContain('count.safeValue');
    expect(api.template).toContain('count.hasValue');
    expect(api.template).toContain('count.peek()');
    expect(api.template).toContain('count.valueOr(0)');
    expect(api.template).not.toContain('count.value.safeValue');
    expect(api.bindingCount).toBe(1);

    const valueMethod = transformAngularComponentTemplate(
      '<p>{{ items.length }}</p>',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(valueMethod.template).toContain('__streamixViewSource.read(items).length');
    expect(valueMethod.template).not.toContain('items.value.value');
  });

  it('compiles known object value fields that share names with source APIs', () => {
    const result = transformAngularComponentTemplate(
      '<p>{{ form.error }} {{ form["previous"] }}</p>',
      'inline.html', {
        resolveReactiveSource: Object.assign((path: string) => path === 'form' ? path : undefined, {
          hasValueMember: (path: string, name: string) => path === 'form' && ['error', 'previous'].includes(name),
        }),
      },
    );
    expect(result.bindingCount).toBe(1);
    expect(result.template).toContain('__streamixViewSource.read(form).error');
    expect(result.template).toContain('__streamixViewSource.read(form)["previous"]');
  });

  it('lowers a pure @switch block with literal cases and a default', () => {
    const result = transformAngularComponentTemplate(
      `@switch (model.status) { @case ('ready') { <p>ready</p> } @case ('waiting') { <p>waiting</p> } @default { <p>unknown</p> } }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain("source: ctx.model.get('status')");
    expect(result.setup).toContain("match: 'ready'");
    expect(result.setup).toContain("match: 'waiting'");
    // `@default` is the null-source branch and must come last.
    const defaultIndex = result.setup.indexOf('source: null');
    expect(defaultIndex).toBeGreaterThan(result.setup.indexOf("match: 'waiting'"));
  });

  it('keeps non-literal @case values on the Angular path', () => {
    const result = transformAngularComponentTemplate(
      `@switch (model.status) { @case (model.message) { <p>a</p> } }`,
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.structuralBlockCount).toBe(0);
    expect(result.template).toContain("@switch (this.__streamixRead(0, this.model.get('status')))");
    expect(result.template).toContain("@case (this.__streamixRead(1, this.model.get('message')))");
  });

  it('tracks atom reads inside blocks containing Angular components', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) { <app-item [label]="model.message"></app-item> }`,
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.structuralBlockCount).toBe(0);
    expect(result.template).toContain("@if (this.__streamixRead(0, this.model.get('ready')))");
    expect(result.template).toContain("[label]=\"this.__streamixRead(1, this.model.get('message'))\"");
  });

  it('does not reinterpret atom-like static text in a structural block', () => {
    const result = transformAngularComponentTemplate(
      '@if (model.ready) { <p title="model.message">{{ model.message }}</p> }',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('setAttribute("title", "model.message")');
    expect(result.setup).toContain(
      "ɵsxText(blockTable, 0, text1, ctx.model.get('message'))",
    );
  });

  it('lowers a pure @for/@empty block to a direct-DOM keyed block', () => {
    const result = transformAngularComponentTemplate(
      `@for (item of model.items; track item.id) { <li class="row">{{ item.name }}</li> } @empty { <li>none</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    expect(result.setup).toContain("ctx.model.get('items')");
    expect(result.setup).toContain('(_index: any, item: any) => item.id');
    expect(result.setup).toContain(
      'ɵsxString(ɵsxReadLocal(currentContext, "item.name"))',
    );
    expect(result.setup).toContain('instance.update({ item, index,');
  });

  it('qualifies bare nested track method names with the component receiver', () => {
    const result = transformAngularComponentTemplate(
      `@for (batch of model.items; track batch.id) { <ul>@for (item of batch.entries; track trackById(item)) { <li>{{ item }}</li> }</ul> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    // The nested lambda lives in the module-level setup, where a bare
    // `trackById` is a "Cannot find name" build failure. Angular evaluates
    // track expressions with the component as implicit receiver.
    expect(result.setup).toContain('(_index: any, item: any) => ctx.trackById(item)');
  });

  it('qualifies component members inside nested track expressions, not loop reads', () => {
    const result = transformAngularComponentTemplate(
      `@for (batch of model.items; track batch.id) { <ul>@for (item of batch.entries; track item.id + versionOffset(item)) { <li>{{ item }}</li> }</ul> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain(
      '(_index: any, item: any) => item.id + ctx.versionOffset(item)',
    );
  });

  it('keeps the $index track form mapped to the lambda parameter', () => {
    const result = transformAngularComponentTemplate(
      `@for (batch of model.items; track batch.id) { <ul>@for (item of batch.entries; track $index) { <li>{{ item }}</li> }</ul> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    // Nested keyed block: the trackBy optimization recognizes the bare
    // parameter form and emits a lambda without the item parameter.
    expect(result.setup).toContain('(_index: any) => _index');
  });

  it('qualifies enclosing locals, object values, and template substitutions in nested track keys', () => {
    const result = transformAngularComponentTemplate(
      '@for (batch of model.items; track batch.id) { @for (item of batch.entries; track key({ type: typeof item, label: `x${batch.id}` })) { <li>{{ item }}</li> } }',
      'inline.html', { resolveReactiveSource },
    );
    expect(result.setup).toContain('ctx.key({ type: typeof item, label: `x${currentContext.batch.id}` })');
  });

  it('preserves nested template literals in a loop-local condition', () => {
    const result = transformAngularComponentTemplate(
      '@for (item of items; track item.id) { @if (`outer ${`inner literalWords ${item.name}`}` === item.label) { <p>yes</p> } }',
      'inline.html', { resolveReactiveSource },
    );
    expect(result.setup).toContain('`outer ${`inner literalWords ${ɵsxReadLocal(currentContext, "item.name")}`}`');
  });

  it('gives bare loop item reads and event arguments priority over component sources', () => {
    const result = transformAngularComponentTemplate(
      '@for (item of model.items; track item.id) { <button (click)="pick(item)">{{ item }}</button> }',
      'inline.html',
      { resolveReactiveSource: name => name === 'item' ? 'item' : resolveReactiveSource(name) },
    );
    expect(result.setup).toContain('ctx.pick(ɵsxReadLocal(currentContext, "item"))');
    expect(result.setup).not.toContain('ctx.item.value');
  });

  it('lowers a @for body that reads the full loop context', () => {
    const result = transformAngularComponentTemplate(
      `@for (item of model.items; track item.id) { <li>{{ $index }}/{{ $count }}: {{ item.name }}</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    expect(result.setup).toContain('count: count');
    expect(result.setup).toContain('$count: count');
    expect(result.setup).toContain('$last: index === count - 1');
    expect(result.setup).toContain(
      'ɵsxString(ɵsxReadLocal(currentContext, "$count"))',
    );
  });

  it('lowers a nested @for whose row context extends the enclosing one', () => {
    const result = transformAngularComponentTemplate(
      `@for (batch of model.items; track batch.id) { <ul>@for (item of batch.entries; track $index) { <li>{{ item }}</li> }</ul> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    // The row context is initialized from a captured enclosing context, never
    // from its own shadowing declaration.
    expect(result.setup).toContain('Parent = () => currentContext;');
    expect(result.setup).not.toContain(
      'let currentContext = { ...currentContext',
    );
    // A loop-local collection read types as `unknown`; the keyed block source
    // casts it to the Iterable contract.
    expect(result.setup).toContain('as Iterable<unknown>');
  });

  it('destroys nested blocks in the keyed-row destroy callback', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { <li>@if (row.done) { <s>{{ row.name }}</s> }</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    // The row body has no direct bindings, so the destroy callback exists
    // only for its nested block: without it, removing a row leaves the
    // nested conditional subscribed to its sources.
    expect(result.setup).toContain('block2.destroy();');
  });

  it('destroys the nested blocks of a keyed row that also has direct bindings', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { <li>{{ model.status }}@if (row.done) { <s>{{ row.name }}</s> }</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    const tableDestroy = result.setup.indexOf('blockTable.destroy();');
    const nestedDestroy = result.setup.indexOf('block3.destroy();');

    expect(tableDestroy).toBeGreaterThan(-1);
    expect(nestedDestroy).toBeGreaterThan(-1);
    // Both destroys belong to the same compiled-instance callback, so a row
    // removal releases the binding table and the nested block together.
    expect(tableDestroy).toBeLessThan(nestedDestroy);
  });

  it('anchors a nested empty branch instead of emitting an undefined range', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { <li>@if (row.done) {}</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain('createComment("sx:empty")');
    expect(result.setup).not.toContain('undefined as unknown as Node');
  });

  it('anchors a nested empty @empty body instead of emitting an undefined range', () => {
    const result = transformAngularComponentTemplate(
      `@for (batch of model.items; track batch.id) { <li>@for (item of batch.entries; track $index) { <b>{{ item }}</b> } @empty {}</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    expect(result.setup).toContain('createComment("sx:empty")');
    expect(result.setup).not.toContain('undefined as unknown as Node');
  });

  it('emits live parent context for reused nested rows and contextual empty branches', () => {
    const result = transformAngularComponentTemplate(
      `@for (group of model.items; track group.id) {
        <ul>@for (tag of group.tags; track tag.id) {
          <li>{{ group.name }}: {{ tag.name }}</li>
        } @empty { <li>{{ group.name }} none</li> }</ul>
      } @empty { <p>{{ model.message }}</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.setup).toMatch(/const block\d+Parent = \(\) => currentContext/);
    expect(result.setup).toMatch(/instance\.update\(\{ \.\.\.block\d+Parent\(\), tag,/);
    expect(result.setup.match(/ReadLocal\(currentContext, "group.name"\)/g)?.length).toBe(2);
    expect(result.setup).toContain("ctx.model.get('message')");
  });

  it('lowers a top-level empty branch through a stable anchor', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) {} @else { <p>waiting</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain('createComment("sx:empty")');
    expect(result.setup).not.toContain('undefined as unknown as Node');
  });

  it('lowers an all-empty top-level conditional', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) {}`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain('createComment("sx:empty")');
  });

  it('lowers an empty top-level @for body and @empty through stable anchors', () => {
    const result = transformAngularComponentTemplate(
      `@for (item of model.items; track item.id) {} @empty {}`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    expect(result.setup).toContain('createComment("sx:empty")');
    expect(result.setup).not.toContain('undefined as unknown as Node');
  });

  it('resolves every marker before replacing any of them', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) { <p>a</p> } @if (model.message) { <p>b</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    const marker0 = result.setup.indexOf('const marker0');
    const marker1 = result.setup.indexOf('const marker1');
    const anchor0 = result.setup.indexOf('const anchor0');

    expect(marker0).toBeGreaterThan(-1);
    expect(marker1).toBeGreaterThan(-1);
    // Replacing a marker removes an element, so all paths must be resolved
    // before the first replacement happens.
    expect(marker1).toBeLessThan(anchor0);
    expect(result.setup).toContain('ɵsxRestoreBlockMarker(anchor0, marker0)');
  });

  it('rejects the removed Streamix structural directive', () => {
    expect(() => transformAngularComponentTemplate(
      '<span *sx="count as value">{{ value }}</span>',
    )).toThrowError(/legacy Streamix structural directive/i);
  });

  it('compiles a compound @if condition over one source', () => {
    const result = transformAngularComponentTemplate(
      `@if (count > 3) { <p>big</p> } @else { <p>small</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('source: { sources: [ctx.count]');
    expect(result.setup).toContain('read: () => ɵsxViewSource.read(ctx.count) > 3');
    expect(result.setup).toContain('source: null');
  });

  it('compiles an @else if chain over several sources', () => {
    const result = transformAngularComponentTemplate(
      `@if (count > total) { <p>a</p> } @else if (count + total > 10) { <p>b</p> } @else { <p>c</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('source: { sources: [ctx.count, ctx.total]');
    expect(result.setup).toContain(
      'read: () => ɵsxViewSource.read(ctx.count) + ɵsxViewSource.read(ctx.total) > 10',
    );
  });

  it('compiles a @switch over an expression with literal cases', () => {
    const result = transformAngularComponentTemplate(
      `@switch (count + total) { @case (5) { <p>five</p> } @default { <p>other</p> } }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('sources: [ctx.count, ctx.total]');
    expect(result.setup).toContain('match: 5');
  });

  it('compiles a @for collection expression over several sources', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of items.concat(more); track row.id) { <li>{{ row.name }}</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('sources: [ctx.items, ctx.more]');
    expect(result.setup).toContain(
      'read: () => ɵsxViewSource.read(ctx.items).concat(ɵsxViewSource.read(ctx.more))',
    );
  });

  it('compiles a compound native class binding', () => {
    const result = transformAngularComponentTemplate(
      '<span [class.active]="count > 3"></span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toContain('[class.active]="__streamixViewSource.ready([count]) ? (__streamixViewSource.read(count) > 3) : undefined"');
    expect(result.setup).toContain(
      'ɵsxClassExpression(table, 0, node0, "active", [ctx.count], () => ɵsxViewSource.read(ctx.count) > 3)',
    );
  });

  it('uses parsed input names and values for unquoted and indexed bindings', () => {
    const result = transformAngularComponentTemplate(
      '<span [class.active]=count [style.width]="widths[0]" [style.height.px]="nativeHeight" [title]="count &amp;&amp; widths[0]"></span>',
      'inline.html',
      { resolveReactiveSource: path => ['count', 'widths'].includes(path) ? path : undefined },
    );

    expect(result.setup).toContain('ɵsxClass(table, 0, node0, "active", ctx.count');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.widths)[0]');
    expect(result.template).toContain('[style.height.px]="nativeHeight"');
    expect(result.template).toContain('__streamixViewSource.read(count) &amp;&amp; __streamixViewSource.read(widths)[0]');
  });

  it('compiles a compound native attribute binding', () => {
    const result = transformAngularComponentTemplate(
      '<span [attr.aria-label]="count + total"></span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toContain(
      '[attr.aria-label]="__streamixViewSource.ready([count, total]) ? (__streamixViewSource.read(count) + __streamixViewSource.read(total)) : undefined"',
    );
    expect(result.setup).toContain('ɵsxAttributeExpression');
  });

  it('compiles a compound scope expression through the accessor form', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ model.total * 2 }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain(
      'ɵsxTextExpressionNode(table, 0, node0, [ctx.model.get(\'total\')], () => ɵsxViewSource.read(ctx.model.get(\'total\')) * 2)',
    );
  });

  it('compiles a compound expression inside a block body', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) { <p>{{ model.total * 2 }}</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain(
      "ɵsxTextExpression(blockTable, 0, text1, [ctx.model.get('total')], () => ɵsxViewSource.read(ctx.model.get('total')) * 2)",
    );
  });

  it('compiles a nested @if over a loop local inside @for', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { <li>@if (row.done) { <s>{{ row.name }}</s> }</li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('doc.createComment("sx")');
    expect(result.setup).toContain('ɵcreateSxConditionalBlock(anchor1, [');
    expect(result.setup).toContain(
      'read: () => ɵsxReadLocal(currentContext, "row.done")',
    );
    // The enclosing update re-evaluates the nested condition per item.
    expect(result.setup).toMatch(/block\d+\.refresh\(\);/);
  });

  it('compiles a nested @if over reactive sources inside a conditional body', () => {
    const result = transformAngularComponentTemplate(
      `@if (model.ready) { @if (count > 3) { <p>big</p> } }`,
      'inline.html',
      { resolveReactiveSource },
    );

    // The outer block and the nested one both compile to the runtime.
    expect(
      result.setup.match(/ɵcreateSxConditionalBlock\(/g)?.length,
    ).toBe(2);
    expect(result.setup).toContain('sources: [ctx.count]');
    expect(result.setup).toContain('read: () => ɵsxViewSource.read(ctx.count) > 3');
  });

  it('inlines @let declarations into the expressions that read them', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { @let total = row.price * 2; <p>{{ total }}</p> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain(
      'ɵsxString((ɵsxReadLocal(currentContext, "row.price") * 2))',
    );
  });

  it('compiles an event binding inside a collection body over a loop local', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { <li><button (click)="select(row.id)">Pick</button></li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toContain(
      '<span data-sx-block="0"></span>',
    );
    expect(result.setup).toContain(
      'ɵsxListener(blockTable, 0, el1, "click", () => { ctx.select(ɵsxReadLocal(currentContext, "row.id")); }, undefined, server);',
    );
  });

  it('compiles an event binding inside a collection body over a source', () => {
    const result = transformAngularComponentTemplate(
      `@for (row of model.items; track row.id) { <li><button (click)="select(count)">Pick</button></li> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ctx.select(ctx.count.value)');
  });

  it('compiles a nested @for over a loop-local collection', () => {
    const result = transformAngularComponentTemplate(
      `@for (group of model.items; track group.id) { <ul>@for (tag of group.tags; track tag) { <li>{{ tag }}</li> }</ul> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ɵcreateSxKeyedBlock(');
    expect(result.setup).toContain(
      'read: () => (ɵsxReadLocal(currentContext, "group.tags")) as Iterable<unknown>',
    );
    // The nested context extends the enclosing one through a captured parent,
    // so outer locals stay visible without the row declaration shadowing the
    // variable its own initializer reads.
    expect(result.setup).toContain('Parent = () => currentContext;');
    expect(result.setup).toMatch(
      /let currentContext = \{ \.\.\.block\d+Parent\(\), /,
    );
  });
});


describe('compiled loop context aliases', () => {
  it('does not emit the built-in aliases twice', () => {
    const result = transformAngularComponentTemplate(
      '@for (item of items; track item.id) { <p>{{ item.name }}</p> }', 'inline.html',
      { resolveReactiveSource: path => path === 'items' ? 'items' : undefined });
    const contexts = [...result.setup.matchAll(/(?:currentContext = \{|instance\.update\(\{)[^\n]+/g)];
    expect(contexts.length).toBeGreaterThan(0);
    for (const match of contexts) {
      expect((match[0].match(/\$index:/g) ?? []).length).toBeLessThanOrEqual(1);
    }
  });
});
