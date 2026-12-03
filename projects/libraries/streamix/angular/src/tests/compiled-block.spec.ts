import { atom } from '@epikodelabs/streamix';
import {
  ɵcreateSxCompiledBlock,
  ɵcreateSxFragmentRange,
  ɵsxReadLocal,
} from '../lib';

idescribe('compiled sx block runtime', () => {
  it('cleans up a partial subscription and preserves the initial update error', async () => {
    const source = atom(1);
    const node = document.createElement('span');
    const host = document.createElement('div');
    const updateFailure = new Error('initial update failed');
    const cleanupFailure = new Error('cleanup failed');
    const report = spyOn(console, 'error');
    let stop: (() => void) | undefined;
    let writes = 0;
    const destroy = jasmine.createSpy('destroy').and.callFake(async () => {
      stop?.();
      node.remove();
      throw cleanupFailure;
    });

    expect(() => ɵcreateSxCompiledBlock(node, node, () => {
      host.appendChild(node);
      stop = source.subscribe(() => { writes++; });
      throw updateFailure;
    }, {}, destroy)).toThrow(updateFailure);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(source.subscriberCount).toBe(0);
    expect(host.childNodes.length).toBe(0);
    const writesAfterConstruction = writes;
    source.next(2);
    expect(writes).toBe(writesAfterConstruction);
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(report).toHaveBeenCalledWith(
      '[streamix] A block construction resource failed to destroy.', cleanupFailure,
    );
    await source.dispose();
  });

  it('refreshes an installed body without recreating its DOM node', () => {
    const span = document.createElement('span');
    let outer = 'One';
    let invoked = 0;
    const block = ɵcreateSxCompiledBlock(span, span, () => {
      invoked += 1;
      span.title = outer;
    }, {});
    expect(span.title).toBe('One');
    outer = 'Two';
    block.refresh?.();
    expect(span.title).toBe('Two');
    expect(invoked).toBe(2);
    expect(block.first).toBe(span);
  });

  it('builds fragments in the supplied owner document', () => {
    const iframe = document.body.appendChild(document.createElement('iframe'));
    try {
      const doc = iframe.contentDocument!;
      const span = doc.createElement('span');
      const range = ɵcreateSxFragmentRange([span]);

      expect(range.fragment.ownerDocument).toBe(doc);
      expect(range.first).toBe(span);
      expect(range.last).toBe(span);
    } finally {
      iframe.remove();
    }
  });

  it('uses an explicit document for an empty fragment', () => {
    const iframe = document.body.appendChild(document.createElement('iframe'));
    try {
      const doc = iframe.contentDocument!;
      const range = ɵcreateSxFragmentRange([], doc);

      expect(range.fragment.ownerDocument).toBe(doc);
      expect(range.first).toBe(range.last);
      expect(range.first.nodeType).toBe(Node.COMMENT_NODE);
    } finally {
      iframe.remove();
    }
  });

  it('updates compiler-created nodes directly', () => {
    const span = document.createElement('span');
    const text = document.createTextNode('');
    span.appendChild(text);

    const range = ɵcreateSxFragmentRange([span]);

    const block = ɵcreateSxCompiledBlock(
      range.first,
      range.last,
      context => {
        text.data = String(
          ɵsxReadLocal(context, 'user.name') ?? '',
        );
      },
      {
        user: { name: 'Ada' },
      },
    );

    expect(span.textContent).toBe('Ada');

    block.update({
      user: { name: 'Grace' },
    });

    expect(span.textContent).toBe('Grace');
  });
});
import { idescribe } from '../../../src/tests/env.spec';
