import {
  transformAngularComponentTemplate,
} from './build-transform';
import {
  createScopeValuePathResolver,
  createScopeWritableResolver,
  createWritableSourcePathResolver,
} from './source-resolution';

describe('two-way bindings', () => {
  const resolveReactiveSource = (path: string) => ({
    count: 'count',
    'model.name': "model.get('name')",
    'model.done': "model.get('done')",
    'model.label': "model.get('label')",
  } as Record<string, string>)[path];
  const resolveReactiveWritable = createWritableSourcePathResolver(['count']);
  const rewriteWritable = createScopeWritableResolver({
    model: ['name', 'done'],
  });

  const options = {
    resolveReactiveSource,
    resolveReactiveWritable: (path: string) =>
      resolveReactiveWritable(path) ?? rewriteWritable(path),
  };

  it('keeps attribute-selector component two-way bindings Angular-owned', () => {
    const result = transformAngularComponentTemplate(
      '<div appInput [(value)]="model.name"></div>',
      'inline.html',
      { ...options, componentSelectors: ['div[appInput]'] },
    );

    expect(result.template).toContain('[value]="');
    expect(result.template).toContain('(valueChange)="');
    expect(result.template).not.toContain('[(value)]');
    expect(result.template).not.toContain('(input)=');
  });

  it('leaves plain attribute-selector component bindings to Angular', () => {
    const result = transformAngularComponentTemplate(
      '<div appInput [(value)]="plainProp"></div>',
      'inline.html',
      { ...options, componentSelectors: ['div[appInput]'] },
    );

    expect(result.template).toContain('[(value)]="plainProp"');
    expect(result.template).not.toContain('[value]="');
    expect(result.template).not.toContain('(valueChange)="');
  });

  it('leaves attribute-selector component events to Angular', () => {
    const result = transformAngularComponentTemplate(
      '<button appAction (click)="save()">Save</button>',
      'inline.html',
      { ...options, componentSelectors: ['button[appAction]'] },
    );

    expect(result.template).toContain('(click)="save()"');
    expect(result.setup).not.toContain('ɵsxListener');
  });

  it('lowers a writable atom two-way binding to a property plus a listener', () => {
    const result = transformAngularComponentTemplate(
      '<input [(value)]="count">',
      'inline.html',
      options,
    );

    // Angular renders the server/hydration value; the compiled pair owns the DOM.
    expect(result.template).toContain('[value]="__streamixViewSource.ready([count]) ? (__streamixViewSource.read(count)) : undefined"');
    expect(result.template).not.toContain('valueChange');
    expect(result.setup).toContain(
      'ɵsxProperty(table, 0, node0, "value", ctx.count);',
    );
    expect(result.setup).toContain(
      'ɵsxListener(table, 1, node0, "input", (event) => { ctx.count.set(event.target.value); }, undefined, server);',
    );
  });

  it('lowers a scope member two-way binding through its accessor', () => {
    const result = transformAngularComponentTemplate(
      '<input [(checked)]="model.done">',
      'inline.html',
      options,
    );

    expect(result.template).toContain("[checked]=\"__streamixViewSource.ready([model.get('done')]) ? (__streamixViewSource.read(model.get('done'))) : undefined\"");
    expect(result.setup).toContain(
      "ɵsxListener(table, 1, node0, \"change\", (event) => { ctx.model.set('done', event.target.checked); }, undefined, server);",
    );
  });

  it('lowers a nested scope member two-way binding through each scope', () => {
    const result = transformAngularComponentTemplate(
      '<input [(value)]="model.user.name">',
      'inline.html',
      {
        resolveReactiveSource: createScopeValuePathResolver({ model: ['user.name'] }),
        resolveReactiveWritable: createScopeWritableResolver({ model: ['user.name'] }),
      },
    );

    expect(result.template).toContain(
      "[value]=\"__streamixViewSource.ready([model.get('user').get('name')]) ? (__streamixViewSource.read(model.get('user').get('name'))) : undefined\"",
    );
    expect(result.setup).toContain(
      "ɵsxListener(table, 1, node0, \"input\", (event) => { ctx.model.get('user').set('name', event.target.value); }, undefined, server);",
    );
  });

  it('rejects a two-way binding over a derived or unknown source', () => {
    expect(() => transformAngularComponentTemplate(
      '<input [(value)]="model.label">',
      'inline.html',
      options,
    )).toThrowError(/two-way binding/i);
  });

  it('rejects a two-way binding over a security-sensitive property', () => {
    expect(() => transformAngularComponentTemplate(
      '<div [(innerHTML)]="count"></div>',
      'inline.html',
      options,
    )).toThrowError(/two-way binding/i);
  });

  it('uses the Angular input and output for a component two-way binding', () => {
    const result = transformAngularComponentTemplate(
      '<app-field [(value)]="count"></app-field>',
      'inline.html',
      options,
    );
    expect(result.bindingCount).toBe(0);
    expect(result.template).toBe('<app-field [value]="this.__streamixRead(0, this.count)" (valueChange)="this.count.set($event)"></app-field>');
  });

  it('leaves a two-way binding over plain state to Angular', () => {
    const template = '<input [(value)]="plainField">';
    const result = transformAngularComponentTemplate(
      template,
      'inline.html',
      options,
    );

    expect(result.template).toBe(template);
    expect(result.setup).not.toContain('ɵsxListener');
  });
});
