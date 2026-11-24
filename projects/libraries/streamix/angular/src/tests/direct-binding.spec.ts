import { atom } from '@epikodelabs/streamix';
import { benchmarkDirectText } from '../../benchmarks/direct-text.benchmark';
import { keyedReorderCase } from '../../benchmarks/keyed-reorder.benchmark';

import { createBindingTable, ɵsxStyle, ɵsxStyleMap } from '../lib/binding-table';
import {
  bindAttribute,
  bindClass,
  bindClassMap,
  bindProperty,
  bindStyle,
  bindStyleMap,
  bindText,
} from '../lib/direct-binding';
import {
  RendererScheduler,
  type CancelRender,
  type RenderScheduler,
} from '../lib/render-scheduler';

class ManualFrameScheduler implements RenderScheduler {
  private callback?: () => void;

  schedule(callback: () => void): CancelRender {
    this.callback = callback;

    return () => {
      if (this.callback === callback) {
        this.callback = undefined;
      }
    };
  }

  flush(): void {
    const callback = this.callback;
    this.callback = undefined;
    callback?.();
  }
}

idescribe('Angular renderer benchmarks', () => {
  it('accepts zero iterations', () => {
    expect(benchmarkDirectText(0)).toBeGreaterThanOrEqual(0);
  });

  it('moves existing rows in a fragment during keyed reorders', () => {
    const insertBefore = spyOn(DocumentFragment.prototype, 'insertBefore').and.callThrough();
    const benchmark = keyedReorderCase(4).setup();
    try {
      insertBefore.calls.reset();
      benchmark.run(1);
      expect(insertBefore).toHaveBeenCalledTimes(1);
      const fragment = insertBefore.calls.mostRecent().object;
      if (!(fragment instanceof DocumentFragment)) throw new Error('Expected a keyed move in a document fragment.');
      expect(Array.from(fragment.children, row => row.textContent))
        .toEqual(['row-3', 'row-0', 'row-1', 'row-2']);
    } finally {
      benchmark.destroy();
    }
  });
});

