import { transformAngularComponentTemplate } from './build-transform';
import { installSxLifecycleIntoComponentSource } from './install-lifecycle';

describe('Angular atomRef transport', () => {
  it('passes the atom reference instead of reading its value', () => {
    const result = transformAngularComponentTemplate(
      '<app-child [source]="atomRef(count)"></app-child>',
      'inline.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );

    expect(result.template).toBe(
      '<app-child [source]="atomRef(count)"></app-child>',
    );
    expect(result.template).not.toContain('__streamixRead');
    expect(result.usesAtomRef).toBeTrue();
    expect(result.bindingCount).toBe(0);
  });

  it('keeps a bare atom on the value path', () => {
    const result = transformAngularComponentTemplate(
      '<app-child [source]="count"></app-child>',
      'inline.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );

    expect(result.template).toContain('__streamixRead');
    expect(result.usesAtomRef).toBeFalse();
  });

  it('rewrites scope members to the atom accessor inside atomRef', () => {
    const result = transformAngularComponentTemplate(
      '<app-child [source]="atomRef(model.count)"></app-child>',
      'inline.html',
      {
        resolveReactiveSource: path =>
          path === 'model.count' ? "model.get('count')" : undefined,
      },
    );

    expect(result.template).toBe(
      '<app-child [source]="atomRef(model.get(\'count\'))"></app-child>',
    );
    expect(result.template).not.toContain('__streamixRead');
  });

  it('rewrites scope members in event handlers', () => {
    const result = transformAngularComponentTemplate(
      '<button (click)="send(atomRef(model.count))">Pass</button>',
      'inline.html',
      {
        resolveReactiveSource: path =>
          path === 'model.count' ? "model.get('count')" : undefined,
      },
    );

    expect(result.template).toBe(
      '<button (click)="send(atomRef(model.get(\'count\')))">Pass</button>',
    );
    expect(result.usesAtomRef).toBeTrue();
  });

  it('escapes scope accessors in single-quoted event attributes', () => {
    const result = transformAngularComponentTemplate(
      `<button (click)='run(a &amp;&amp; b, atomRef(model.count))'>Pass</button>`,
      'inline.html',
      {
        resolveReactiveSource: path =>
          path === 'model.count' ? "model.get('count')" : undefined,
      },
    );

    expect(result.template).toContain("model.get(&#39;count&#39;)");
  });

  it('emits the atomRef member and runtime import for Angular templates', () => {
    const result = installSxLifecycleIntoComponentSource(
      `import { Component } from '@angular/core';

@Component({ standalone: true, template: '' })
export class ChildComponent {
  readonly count = atom(0);
}`,
      { usesAtomRef: true },
    );

    expect(result.changed).toBeTrue();
    expect(result.source).toMatch(
      /import \{[^}]*atomRef[^}]*\} from "@epikodelabs\/streamix\/angular";/,
    );
    expect(result.source).toContain('public readonly atomRef = atomRef;');
  });

  it('uses an authored atomRef member without adding a duplicate', () => {
    const source = `import { Component } from '@angular/core';
import { atomRef } from '@epikodelabs/streamix/angular';

@Component({ standalone: true, template: '' })
export class ChildComponent {
  readonly atomRef = atomRef;
}`;
    const result = installSxLifecycleIntoComponentSource(source, {
      usesAtomRef: true,
    });

    expect(result.changed).toBeFalse();
  });
});
