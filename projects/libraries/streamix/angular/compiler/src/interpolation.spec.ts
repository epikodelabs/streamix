import { ASTWithSource, parseTemplate, TmplAstElement } from '@angular/compiler';
import { transformAngularComponentTemplate } from './build-transform';
import { parseSxTemplate } from './angular-template-parser';
import { analyzeSxExpression, rewriteSxTextExpression } from './text-expression';

describe('Angular interpolation combinations', () => {
  const resolveReactiveSource = (path: string) => ({
    count: 'count', other: 'other', user: 'user', items: 'items',
    'model.rate': "model.get('rate')",
  } as Record<string, string>)[path];
  const compile = (template: string) => transformAngularComponentTemplate(
    template, 'interpolation.html', { resolveReactiveSource },
  );

  it('emits the rendered position of interpolation text among sibling elements', () => {
    const result = compile('<p>{{ count }}<b>label</b>{{ other }}</p>');
    expect(result.setup).toContain('ctx.count, 0, 0)');
    expect(result.setup).toContain('ctx.other, 1, 2)');
  });

  it('supports representative atom/scoped/plain expression forms', () => {
    for (const expression of [
      'count * model.rate * multiplier',
      "config.factor * model.get('rate').value * count.value",
      'this.count * this.multiplier',
      'count ? label : fallback', 'user?.name ?? label',
      'items[index]', 'format(count)', '$any(count) * multiplier',
    ]) {
      const result = compile('<p>{{ ' + expression + ' }}</p>');
      expect(result.bindingCount).withContext(expression).toBe(1);
      expect(result.setup).withContext(expression).not.toContain('.value.value');
      expect(result.setup).withContext(expression).not.toContain('ctx.ctx.');
    }
  });

  it('normalizes this-qualified dependencies in text and property bindings', () => {
    const result = compile('<p [title]="this.count.value">{{ this.count.value }}</p>');
    expect(result.bindingCount).toBe(2);
    expect(result.setup).toContain('ctx.count');
    expect(result.setup).not.toContain('ctx.this');
    expect(rewriteSxTextExpression('this.count.value + this.other.value'))
      .toBe('ctx.count.value + ctx.other.value');
  });

  it('keeps short reactive reads and authored identifiers distinct during analysis', () => {
    expect(analyzeSxExpression('a.value - b.value.length')).toEqual(jasmine.objectContaining({
      mode: 'expression', dependencies: ['a', 'b'],
    }));
    expect(analyzeSxExpression('a.value + __streamix0')?.mode).toBe('unsupported');
  });

  it('supports literal, repeated and quoted-brace interpolation runs', () => {
    for (const content of [
      '{{ label }}: {{ count }} / {{ model.rate }} {{ unit }}',
      '{{ count }}{{ count.value }}', '{{ count }} and {{ "}}" }}',
    ]) {
      const result = compile('<p>' + content + '</p>');
      expect(result.bindingCount).withContext(content).toBe(1);
      expect(result.setup).toContain('ɵsxTextExpressionNode');
    }
  });

  it('compiles standalone atom/value reads mixed with variables in a compiled block', () => {
    const result = compile('@if (count) { <p>{{ count.value * multiplier }} {{ other + offset }}</p> }');
    expect(result.structuralBlockCount).toBe(1);
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count) * ctx.multiplier');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.other) + ctx.offset');
  });

  it('mixes loop locals with standalone/scoped atoms and plain variables', () => {
    const result = compile('@for (row of items; track row.id) { <p>{{ row.factor * count * model.rate * multiplier }}</p> }');
    expect(result.structuralBlockCount).toBe(1);
    expect(result.setup).toContain('ɵsxReadLocal(currentContext, "row.factor")');
    expect(result.setup).toContain('ɵsxViewSource.read(ctx.count)');
    expect(result.setup).toContain("ɵsxViewSource.read(ctx.model.get('rate'))");
    expect(result.setup).toContain('ctx.multiplier');
  });

  it('qualifies plain roots, method receivers and shorthand object values', () => {
    expect(rewriteSxTextExpression('format(count.value, { label, key: config.offset })', 'ctx', true))
      .toBe('ctx.format(ctx.count.value, { label: ctx.label, key: ctx.config.offset })');
  });

  it('subscribes only to proven atoms, deduplicating repeated reads', () => {
    const parsed = parseSxTemplate('<p>{{ count }} {{ count.value + dto.value }} {{ model.rate }}</p>',
      'test.html', { resolveReactiveSource });
    expect(parsed.plan.bindings[0].dependencies).toEqual(['count', "model.get('rate')"]);
  });

  it('supports mixed title, ARIA and data interpolation', () => {
    for (const attribute of ['title', 'aria-label', 'data-label']) {
      const result = compile('<p ' + attribute + '="{{ label }}: {{ count }} / {{ model.rate }}"></p>');
      expect(result.setup).withContext(attribute).toContain('ɵsxAttributeExpression');
      expect(result.setup).toContain('ctx.label');
      expect(result.setup).toContain("[ctx.count, ctx.model.get('rate')]");
    }
  });

  it('round-trips a multi-part attribute fallback through the Angular parser', () => {
    const result = compile('<p title="Items &amp; totals: {{ count }} / {{ other }}"></p>');
    const parsed = parseTemplate(result.template, 'interpolation.html');
    expect(parsed.errors).toBeNull();
    const node = parsed.nodes[0] as TmplAstElement;
    expect(node.inputs.map(input => input.name)).toEqual(['title']);
    const expression = (node.inputs[0].value as ASTWithSource).source;
    expect(expression).toContain('Items & totals: ');
    expect(expression).toContain('__streamixViewSource.read(count)');
    expect(expression).toContain('__streamixViewSource.read(other)');
  });

  it('preserves child elements between independent text bindings', () => {
    const result = compile('<p>{{ count }}<strong>fixed</strong>{{ label }} {{ other }}</p>');
    expect(result.bindingCount).toBe(2);
    expect(result.setup).toContain('ctx.count, 0, 0)');
    expect(result.setup).toContain('.join(""), 1, 2)');
    expect(result.template).toContain('<strong>fixed</strong>');
  });

  it('supports standalone interpolation at the component root', () => {
    const result = compile('{{ label }}: {{ count }}');
    expect(result.bindingCount).toBe(1);
    expect(result.setup).toContain('= host as HTMLElement');
  });

  it('leaves plain-only interpolation Angular-owned', () => {
    const template = '<p title="{{ label }}">{{ label }} / {{ config.offset }}</p>';
    const result = compile(template);
    expect(result.template).toBe(template);
    expect(result.bindingCount).toBe(0);
  });

  it('does not reinterpret ordinary value properties as atoms', () => {
    expect(compile('<p>{{ dto.value }}</p>').bindingCount).toBe(0);
  });

  it('retains sanitizer boundaries for interpolated URLs', () => {
    const result = compile('<a href="{{ count }}">link</a>');
    expect(result.template).toBe('<a href="{{ this.__streamixRead(0, this.count) }}">link</a>');
    expect(result.bindingCount).toBe(0);
  });

  it('tracks atoms alongside plain piped expressions', () => {
    const result = compile('<p>{{ count }} {{ label | uppercase }}</p>');
    expect(result.template).toBe('<p>{{ this.__streamixRead(0, this.count) }} {{ label | uppercase }}</p>');
    expect(result.bindingCount).toBe(0);
  });
});
