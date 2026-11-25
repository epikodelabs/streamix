import ts from 'typescript';
import { findCallbackLogArguments, hoistedVarDeclarations } from './lexical-scope';

describe('framework callback arguments', () => {
  it('collects console.log arguments from Angular phase-object callbacks', () => {
    const source = ts.createSourceFile('phase.ts', `
      import { afterNextRender } from '@angular/core';
      declare const count: { readonly value: number };
      declare function consume(...args: unknown[]): void;
      afterNextRender({ write: () => console.log(count), read: () => consume(count) });
    `, ts.ScriptTarget.Latest, true);
    const argumentsToLower = [...findCallbackLogArguments(
      source, '@angular/core', ['afterNextRender'],
    )];

    expect(argumentsToLower.map(argument => argument.getText(source))).toEqual(['count']);
  });

  it('still collects console.log arguments from direct framework callbacks', () => {
    const source = ts.createSourceFile('direct.ts', `
      import { afterNextRender } from '@angular/core';
      declare const count: { readonly value: number };
      afterNextRender(() => console.log(count));
    `, ts.ScriptTarget.Latest, true);
    const argumentsToLower = [...findCallbackLogArguments(
      source, '@angular/core', ['afterNextRender'],
    )];

    expect(argumentsToLower.map(argument => argument.getText(source))).toEqual(['count']);
  });
});

describe('hoisted var declarations', () => {
  it('collects block and loop vars per scope while skipping block bindings and nested scopes', () => {
    const source = ts.createSourceFile('hoisted.ts', `
      if (true) { var root; let block; }
      for (var index = 0; index < 2; index++) {}
      class Hidden { static { var staticOnly; } }
      namespace HiddenNamespace { var namespaceOnly; }
      function outer() {
        try { var local; const blockOnly = 1; } catch {}
        function inner() { var nested; }
      }
    `, ts.ScriptTarget.Latest, true);
    const outer = source.statements.find(ts.isFunctionDeclaration)!;
    const names = (nodes: readonly ts.VariableDeclaration[]) => nodes.map(node => node.name.getText(source));
    const root = hoistedVarDeclarations(source);
    expect(names(root)).toEqual(['root', 'index']);
    expect(hoistedVarDeclarations(source)).toBe(root);
    expect(names(hoistedVarDeclarations(outer))).toEqual(['local']);
    expect(hoistedVarDeclarations(source.statements[0])).toEqual([]);
  });
});
