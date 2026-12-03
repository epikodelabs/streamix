import { createRequire } from "node:module";
import { resolve } from "node:path";
import ts from "typescript";

const require = createRequire(import.meta.url);
const createPlugin = require(resolve(process.cwd(), "projects/libraries/streamix/angular/editor/tsserver.cjs")) as
  ((modules: { typescript: typeof ts }) => ts.server.PluginModule);

describe("Streamix Angular tsserver plugin", () => {
  it("loads Angular's language-service factory and virtualizes inline atom templates", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    expect(typeof plugin.create).toBe("function");
    expect(typeof plugin.getExternalFiles).toBe("function");
    const source = [
      'import { Component } from "@angular/core";',
      'import { atom } from "@epikodelabs/streamix";',
      '@Component({ template: `<p>{{ count * 2 }}</p><button (click)="count += 1"></button>` })',
      'export class Counter { count = atom(1); }',
    ].join("\n");
    const document = plugin.__streamixVirtualize("counter.ts", source);
    expect(document.code).toContain("{{ count.value * 2 }}");
    expect(document.code).toContain('(click)="count.next(count.value + (1))"');
  });

  it("keeps atom references bare inside atomRef", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { Component } from "@angular/core";',
      'import { atom } from "@epikodelabs/streamix";',
      '@Component({ template: `<app-child [source]="atomRef(count)"></app-child>',
      '<button (click)="send(atomRef(count))">{{ count }}</button>',
      '<i>{{ pipe(count) }}</i>` })',
      'export class Counter { count = atom(1); }',
    ].join("\n");
    const document = plugin.__streamixVirtualize("counter.ts", source);
    expect(document.code).toContain('atomRef(count)');
    expect(document.code).not.toContain('atomRef(count.value)');
    expect(document.code).toContain("{{ pipe(count) }}");
    expect(document.code).not.toContain("pipe(count.value)");
    // The build injects this member; the editor virtual file must match.
    expect(document.code).toContain(
      'readonly atomRef = <T>(source: T): T => source;',
    );
    // Value reads outside atomRef still virtualize.
    expect(document.code).toContain("{{ count.value }}");
  });

  it("does not duplicate an authored atomRef member", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { Component } from "@angular/core";',
      'import { atomRef } from "@epikodelabs/streamix/angular";',
      'import { atom } from "@epikodelabs/streamix";',
      '@Component({ template: `<app-child [source]="atomRef(count)"></app-child>` })',
      'export class Counter { count = atom(1); readonly atomRef = atomRef; }',
    ].join("\n");
    const document = plugin.__streamixVirtualize("counter.ts", source);
    expect(document.code.match(/readonly atomRef =/g)?.length).toBe(1);
  });

  it("virtualizes block headers, @let values, and two-way bindings", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { Component } from "@angular/core";',
      'import { atom } from "@epikodelabs/streamix";',
      "@Component({ template: `",
      "  @if (count > 0) { <p>{{ count }}</p> } @else if (count < -1) { <s>-</s> }",
      "  @for (row of rows; track row.id) { <i>{{ row.name }}</i> }",
      '  @let doubled = count * 2;',
      '  <input [(value)]="count">',
      "  <input [value]=\"count\" (input)=\"count = $event.target.value\">",
      "  <span>{{ count.value }}</span>",
      "  <ul>@switch (count) { @case (1) { <li>one</li> } }</ul>",
      "  ` })",
      'export class Counter { count = atom(1); rows = atom([{ id: "a", name: "A" }]); }',
    ].join("\n");
    const document = plugin.__streamixVirtualize("counter.ts", source);

    expect(document.code).toContain("@if (count.value > 0) {");
    expect(document.code).toContain("@else if (count.value < -1) {");
    expect(document.code).toContain("@for (row of rows.value; track row.id) {");
    expect(document.code).toContain("@let doubled = count.value * 2;");
    // Two-way sugar stays a value read; the write side is compiler-owned.
    expect(document.code).toContain('[(value)]="count.value"');
    expect(document.code).toContain('[value]="count.value"');
    expect(document.code).toContain('(input)="count.next($event.target.value)"');
    // Explicit .value reads must not be double-wrapped.
    expect(document.code).not.toContain("count.value.value");
    // Inside @switch, only the header expression is a compiled position.
    expect(document.code).toContain("@switch (count.value) {");
    expect(document.code).toContain("@case (1) {");
  });

  it("virtualizes raw class atom reads inside derived callbacks", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { Component } from "@angular/core";',
      'import { atom, derived } from "@epikodelabs/streamix";',
      '@Component({ template: `<p>{{ total }}</p>` })',
      'export class Counter { price = atom(2); quantity = atom(3); total = derived(() => this.price * this.quantity); }',
    ].join("\n");

    const document = plugin.__streamixVirtualize("counter.ts", source);
    expect(document.code).toContain('derived(() => this.price.value * this.quantity.value)');
  });

  it("keeps source arguments bare inside derived callbacks", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { Component } from "@angular/core";',
      'import { atom, derived, pipe } from "@epikodelabs/streamix";',
      '@Component({ template: `<p>{{ total }}</p>` })',
      'export class Counter {',
      '  price = atom(2);',
      '  piped = derived(() => pipe(this.price));',
      '  valued = derived(() => send(this.price));',
      '}',
    ].join("\n");

    const document = plugin.__streamixVirtualize("counter.ts", source);
    expect(document.code).toContain('pipe(this.price)');
    expect(document.code).not.toContain('pipe(this.price.value)');
    expect(document.code).toContain('send(this.price.value)');
  });
  it("lowers wrapped formulas while preserving explicit tracker arguments", () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = `
      import { atom, derived } from "@epikodelabs/streamix";
      class Counter {
        count = (atom(2) as ReturnType<typeof atom<number>>)!;
        doubled = derived(((() => this.count * 2) as () => number)!);
        tracked = derived(reader => reader.read(this.count) + this.count);
      }
    `;
    const { code } = plugin.__streamixVirtualize("counter.ts", source);
    expect(code).toContain("(() => this.count.value * 2) as () => number");
    expect(code).toContain("reader.read(this.count) + this.count.value");
  });

  it('never rewrites strings, comments, keys, or shadowed callback parameters', () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { atom } from "@epikodelabs/streamix";',
      '@Component({ template: `{{ "count" + obj.count + count }}',
      '  <button (click)="count += 1"></button>',
      '  @if (isReady((count + 1), "a)")) { <i>{{ count }}</i> }',
      '` })',
      'export class Test { count = atom(1); }',
    ].join("\n");
    const document = plugin.__streamixVirtualize('fixture.ts', source);
    expect(document.code).toContain('"count" + obj.count + count.value');
    expect(document.code).toContain('count.next(count.value + (1))');
    expect(document.code).toContain('isReady((count.value + 1), "a)")');
  });

  it('preserves derived callback locals and Angular loop aliases', () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { atom, derived } from "@epikodelabs/streamix";',
      '@Component({ template: `@for (count of items; track count; let index = $index) {',
      '  <p>{{ count + index }}</p> } <p>{{ count }}</p><p>{{ total.value }}</p>` })',
      'class Test { count = atom(1); index = atom(0);',
      '  total = derived(() => { const count = 5; return count * this.count + this.count.subscriberCount; });',
      '  other = derived((count) => count * 2); }',
    ].join('\n');
    const result = plugin.__streamixVirtualize('fixture.ts', source).code;
    expect(result).toContain('const count = 5; return count * this.count.value + this.count.subscriberCount;');
    expect(result).toContain('derived((count) => count * 2)');
    expect(result).toContain('{{ count + index }}');
    expect(result).toContain('{{ count.value }}');
    expect(result).toContain('{{ total.value }}');
  });

  it('keeps exact offsets across separate atom reads in the same template', () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): {
        code: string; toOriginal(offset: number): number; toGenerated(offset: number): number;
      };
    };
    const source = 'import { atom } from "@epikodelabs/streamix"; '
      + '@Component({ template: `<p>{{ count }}</p><output>{{ count }}</output>` }) '
      + 'export class Test { count = atom(1); }';
    const document = plugin.__streamixVirtualize('fixture.ts', source);
    const second = source.lastIndexOf('{{ count }}') + 3;
    const generated = document.code.lastIndexOf('{{ count.value }}') + 3;
    expect(document.toGenerated(second)).toBe(generated);
    expect(document.toOriginal(generated)).toBe(second);
    expect(document.toOriginal(document.toGenerated(source.indexOf('class Test'))))
      .toBe(source.indexOf('class Test'));
  });

  it('does not adopt a Streamix factory name shadowed by a nested local binding', () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string): { code: string };
    };
    const source = [
      'import { atom } from "@epikodelabs/streamix";',
      'function create() {',
      '  const atom = (n: number) => ({ value: n });',
      '  @Component({ template: `<p>{{ count }}</p>` })',
      '  class Local { count = atom(1); }',
      '  return Local;',
      '}',
    ].join("\n");
    expect(plugin.__streamixVirtualize('shadowed.ts', source).code).toBe(source);
  });

  it('uses checker-resolved factory identity when a program is available', () => {
    const plugin = createPlugin({ typescript: ts }) as ts.server.PluginModule & {
      __streamixVirtualize(fileName: string, source: string, program: ts.Program): { code: string };
    };
    const fileName = '/virtual/shadow.ts';
    const source = [
      'import { atom } from "@epikodelabs/streamix";',
      'function make() { const atom = (n: number) => ({ value: n });',
      '  @Component({ template: `<p>{{ count }}</p>` }) class Local { count = atom(1); }',
      '  return Local; }',
      '@Component({ template: `<p>{{ count }}</p>` }) class External { count = atom(1); }',
    ].join("\n");
    const options: ts.CompilerOptions = { target: ts.ScriptTarget.ES2022, noLib: true, experimentalDecorators: true };
    const host = ts.createCompilerHost(options);
    const originalGetSource = host.getSourceFile;
    host.getSourceFile = (name, version, ...args) => name === fileName
      ? ts.createSourceFile(fileName, source, version, true) : originalGetSource(name, version, ...args);
    const program = ts.createProgram([fileName], options, host);
    const result = plugin.__streamixVirtualize(fileName, source, program).code;
    expect(result).toContain('class Local { count = atom(1); }');
    expect(result).toContain('class External { count = atom(1); }');
    expect(result).toContain('template: `<p>{{ count.value }}</p>`');
    expect(result).toContain('template: `<p>{{ count }}</p>`');
  });

});
