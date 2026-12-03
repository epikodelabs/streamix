import {
  transformAngularComponentTemplate,
} from './build-transform';

/**
 * Auto-lowering must never take ownership of a binding whose value normally
 * passes through Angular's sanitizer. Angular evaluates these reactive reads.
 */
describe('security-sensitive binding refusals', () => {
  const resolveReactiveSource = (path: string) => ({
    url: 'url',
    image: 'image',
    html: 'html',
    doc: 'doc',
    background: 'background',
    label: 'label',
  } as Record<string, string>)[path];

  const sinks = [
    '[href]="url"',
    '[src]="image"',
    '[innerHTML]="html"',
    '[srcdoc]="doc"',
    '[attr.href]="url"',
    '[style.background-image]="background"',
    '[style.background]="background"',
    '[style.-webkit-mask-image]="background"',
    '[style.border-image-source]="background"',
    '[style.shape-outside]="background"',
    '[style.content]="background"',
    '[style.mask-border-source]="background"',
    '[style.--image]="background"',
  ];

  for (const sink of sinks) {
    it(`keeps a source-transparent read in ${sink} under Angular`, () => {
      const result = transformAngularComponentTemplate(
        `<div ${sink}></div>`,
        'inline.html',
        { resolveReactiveSource },
      );
      expect(result.bindingCount).toBe(0);
      expect(result.template).toBe(`<div ${sink.replace(/="(\w+)"/, '="this.__streamixRead(0, this.$1)"')}></div>`);
    });
  }

  it('tracks a reactive read after a nested call in an Angular-owned block header', () => {
    // The header scan must run to the balancing parenthesis: stopping at the
    // first `)` truncates `match(value` and the `model.count` read after the
    // call would be left Angular-owned, rendering once and never updating.
    // The body is deliberately static so the header read is the only one.
    const resolveReactiveSource = (path: string) =>
      ({ 'model.count': 'model.get("count")' })[path];

    const result = transformAngularComponentTemplate(
      '@if (match(value) && model.count > 0) { <p>static body</p> }',
      'inline.html',
      { resolveReactiveSource },
    );
    expect(result.template).toContain('@if (match(value) && this.__streamixRead(0, this.model.get("count")) > 0)');
    expect(result.bindingCount).toBe(0);
  });

  it('leaves the explicit .value form to Angular sanitization', () => {
    const template = '<a [href]="url.value">link</a>';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe('<a [href]="this.__streamixRead(0, this.url)">link</a>');
    expect(result.setup).not.toContain('ɵsxProperty');
  });

  it('still lowers the allow-listed bindings', () => {
    const result = transformAngularComponentTemplate(
      '<div [attr.aria-label]="label" [attr.data-role]="label" [title]="label" [style.opacity]="label"></div>',
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toContain('[attr.aria-label]="__streamixViewSource.ready([label]) ? (__streamixViewSource.read(label)) : undefined"');
    expect(result.setup).toContain('ɵsxAttribute');
    expect(result.setup).toContain('ɵsxProperty');
    expect(result.setup).toContain('ɵsxStyle');
  });

  it('refuses plain state in a sanitizer sink without erroring', () => {
    const template = '<a [href]="plainUrl">link</a>';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      { resolveReactiveSource },
    );

    expect(result.template).toBe(template);
    expect(result.setup).not.toContain('ɵsxProperty');
  });

  it('keeps ordinary resource-bearing and custom style bindings Angular-owned', () => {
    const template = '<div [style.-webkit-mask-image]="mask" [style.--image]="image"></div>';
    const result = transformAngularComponentTemplate(template, 'inline.html');
    expect(result.template).toBe(template);
    expect(result.setup).not.toContain('ɵsxStyle');
  });
});
