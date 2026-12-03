import { atom } from '@epikodelabs/streamix';
import { ɵsxViewSource } from '../../src/lib/view-value';
import { transformAngularComponentTemplate } from './build-transform';
import { installSxLifecycleIntoComponentSource } from './install-lifecycle';

describe('Angular pending SSR fallbacks', () => {
  const options = { resolveReactiveSource: (path: string) => ['count', 'total'].includes(path) ? path : undefined };

  it('guards interpolation expressions before evaluating pending dependencies', () => {
    const result = transformAngularComponentTemplate('<output>{{ count + total }}</output>', 'pending.html', options);
    const expression = /{{ ([\s\S]*?) }}/.exec(result.template)![1];
    const evaluate = new Function('count', 'total', '__streamixViewSource', `return ${expression};`);
    const count = atom<number>();
    const total = atom(2);
    expect(evaluate(count, total, ɵsxViewSource)).toBeUndefined();
    count.next(3);
    expect(evaluate(count, total, ɵsxViewSource)).toBe(5);
    count.dispose();
    total.dispose();
  });

  it('reads a disposed source through safeValue in the generated guard', async () => {
    const result = transformAngularComponentTemplate('<output>{{ count }}</output>', 'pending.html', options);
    const expression = /{{ ([\s\S]*?) }}/.exec(result.template)![1];
    const evaluate = new Function('count', '__streamixViewSource', `return ${expression};`);
    const completed = atom(7);
    await completed.dispose();
    expect(completed.disposed).toBeTrue();

    // A disposed atom's `.value` throws; the generated guard and expression
    // must use `safeValue` and keep rendering the final emission.
    expect(evaluate(completed, ɵsxViewSource)).toBe(7);
  });

  it('surfaces the original failure from a terminated source even with a pending sibling', () => {
    const result = transformAngularComponentTemplate('<output>{{ count + total }}</output>', 'pending.html', options);
    const expression = /{{ ([\s\S]*?) }}/.exec(result.template)![1];
    const evaluate = new Function('count', 'total', '__streamixViewSource', `return ${expression};`);
    const count = atom<number>();
    const total = atom(2, { terminateOnError: true });
    const failure = new Error('failed source');
    try {
      total.fail(failure);
      expect(total.disposed).toBeTrue();
      expect(() => evaluate(count, total, ɵsxViewSource)).toThrow(failure);
    } finally {
      count.dispose();
      total.dispose();
    }
  });

  it('installs the view reader used by the generated template', () => {
    const result = transformAngularComponentTemplate('<output>{{ count }}</output>', 'pending.html', options);
    const installed = installSxLifecycleIntoComponentSource('export class View {}', {
      inlineSetup: result.setup,
      sourceReferenceFields: result.sourceReferenceFields,
    });
    expect(installed.source).toContain('public readonly __streamixViewSource = ɵsxViewSource');
    expect(installed.source).toMatch(/import \{[^}]*ɵsxViewSource[^}]*\} from "@epikodelabs\/streamix\/angular"/);
    expect(installed.source).not.toContain('__streamixNoInitialValue');
  });

  it('rejects an authored member that would replace the view reader', () => {
    expect(() => installSxLifecycleIntoComponentSource('export class View { __streamixViewSource = null; }', {
      sourceReferenceFields: ['count'],
    })).toThrowError(/reserved for generated Streamix template reads/);
  });
});
