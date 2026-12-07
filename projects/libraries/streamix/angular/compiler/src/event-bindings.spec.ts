import {
  transformAngularComponentTemplate,
} from './build-transform';
import {
  compileSxBlockTemplate,
} from './block-template-compiler';
import { splitArguments } from './event-binding';

describe('compiled event bindings', () => {
  it('splits event arguments without cutting nested arrays and calls', () => {
    expect(splitArguments('a, [b, c], run(d, e), { f: g }')).toEqual([
      'a', '[b, c]', 'run(d, e)', '{ f: g }',
    ]);
  });

  for (const assignment of [
    '[count, plain] = [2, 3]',
    '({ count, plain } = { count: 2, plain: 3 })',
  ]) {
    it(`rejects unsupported Angular event destructuring: ${assignment}`, () => {
      expect(() => transformAngularComponentTemplate(
        `<button (click)="${assignment}"></button>`,
        'inline.html',
      )).toThrowError(/Parser Error/);
    });
  }

  it('lowers a native event and removes the Angular binding', () => {
    const result = transformAngularComponentTemplate(
      '<button type="button" (click)="add($event)">Add</button>',
      'inline.html',
    );

    expect(result.template).not.toContain('(click)');
    expect(result.setup).toContain(
      'ɵsxListener(table, 0, node0, "click", (event) => { ctx.add(event); }, undefined, server)',
    );
  });

  it('compiles modifiers into guards and listener options', () => {
    const result = transformAngularComponentTemplate(
      '<div (click.stop.prevent)="stop()" (keyup.enter)="submit()" (scroll.once.capture)="track()"></div>',
      'inline.html',
    );

    // Modifiers are emitted in source order: (click.stop.prevent) stops
    // propagation before preventing the default.
    expect(result.setup).toContain(
      '(event) => { event.stopPropagation(); event.preventDefault(); ctx.stop(); }',
    );
    expect(result.setup).toContain(
      '(event) => { if (event.key !== "Enter") return; ctx.submit(); }',
    );
    expect(result.setup).toContain('{ once: true, capture: true }');
  });

  it('compiles a handler with literal arguments', () => {
    const result = transformAngularComponentTemplate(
      `<button (click)="select('row', 2)">Pick</button>`,
      'inline.html',
    );

    expect(result.setup).toContain('ctx.select(\'row\', 2)');
  });

  it('keeps component outputs on the Angular path', () => {
    const template = '<app-item (saved)="onSaved($event)"></app-item>';
    const result = transformAngularComponentTemplate(template, 'inline.html');

    expect(result.template).toBe(template);
    expect(result.setup).not.toContain('ɵsxListener');
  });

  it('keeps animations and global targets on the Angular path', () => {
    const template =
      '<div (@fade.done)="done()" (window:scroll)="onScroll()"></div>';
    const result = transformAngularComponentTemplate(template, 'inline.html');

    expect(result.template).toBe(template);
  });

  it('keeps unknown event names and unknown modifiers on the Angular path', () => {
    const template =
      '<div (customThing)="run()" (click.ctrl.shift)="run()"></div>';
    const result = transformAngularComponentTemplate(template, 'inline.html');

    expect(result.template).toBe(template);
  });

  it('keeps assignment handlers on the Angular path', () => {
    const template = '<button (click)="count = count + 1">Add</button>';
    const result = transformAngularComponentTemplate(template, 'inline.html');

    expect(result.template).toBe(template);
  });

  it('keeps a string literal containing a comma verbatim in a compiled block', () => {
    // A plain comma split cut the literal into `'a` and `b'`, and the
    // rewritten handler silently passed "a, b" instead of "a,b".
    const result = compileSxBlockTemplate(
      `<button (click)="select('a,b')">pick</button>`,
    );
    const binding = result.bindings[0];

    expect(binding && binding.kind === 'event' ? binding.handler : '').toBe(
      `ctx.select('a,b')`,
    );
  });
  it('preserves authored self/prevent modifier order', () => {
    const result = transformAngularComponentTemplate(
      '<button (click.self.prevent)="save()" (mousedown.prevent.self)="save()"></button>',
      'inline.html',
    );
    expect(result.setup).toContain('if (event.target !== event.currentTarget) return; event.preventDefault();');
    expect(result.setup).toContain('event.preventDefault(); if (event.target !== event.currentTarget) return;');
  });

  it('retains ordinary scope property writes in Angular event handlers', () => {
    const input = '<button (click)="model.count = model.count + 1">Add</button>';
    const result = transformAngularComponentTemplate(input, 'inline.html', {
      resolveReactiveSource: path => path === 'model.count'
        ? 'model.get("count")' : undefined,
    });
    expect(result.template).toBe(input);
  });

  it('lowers reactive reads on the right side of atom writes', () => {
    const options = {
      resolveReactiveSource: (path: string) => ['count', 'other'].includes(path) ? path : undefined,
    };
    expect(transformAngularComponentTemplate(
      '<button (click)="count = other">Go</button>', 'inline.html', options,
    ).template).toBe('<button (click)="count.set(this.other.value)">Go</button>');

    expect(transformAngularComponentTemplate(
      '<button (click)="count = other + 1">Go</button>', 'inline.html', options,
    ).template).toBe('<button (click)="count.set(this.other.value + 1)">Go</button>');

    expect(transformAngularComponentTemplate(
      '<button (click)="run(count = other)">Go</button>', 'inline.html', options,
    ).template).toBe('<button (click)="run(this.__streamixWrite(this.count, this.other.value))">Go</button>');
  });

  it('compiles field writes inside structural blocks with the component context', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > 0) { <button (click)="form.name = \'Ada\'">Go</button> }',
      'inline.html',
      {
        resolveReactiveSource: path => ['count', 'form'].includes(path) ? path : undefined,
      },
    );

    expect(result.template).toContain('data-sx-block');
    expect(result.template).not.toContain('@if');
    expect(result.setup).toContain(`ctx.__streamixWrite.field(ctx.form, ["name"], 'Ada')`);
    expect(result.setup).not.toContain('currentContext');
    expect(result.usesTemplateWriter).toBeTrue();
  });

  it('compiles atom reads on write right sides inside blocks with the component context', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > 0) { <button (click)="count = other">Go</button> }',
      'inline.html',
      {
        resolveReactiveSource: path => ['count', 'other'].includes(path) ? path : undefined,
      },
    );

    expect(result.template).toContain('data-sx-block');
    expect(result.template).not.toContain('@if');
    expect(result.setup).toContain('ctx.count.set(ctx.other.value)');
    expect(result.setup).not.toContain('currentContext');
  });

  it('lowers writes later in an Angular-owned event without confusing comparisons with writes', () => {
    const options = { resolveReactiveSource: (path: string) => path === 'count' ? 'count' : undefined };
    const comparison = '<app-item (saved)="count === 2; onSaved()"></app-item>';
    expect(transformAngularComponentTemplate(comparison, 'inline.html', options).template).toBe(comparison);
    expect(transformAngularComponentTemplate(
      '<app-item (saved)="before(); this.count += 1"></app-item>', 'inline.html', options,
    ).template).toBe('<app-item (saved)="before(); count.set((count.value) + (1))"></app-item>');
  });

  it('lowers atom assignments inside structural blocks', () => {
    const result = transformAngularComponentTemplate(
      '@if (count > 0) { <button (click)="count = 1">One</button> }',
      'inline.html',
      { resolveReactiveSource: path => path === 'count' ? path : undefined },
    );
    expect(result.setup).toContain('.set(1)');
  });

  it('preserves HTML-escaped values while lowering atom assignments', () => {
    const result = transformAngularComponentTemplate('<button (click)="count = &quot;Saved&quot;">Save</button>',
      'inline.html', { resolveReactiveSource: path => path === 'count' ? 'count' : undefined });
    expect(result.template).toContain('count.set(&quot;Saved&quot;)');
  });

  it('lowers scope-member writes through the scope accessor', () => {
    const result = transformAngularComponentTemplate(
      '<button (click)="model.count = 2">Add</button>', 'inline.html', {
        resolveReactiveSource: path => path === 'model.count' ? "model.get('count')" : undefined,
        resolveReactiveWritable: path => path === 'model.count' ? {
          source: "model.get('count')",
          write: value => `ctx.model.set('count', ${value})`,
        } : undefined,
      },
    );
    expect(result.setup).toContain("model.set('count', 2)");
  });

  it('lowers direct atom reassignment to a setter call', () => {
    const result = transformAngularComponentTemplate(
      '<button (click)="count = 2">Add</button>', 'inline.html', {
        resolveReactiveSource: path => path === 'count' ? 'count' : undefined,
      },
    );
    expect(result.setup).toContain('.set(2)');
  });

  it('rejects read-only atom assignments', () => {
    expect(() => transformAngularComponentTemplate(
      '<button (click)="count = 2">Add</button>', 'inline.html', {
        resolveReactiveSource: path => path === 'count' ? 'count' : undefined,
        resolveReactiveWritable: () => undefined,
      },
    )).toThrowError(/read-only Streamix source "count"/);

    expect(() => transformAngularComponentTemplate('<button (click)="run(count = 2)">Add</button>', 'inline.html', {
      resolveReactiveSource: path => path === 'count' ? 'count' : undefined,
      resolveReactiveWritable: () => undefined,
    })).toThrowError(/read-only Streamix source "count"/);
  });

  it('rejects dynamic paths and explicit snapshot mutations under an atom', () => {
    for (const target of ['form[field]', 'form.value.contact.name']) {
      expect(() => transformAngularComponentTemplate(
        `<button (click)="${target} = 'Ada'">Rename</button>`, 'inline.html', {
          resolveReactiveSource: path => path === 'form' ? 'form' : undefined,
        },
      )).toThrowError(/Cannot assign to a member of Streamix source "form"/);
    }
  });

  it('rejects writes through .value in every assignment target shape', () => {
    for (const target of [
      'form.value.name',
      'form.value',
      'form.safeValue',
      '(form.value).name',
      'form?.value.name',
      'form.value!.name',
      '$any(form).value.name',
      "form.value['name']",
      "form['value'].name",
    ]) {
      expect(() => transformAngularComponentTemplate(
        `<button (click)="${target} = 'Ada'">Rename</button>`, 'inline.html', {
          resolveReactiveSource: path => path === 'form' ? 'form' : undefined,
        },
      )).withContext(target)
        .toThrowError(/Cannot assign to a member of Streamix source "form"/);
    }
  });

  it('rejects .value writes even when a resolver maps the full target path', () => {
    // A custom resolver can prove that `form.value.name` reads the atom's
    // snapshot; it must never make that snapshot's members writable.
    expect(() => transformAngularComponentTemplate(
      `<button (click)="form.value.name = 'Ada'">Rename</button>`, 'inline.html', {
        resolveReactiveSource: path =>
          path === 'form' || path === 'form.value.name' ? 'form' : undefined,
      },
    )).toThrowError(/Cannot assign to a member of Streamix source "form"/);
  });

  it('preserves the values of nested and chained writes', () => {
    const result = transformAngularComponentTemplate(
      '<button (click)="run(count = other = 2)">Add</button>', 'inline.html', {
        resolveReactiveSource: path => ['count', 'other'].includes(path) ? path : undefined,
      },
    );
    expect(result.template).toBe('<button (click)="run(this.__streamixWrite(this.count, this.__streamixWrite(this.other, 2)))">Add</button>');
    expect(result.usesTemplateWriter).toBeTrue();
    expect(result.bindingCount).toBe(0);
  });

  it('preserves the values of chained scope writes', () => {
    const options = {
      resolveReactiveSource: (path: string) => path.startsWith('state.')
        ? `state.get('${path.slice('state.'.length)}')` : undefined,
      resolveReactiveWritable: (path: string) => {
        if (!path.startsWith('state.')) return undefined;
        const key = path.slice('state.'.length);
        return {
          source: `state.get('${key}')`,
          write: (value: string) => `ctx.state.set('${key}', ${value})`,
        };
      },
    };
    const statement = transformAngularComponentTemplate(
      '<button (click)="state.count = state.value = 1">Go</button>', 'inline.html', options,
    );
    expect(statement.template).toBe(
      '<button (click)="state.set(\'count\', this.__streamixWrite(this.state.get(\'value\'), 1))">Go</button>',
    );

    const expression = transformAngularComponentTemplate(
      '<button (click)="run(state.count = state.value = 1)">Go</button>', 'inline.html', options,
    );
    expect(expression.template).toBe(
      '<button (click)="run(this.__streamixWrite(this.state.get(\'count\'), this.__streamixWrite(this.state.get(\'value\'), 1)))">Go</button>',
    );
  });

});
