import {
  transformAngularComponentTemplate,
} from './build-transform';
import { stripAnyCasts } from './text-expression';

/**
 * Every template position the compiler cannot take over must fail the build
 * when it reads a reactive source. A silent fallback there would render a
 * correct-looking value once and never update it.
 */
describe('reactive reads the compiler cannot own', () => {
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

  it('rejects a compound @if condition that reads untracked state', () => {
    expect(() => transformAngularComponentTemplate(
      '@if (count > threshold) { <p>a</p> }',
      'inline.html',
      { resolveReactiveSource },
    )).toThrowError(/cannot bind "count"/);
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
    // The body cannot compile, so the block stays Angular-owned — and the
    // reactive read in its condition fails the build rather than rendering
    // once and never updating.
    expect(() => transformAngularComponentTemplate(
      `@if (ready) { <span title="{{ plainTitle }}"></span> }`,
      'inline.html',
      { resolveReactiveSource },
    )).toThrowError(/cannot bind "ready"/);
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

  it('rejects atom reads inside a @defer trigger and body', () => {
    expect(() => transformAngularComponentTemplate(
      '@defer (when count > 3) { <p>{{ count }}</p> }',
      'inline.html',
      { resolveReactiveSource },
    )).toThrowError(/cannot bind "count"/);
  });

  it('rejects atom reads in a root @let declaration', () => {
    expect(() => transformAngularComponentTemplate(
      '@let total = count * 2; <p>{{ total }}</p>',
      'inline.html',
      { resolveReactiveSource },
    )).toThrowError(/cannot bind "count"/);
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
    it(`rejects an explicit value read in ${kind}`, () => {
      expect(() => transformAngularComponentTemplate(template, 'inline.html', { resolveReactiveSource }))
        .toThrowError(new RegExp(`cannot bind "${path.replaceAll('.', '\\.')}"`));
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
    expect(() => transformAngularComponentTemplate(local.replace('{{ count', '{{ this.count'),
      'inline.html', { resolveReactiveSource })).toThrowError(/cannot bind "count.value"/);
  });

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

    expect(result.template).toBe('<span>{{ __sxViewSource.ready([count]) ? (__sxViewSource.read(count) * 2) : undefined }}</span>');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) * 2');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles through a cast around the whole expression', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ $any(count + 1) }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span>{{ __sxViewSource.ready([count]) ? (__sxViewSource.read(count) + 1) : undefined }}</span>');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) + 1');
    expect(result.setup).not.toContain('$any');
  });

  it('compiles through nested casts', () => {
    const result = transformAngularComponentTemplate(
      '<span>{{ $any($any(count)) }}</span>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<span>{{ __sxViewSource.ready([count]) ? (__sxViewSource.read(count)) : undefined }}</span>');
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

  it('still rejects a cast that hides a pipe', () => {
    expect(() => transformAngularComponentTemplate(
      '<span>{{ $any(count) | uppercase }}</span>',
      'inline.html',
      { resolveReactiveSource },
    )).toThrowError(/cannot bind "count"/);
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
