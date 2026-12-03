import {
  transformAngularComponentTemplate,
} from './build-transform';
import { stripAnyCasts } from './text-expression';

describe('reactive reads that Angular evaluates', () => {
  const resolveReactiveSource = (path: string) => ({
    count: 'count',
    ready: 'ready',
    'model.msg': "model.get('msg')",
    'model.ready': "model.get('ready')",
    'model.items': "model.get('items')",
  } as Record<string, string>)[path];
  it('samples plain state in a native binding when an atom emits', () => {
    const result = transformAngularComponentTemplate('<span [title]="model.msg + suffix"></span>',
      'inline.html', { resolveReactiveSource });
    expect(result.setup).toContain('ctx.suffix');
    expect(result.setup).toContain('ctx.model.get');
  });

  it('samples plain state in interpolation when an atom emits', () => {
    const result = transformAngularComponentTemplate('<span>{{ count * multiplier }}</span>',
      'inline.html', { resolveReactiveSource });
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) * ctx.multiplier');
  });

  it('still compiles an interpolation whose reads are all reactive', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ count * 2 }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ɵsxTextExpressionNode');
  });

  it('leaves an expression that reads no reactive source alone', () => {
    const result = transformAngularComponentTemplate(
      '<span [title]="pageTitle">{{ pageTitle }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toContain('[title]="pageTitle"');
    expect(result.template).toContain('{{ pageTitle }}');
    expect(result.setup).not.toContain('ɵsxProperty');
  });

  it('compiles a compound @if condition whose reads are all reactive', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > 3 && count < 10) { <p>a</p> }',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain('sources: [ctx.count]');
    expect(result.setup).toContain(
      'read: () => ɵsxViewSource.read(ctx.count) > 3 && ɵsxViewSource.read(ctx.count) < 10',
    );
  });

  it('evaluates mixed @if conditions through Angular', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > threshold) { <p>a</p> }',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.structuralBlockCount).toBe(0);
    expect(result.template).toContain('@if (this.__streamixRead(0, this.count) > threshold)');
  });

  it('compiles atom reads in safe attribute interpolation', () => {
    const result = transformAngularComponentTemplate('<span title="{{ count }}"></span>',
      'inline.html', { resolveReactiveSource });
    expect(result.setup).toContain('ɵsxAttributeExpression');
  });

  it('leaves attribute interpolation over plain state to Angular', () => {
    const template = '<span title="{{ plainTitle }}"></span>';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe(template);
  });

  it('keeps a block with attribute interpolation on the Angular path', () => {
    const result = transformAngularComponentTemplate(
      `@if (ready) { <span title="{{ plainTitle }}"></span> }`,
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.template).toBe('@if (this.__streamixRead(0, this.ready)) { <span title="{{ plainTitle }}"></span> }');
  });

  it('compiles attribute interpolation in a compiled block reactively', () => {
    // Interpolated safe-listed attributes now compile inside block bodies, so
    // the block no longer stays Angular-owned: the title binds reactively and
    // updates on every count write.
    const result = transformAngularComponentTemplate(
      `@if (ready) { <span title="{{ count }}"></span> }`,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span data-sx-block="0"></span>');
    expect(result.setup).toContain(
      'ɵsxAttributeExpression(blockTable, 0, el0, "title", [ctx.count], () => (ɵsxViewSource.read(ctx.count)));',
    );
  });

  it('tracks atom reads inside a @defer trigger and body', () => {
    const result = transformAngularComponentTemplate(
      '@defer (when count > 3) { <p>{{ count }}</p> }',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.template).toBe('@defer (when this.__streamixRead(0, this.count) > 3) { <p>{{ this.__streamixRead(0, this.count) }}</p> }');
  });

  it('tracks atom reads in a root @let declaration', () => {
    const result = transformAngularComponentTemplate(
      '@let total = count * 2; <p>{{ total }}</p>',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.template).toBe('@let total = this.__streamixRead(0, this.count) * 2; <p>{{ total }}</p>');
  });

  for (const [kind, template, path] of [
    ['interpolation inside @if', '@if (plain) { <p>{{ count.value }}</p> }', 'count.value'],
    ['top-level @let', '@let total = this.count.value * 2; <p>{{ total }}</p>', 'count.value'],
    ['nested @let', '@if (plain) { @let total = count.value; <p>{{ total }}</p> }', 'count.value'],
    ['@defer trigger', '@defer (when this.count.value > 3) { <p>lazy</p> }', 'count.value'],
    ['@switch condition', '@switch (count.value) { @case (plain) { <p>yes</p> } }', 'count.value'],
    ['@case condition', '@switch (plain) { @case (this.model.items?.value.length) { <p>yes</p> } }',
      'model.items.value.length'],
  ] as const) {
    it(`tracks an explicit value read in ${kind}`, () => {
      const result = transformAngularComponentTemplate(template, 'inline.html', { resolveReactiveSource });
      const field = path.split('.')[0];
      expect(result.angularSourceFields).toEqual([field]);
      expect(result.template).toContain(`this.__streamixRead(0, this.${field}`);
    });
  }

  it('keeps plain value properties and quoted case values on the Angular path', () => {
    const template = '@switch (model.plain.value) { @case ("count.value") { <p>{{ model.plain.value }}</p> } }';
    expect(transformAngularComponentTemplate(template, 'inline.html', { resolveReactiveSource }).template)
      .toBe(template);
  });

  it('distinguishes a local value from an explicit component read', () => {
    const local = '@for (count of plainItems; track count.value) { <p>{{ count.value }}</p> }';
    expect(transformAngularComponentTemplate(local, 'inline.html', { resolveReactiveSource }).template)
      .toBe(local);
    const explicit = transformAngularComponentTemplate(local.replace('{{ count', '{{ this.count'),
      'inline.html', { resolveReactiveSource });
    expect(explicit.template).toContain('track count.value');
    expect(explicit.template).toContain('{{ this.__streamixRead(0, this.count) }}');
  });

  it('respects a root @let shadow and tracks explicit component reads', () => {
    const result = transformAngularComponentTemplate(
      '@let count = 4; <p>{{ count + this.count }}</p>',
      'inline.html', { resolveReactiveSource },
    );
    expect(result.bindingCount).toBe(0);
    expect(result.template).toBe('@let count = 4; <p>{{ count + this.__streamixRead(0, this.count) }}</p>');
  });

  for (const prefix of ['', '@if (ready) { ']) {
    it(`tracks atom reads in ${prefix ? 'nested' : 'root'} Angular track keys`, () => {
      const loop = '@for (row of model.items; track row.id + count) { {{ row.name }} }';
      const result = transformAngularComponentTemplate(
        prefix ? `${prefix}${loop} }` : loop, 'inline.html', { resolveReactiveSource },
      );
      const collectionSlot = prefix ? 1 : 0;
      expect(result.structuralBlockCount).toBe(0);
      expect(result.template).toContain(`this.__streamixRead.trackCollection(this.__streamixRead(${collectionSlot}, this.model.get('items')))`);
      expect(result.template).toContain(`track row.id + this.__streamixRead(${collectionSlot + 1}, this.count)`);
    });
  }

  it('keeps an unresolved @if on the Angular path', () => {
    const template = '@if (isReady) { <p>a</p> }';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe(template);
    expect(result.setup).not.toContain('ɵcreateSxConditionalBlock');
  });

  it('keeps static @defer and @let regions silent', () => {
    const template =
      '@defer (on viewport) { <p>lazy</p> } @let label = \'static\'; <p>{{ label }}</p>';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe(template);
  });
});