describe('direct bindings', () => {
  it('coalesces many bindings through one renderer scheduler', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);

    const a = atom(0);
    const b = atom('a');
    const ta = document.createTextNode('');
    const tb = document.createTextNode('');

    const ba = bindText(a, ta, { scheduler });
    const bb = bindText(b, tb, { scheduler });

    a.set(1);
    a.set(2);
    b.set('b');

    expect(ta.textContent).toBe('0');
    expect(tb.textContent).toBe('a');
    expect(scheduler.pendingCount).toBe(2);

    frame.flush();

    expect(ta.textContent).toBe('2');
    expect(tb.textContent).toBe('b');

    ba.destroy();
    bb.destroy();
  });

  it('releases its scheduler slot if source subscription fails', async () => {
    const scheduler = new RendererScheduler(new ManualFrameScheduler());
    const source = atom(0, { maxSubscribers: 0 });
    const initial = scheduler.register(() => {});
    initial.destroy();
    try {
      expect(() => bindText(source, document.createTextNode(''), { scheduler }))
        .toThrowError(/Maximum subscriber limit/);
      const next = scheduler.register(() => {});
      expect(next.id).toBe(initial.id);
      next.destroy();
    } finally {
      await source.dispose();
    }
  });

  it('writes properties directly', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const value = atom('first');
    const input = document.createElement('input');

    const binding = bindProperty(value, input, 'value', { scheduler });

    expect(input.value).toBe('first');
    expect(scheduler.pendingCount).toBe(0);

    value.set('second');
    frame.flush();

    expect(input.value).toBe('second');

    binding.destroy();
  });

  it('writes attributes directly', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const value = atom<unknown>('button');
    const element = document.createElement('div');

    const binding = bindAttribute(value, element, 'role', { scheduler });

    expect(element.getAttribute('role')).toBe('button');

    value.set(null);
    frame.flush();

    expect(element.hasAttribute('role')).toBeFalse();

    binding.destroy();
  });

  it('toggles classes directly', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const active = atom(false);
    const element = document.createElement('div');

    const binding = bindClass(active, element, 'active', { scheduler });

    expect(element.classList.contains('active')).toBeFalse();

    active.set(true);
    frame.flush();

    expect(element.classList.contains('active')).toBeTrue();

    binding.destroy();
  });


  it('refuses unsanitized HTML and URL sinks without the unsafe opt-in', () => {
    const value = atom('<b>trusted</b>');
    const div = document.createElement('div');

    expect(() => bindProperty(value, div, 'innerHTML'))
      .toThrowError(/unsafe: true/);
    expect(() => bindAttribute(value, div, 'href'))
      .toThrowError(/unsafe: true/);
    expect(() => bindAttribute(value, div, 'SRC'))
      .toThrowError(/unsafe: true/);

    const property = bindProperty(value, div, 'innerHTML', { unsafe: true });
    expect(div.innerHTML).toBe('<b>trusted</b>');
    property.destroy();

    const anchor = document.createElement('a');
    const attribute = bindAttribute(value, anchor, 'href', { unsafe: true });
    expect(anchor.getAttribute('href')).toBe('<b>trusted</b>');
    attribute.destroy();
    value.dispose();
  });

  it('diffs class maps directly', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const classes = atom<Record<string, unknown>>({ active: true, stale: false });
    const element = document.createElement('div');
    element.classList.add('static');

    const binding = bindClassMap(classes, element, { scheduler });

    expect(element.classList.contains('static')).toBeTrue();
    expect(element.classList.contains('active')).toBeTrue();
    expect(element.classList.contains('stale')).toBeFalse();

    classes.set({ fresh: true, active: false });
    frame.flush();

    expect(element.classList.contains('static')).toBeTrue();
    expect(element.classList.contains('active')).toBeFalse();
    expect(element.classList.contains('stale')).toBeFalse();
    expect(element.classList.contains('fresh')).toBeTrue();

    binding.destroy();
  });

  it('writes styles directly', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const width = atom<unknown>('10px');
    const element = document.createElement('div');

    const binding = bindStyle(width, element, 'width', { scheduler });

    expect(element.style.width).toBe('10px');

    width.set('20px');
    frame.flush();

    expect(element.style.width).toBe('20px');

    binding.destroy();
  });



  it('normalizes camelCase direct style names', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const origin = atom<unknown>('top center');
    const element = document.createElement('div');

    const binding = bindStyle(origin, element, 'transformOrigin', { scheduler });

    expect(element.style.transformOrigin).toBe('center top');

    origin.set('bottom center');
    frame.flush();

    expect(element.style.transformOrigin).toBe('center bottom');
    binding.destroy();
  });

  it('diffs style maps directly', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const styles = atom<Record<string, unknown>>({
      transform: 'scale(0.75)',
      transformOrigin: 'center center',
    });
    const element = document.createElement('div');
    element.style.color = 'red';

    const binding = bindStyleMap(styles, element, { scheduler });

    expect(element.style.transform).toBe('scale(0.75)');
    expect(element.style.transformOrigin).toBe('center center');
    expect(element.style.color).toBe('red');

    styles.set({ transform: 'scale(0.5)' });
    frame.flush();

    expect(element.style.transform).toBe('scale(0.5)');
    expect(element.style.transformOrigin).toBe('');
    expect(element.style.color).toBe('red');

    binding.destroy();
  });

  it('rejects resource-bearing and custom properties in imperative and compiled style bindings', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const element = document.createElement('div');
    element.style.opacity = '0.5';
    const value = atom<unknown>('none');
    for (const property of [
      'backgroundImage', '-webkit-mask-image', 'WebkitMaskImage',
      'webkitMaskBoxImageSource', 'border-image-source', 'shapeOutside',
      'content', 'maskBorderSource', '--image',
    ]) {
      const styles = atom({ opacity: '1', [property]: 'none' });
      const table = createBindingTable(2, scheduler);
      expect(() => bindStyle(value, element, property, { scheduler }))
        .withContext(property).toThrowError(/URL-bearing CSS/);
      expect(() => bindStyleMap(styles, element, { scheduler }))
        .withContext(property).toThrowError(/URL-bearing CSS/);
      expect(() => ɵsxStyle(table, 0, element, property, value))
        .withContext(property).toThrowError(/URL-bearing CSS/);
      expect(() => ɵsxStyleMap(table, 1, element, styles))
        .withContext(property).toThrowError(/URL-bearing CSS/);
      expect(element.style.opacity).toBe('0.5');
      table.destroy();
      styles.dispose();
    }
    value.dispose();
  });
  it('stringifies booleans for Angular attribute-style bindings', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const title = atom<unknown>(true);
    const element = document.createElement('div');
    const binding = bindAttribute(title, element, 'title', { scheduler });
    expect(element.getAttribute('title')).toBe('true');
    title.set(false);
    frame.flush();
    expect(element.getAttribute('title')).toBe('false');
    title.set(null);
    frame.flush();
    expect(element.hasAttribute('title')).toBeFalse();
    binding.destroy();
  });

});
import { idescribe } from '../../../src/tests/env.spec';
