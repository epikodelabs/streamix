import ts from 'typescript';
import { isSourceArgument, sourceArgumentIndexes } from './source-arguments';

const FILE_NAME = 'source-arguments.ts';

function createProgram(source: string): {
  readonly file: ts.SourceFile;
  readonly checker: ts.TypeChecker;
} {
  const host: ts.CompilerHost = {
    getSourceFile: name => name === FILE_NAME
      ? ts.createSourceFile(FILE_NAME, source, ts.ScriptTarget.ES2022, true)
      : undefined,
    getDefaultLibFileName: () => '',
    getCurrentDirectory: () => '',
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    fileExists: name => name === FILE_NAME,
    readFile: name => name === FILE_NAME ? source : undefined,
    writeFile: () => {},
  };
  const program = ts.createProgram(
    [FILE_NAME],
    { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ES2022 },
    host,
  );
  return {
    file: program.getSourceFile(FILE_NAME)!,
    checker: program.getTypeChecker(),
  };
}

function callsIn(file: ts.SourceFile): readonly ts.CallExpression[] {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return calls;
}

function indexes(call: ts.CallExpression, checker?: ts.TypeChecker): number[] {
  return [...sourceArgumentIndexes(call, checker)].sort((left, right) => left - right);
}

describe('source argument classification', () => {
  it('recognizes source-consuming Streamix APIs without type information', () => {
    const file = ts.createSourceFile(
      'known.ts',
      `pipe(count, operator); write(count, value); concat(first, second); send(count); atomRef(count);`,
      ts.ScriptTarget.Latest,
      true,
    );
    const [pipe, write, concat, send, atomRef] = callsIn(file);

    expect(indexes(pipe!)).toEqual([0]);
    expect(indexes(write!)).toEqual([0]);
    expect(indexes(concat!)).toEqual([0, 1]);
    expect(indexes(send!)).toEqual([]);
    expect(indexes(atomRef!)).toEqual([0]);
  });

  it('does not treat member calls named like free source APIs as source positions', () => {
    const file = ts.createSourceFile(
      'members.ts',
      `atom.set(value); scope.get(key); stream.read(chunk); map.write(entry); Array.from(items); items.concat(more);`,
      ts.ScriptTarget.Latest,
      true,
    );
    for (const call of callsIn(file)) {
      expect(indexes(call)).withContext(call.getText(file)).toEqual([]);
    }
  });

  it('recognizes source arguments structurally in nested expressions', () => {
    const file = ts.createSourceFile(
      'nested.ts',
      `pipe(condition ? first : second, operator); send(condition ? first : second);`,
      ts.ScriptTarget.Latest,
      true,
    );
    const [pipe, send] = callsIn(file);
    const pipeConditional = pipe!.arguments[0] as ts.ConditionalExpression;
    const sendConditional = send!.arguments[0] as ts.ConditionalExpression;

    expect(isSourceArgument(pipeConditional.whenTrue)).toBeTrue();
    expect(isSourceArgument(sendConditional.whenTrue)).toBeFalse();
  });

  it('uses parameter types to protect user-defined source methods', () => {
    const { file, checker } = createProgram(`
      interface IterableLike { [Symbol.asyncIterator](): any; }
      interface Readable<T> extends IterableLike {
        readonly type: 'atom';
        readonly value: T;
        subscribe(): void;
      }
      interface Writable<T> extends Readable<T> { next(value: T): void; }
      type DependencySource<T> = { readonly value: T; subscribe(): void };
      declare const count: Writable<number>;
      declare function sendTyped(source: Readable<number>): void;
      declare function sendValue(value: number): void;
      declare function sendGeneric<T>(value: T): void;
      declare function sendDependency(source: DependencySource<number>): void;
      declare function sendUnion(value: Readable<number> | number): void;
      declare function sendIterable(source: IterableLike): void;
      declare function sendConfig(config: { value: string; extra: number }): void;
      declare function makeConfig(value: number): { value: string; extra: number };
      sendTyped(count); sendValue(count); sendGeneric(count);
      sendDependency(count); sendUnion(count); sendIterable(count);
      sendConfig(makeConfig(count));
    `);
    const calls = callsIn(file);

    expect(indexes(calls[0]!, checker)).toEqual([0], 'Readable parameter');
    expect(indexes(calls[1]!, checker)).toEqual([], 'number parameter');
    expect(indexes(calls[2]!, checker)).toEqual([0], 'inferred generic parameter');
    expect(indexes(calls[3]!, checker)).toEqual([0], 'DependencySource parameter');
    expect(indexes(calls[4]!, checker)).toEqual([], 'source-or-value union');
    expect(indexes(calls[5]!, checker)).toEqual([0], 'source-only structural parameter');
    expect(indexes(calls[6]!, checker)).toEqual([], 'ordinary value-object parameter');
    expect(indexes(calls[7]!, checker)).toEqual([], 'nested value factory argument');
    expect(isSourceArgument(
      (calls[0]!.arguments[0] as ts.Identifier),
      checker,
    )).toBeTrue();
    expect(isSourceArgument(
      (calls[1]!.arguments[0] as ts.Identifier),
      checker,
    )).toBeFalse();
  });
});