/**
 * Angular's `$any(...)` cast is the per-expression way to silence the editor's
 * template type checker, which refuses a bare atom in operator positions
 * (`{{ count * 2 }}`, `@if (count > 3)`) and as a `@for` iterable. The compiled
 * view emits plain JavaScript, where no `$any` exists, so the cast has to be
 * transparent to the analysis and absent from the generated code — while
 * everything that fails loudly today keeps failing loudly inside it.
 */
describe('the $any() cast', () => {
  const resolveReactiveSource = (path: string) => ({
    count: 'count',
    rows: 'rows',
    'model.items': "model.get('items')",
  } as Record<string, string>)[path];

  it('compiles through a cast around a read', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ $any(count) * 2 }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span>{{ __streamixViewSource.ready([count]) ? (__streamixViewSource.read(count) * 2) : undefined }}</span>');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) * 2');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles through a cast around the whole expression', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ $any(count + 1) }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span>{{ __streamixViewSource.ready([count]) ? (__streamixViewSource.read(count) + 1) : undefined }}</span>');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) + 1');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles through nested casts', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ $any($any(count)) }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span>{{ __streamixViewSource.ready([count]) ? (__streamixViewSource.read(count)) : undefined }}</span>');
    expect(result.setup).toContain('ctx.count');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles a cast in a property binding', () => {
    const result = transformAngularComponentTemplate(
      '<span [title]="$any(count)"></span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ctx.count');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles a cast in a block condition', () => {
    const result = transformAngularComponentTemplate(
      '@if ($any(count) > 3) { <p>a</p> }',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ɵcreateSxConditionalBlock');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) > 3');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles a cast around a collection', () => {
    const result = transformAngularComponentTemplate(
      '@for (row of $any(rows); track row.id) { <p>{{ row.id }}</p> }',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.setup).toContain('ɵcreateSxKeyedBlock');
    expect(result.setup).not.toContain('$any');
  });

  it('leaves a cast over plain component state to Angular', () => {
    const template = '<span title="{{ $any(pageTitle) }}"></span>';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe(template);
  });

  it('does not treat a cast-looking string as a cast', () => {
    const template = "<span title=\"{{ '$any(count)' }}\"></span>";
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe(template);
  });

  it('keeps casts and pipes on the Angular path while tracking the atom', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ $any(count) | uppercase }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.template).toBe('<span>{{ $any(this.__streamixRead(0, this.count)) | uppercase }}</span>');
  });

  it('leaves an unclosed cast unchanged rather than truncating it', () => {
    expect(stripAnyCasts('$any(count')).toBe('$any(count');
  });

  it('leaves a member-accessed cast unchanged', () => {
    expect(stripAnyCasts('$any(count).value')).toBe('$any(count).value');
  });

  it('only strips the cast itself', () => {
    expect(stripAnyCasts('$any( $any(count) ) * 2')).toBe('count * 2');
    expect(stripAnyCasts("'$any(count)'")).toBe("'$any(count)'");
    expect(stripAnyCasts('foo.$any(count)')).toBe('foo.$any(count)');
    expect(stripAnyCasts('$anything(count)')).toBe('$anything(count)');
  });
});
