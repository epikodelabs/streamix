import {
  ɵcreateSxCompiledBlock,
  ɵcreateSxFragmentRange,
  ɵsxReadLocal,
} from '../lib';

idescribe('compiled sx block runtime', () => {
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
