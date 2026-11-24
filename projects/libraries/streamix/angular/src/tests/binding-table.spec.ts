import { atom } from '@epikodelabs/streamix';

import {
  createBindingTable,
  ɵsxAttribute,
  ɵsxClass,
  ɵsxClassMap,
  ɵsxListener,
  ɵsxProperty,
  ɵsxStyle,
  ɵsxStyleMap,
  ɵsxText,
  ɵsxTextNode,
} from '../lib/binding-table';
import {
  RendererScheduler,
  type CancelRender,
  type RenderScheduler,
} from '../lib/render-scheduler';
import { setSxRenderErrorSink } from '../lib/error-delivery';

class ManualFrameScheduler implements RenderScheduler {
  callback?: () => void;
  scheduleCount = 0;

  schedule(callback: () => void): CancelRender {
    this.scheduleCount += 1;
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

idescribe('SxBindingTable', () => {
  it('writes initial values synchronously', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(2, scheduler);

    const count = atom(1);
    const disabled = atom(false);

    const text = document.createTextNode('');
    const button = document.createElement('button');

    ɵsxText(table, 0, text, count);
    ɵsxProperty(table, 1, button, 'disabled', disabled);

    expect(text.textContent).toBe('1');
    expect(button.disabled).toBeFalse();
    expect(table.pendingCount).toBe(0);
    expect(frame.scheduleCount).toBe(0);

    table.destroy();
  });

  it('creates a missing interpolation text node only for an empty container', () => {
    const table = createBindingTable(2);
    const source = atom('hi');

    const empty = document.createElement('p');
    ɵsxTextNode(table, 0, empty, source);
    expect(empty.textContent).toBe('hi');

    const mixed = document.createElement('p');
    mixed.appendChild(document.createElement('b'));
    expect(() => ɵsxTextNode(table, 1, mixed, source))
      .toThrowError(/authored position cannot be recovered/);
    expect(mixed.childNodes.length).toBe(1);

    table.destroy();
    source.dispose();
  });

  it('protects later authored text when an earlier interpolation node is missing', () => {
    const table = createBindingTable(1);
    const source = atom('updated');
    const mixed = document.createElement('p');
    mixed.innerHTML = '<!--hydration--><b>label</b>trailing text';
    expect(() => ɵsxTextNode(table, 0, mixed, source, 0, 0))
      .toThrowError(/authored position cannot be recovered/);
    expect(mixed.textContent).toBe('labeltrailing text');

    const interpolation = document.createTextNode('');
    mixed.insertBefore(interpolation, mixed.querySelector('b'));
    ɵsxTextNode(table, 0, mixed, source, 0, 0);
    expect(interpolation.data).toBe('updated');
    expect(mixed.textContent).toBe('updatedlabeltrailing text');
    table.destroy();
    source.dispose();
  });

  it('uses one table scheduler entry for many dirty slots', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(3, scheduler);

    const a = atom(0);
    const b = atom('a');
    const active = atom(false);

    const textA = document.createTextNode('');
    const textB = document.createTextNode('');
    const div = document.createElement('div');

    ɵsxText(table, 0, textA, a);
    ɵsxText(table, 1, textB, b);
    ɵsxClass(table, 2, div, 'active', active);

    a.set(1);
    a.set(2);
    b.set('b');
    active.set(true);

    expect(table.pendingCount).toBe(3);
    expect(frame.scheduleCount).toBe(1);

    frame.flush();

    expect(textA.textContent).toBe('2');
    expect(textB.textContent).toBe('b');
    expect(div.classList.contains('active')).toBeTrue();

    table.destroy();
  });

  it('refreshes contextual expressions on a reused keyed row without subscribing twice', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(1, scheduler);
    const suffix = atom('!');
    const span = document.createElement('span');
    let currentRow = { name: 'First' };

    table.bindExpression(
      0, [suffix], () => currentRow.name + suffix.value,
      value => { span.title = value; },
    );
    expect(span.title).toBe('First!');
    expect(suffix.subscriberCount).toBe(1);

    currentRow = { name: 'Second' };
    table.refreshExpression(0);
    expect(span.title).toBe('Second!');
    expect(suffix.subscriberCount).toBe(1);

    suffix.set('?');
    frame.flush();
    expect(span.title).toBe('Second?');

    currentRow = { name: 'Third' };
    table.refreshExpression(0);
    expect(span.title).toBe('Third?');

    table.destroy();
    expect(suffix.subscriberCount).toBe(0);
    expect(() => table.refreshExpression(0)).toThrowError(/destroyed/);
  });

  it('binds the retained emission of a source disposed before setup', async () => {
    const table = createBindingTable(1);
    const completed = atom('final');
    await completed.dispose();
    expect(completed.disposed).toBeTrue();
    try {
      const text = document.createTextNode('');
      ɵsxText(table, 0, text, completed);
      expect(text.textContent).toBe('final');
    } finally {
      table.destroy();
    }
  });

  it('recovers an expression slot after a failed dependency emits a valid value', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const errors: unknown[] = [];
    setSxRenderErrorSink(error => { errors.push(error); });
    const table = createBindingTable(1, scheduler);
    const source = atom(1);
    try {
      let latest: number | undefined;
      table.bindExpression(0, [source], () => source.value * 2, value => { latest = value; });
      expect(latest).toBe(2);

      source.fail(new Error('boom'));
      frame.flush();
      expect(errors.length).toBe(1);

      // A healthy emission clears the stored slot failure and re-renders.
      source.next(5);
      frame.flush();
      expect(latest).toBe(10);
      expect(errors.length).toBe(1);
    } finally {
      table.destroy();
      setSxRenderErrorSink(undefined);
    }
  });

  it('rejects manual refresh of non-expression slots', () => {
    const table = createBindingTable(1);
    const source = atom(1);
    const text = document.createTextNode('');
    ɵsxText(table, 0, text, source);
    expect(() => table.refreshExpression(0)).toThrowError(/non-expression/);
    table.destroy();
  });

  it('supports all compiler instructions', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(4, scheduler);

    const value = atom('hello');
    const role = atom<unknown>('button');
    const active = atom(false);
    const width = atom<unknown>('10px');

    const input = document.createElement('input');
    const div = document.createElement('div');

    ɵsxProperty(table, 0, input, 'value', value);
    ɵsxAttribute(table, 1, div, 'role', role);
    ɵsxClass(table, 2, div, 'active', active);
    ɵsxStyle(table, 3, div, 'width', width);

    value.set('world');
    role.set(null);
    active.set(true);
    width.set('20px');

    frame.flush();

    expect(input.value).toBe('world');
    expect(div.hasAttribute('role')).toBeFalse();
    expect(div.classList.contains('active')).toBeTrue();
    expect(div.style.width).toBe('20px');

    table.destroy();
  });

  it('isolates a throwing slot writer and flushes sibling slots', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(2, scheduler);
    spyOn(console, 'error');

    const count = atom(1);
    const label = atom('a');

    const text = document.createTextNode('');
    const span = document.createElement('span');

    table.bind(0, count, value => {
      if (value === 2) {
        throw new Error('write failed');
      }
      text.textContent = String(value);
    });
    table.bind(1, label, value => {
      span.textContent = String(value);
    });

    count.set(2);
    label.set('b');

    frame.flush();

    expect(text.textContent).toBe('1');
    expect(span.textContent).toBe('b');
    expect(console.error).toHaveBeenCalledTimes(1);

    // The slot keeps its previous rendered value, so a later emission
    // retries the write.
    count.set(3);

    frame.flush();

    expect(text.textContent).toBe('3');
    expect(console.error).toHaveBeenCalledTimes(1);

    table.destroy();
  });

  it('rejects invalid slots', () => {
    const table = createBindingTable(1);
    const source = atom(1);
    const text = document.createTextNode('');

    expect(() => ɵsxText(table, 1, text, source)).toThrowError(RangeError);

    table.destroy();
  });



  it('supports a dynamic class-map instruction', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(1, scheduler);
    const classes = atom<Record<string, unknown>>({ active: true, stale: false });
    const div = document.createElement('div');
    div.classList.add('static');

    ɵsxClassMap(table, 0, div, classes);

    expect(div.classList.contains('static')).toBeTrue();
    expect(div.classList.contains('active')).toBeTrue();
    expect(div.classList.contains('stale')).toBeFalse();

    classes.set({ fresh: true, active: false });
    frame.flush();

    expect(div.classList.contains('static')).toBeTrue();
    expect(div.classList.contains('active')).toBeFalse();
    expect(div.classList.contains('stale')).toBeFalse();
    expect(div.classList.contains('fresh')).toBeTrue();

    table.destroy();
  });

  it('requires a new class-map reference to observe in-place changes', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(1, scheduler);
    const classes = { active: true };
    const source = atom(classes);
    const div = document.createElement('div');
    ɵsxClassMap(table, 0, div, source);
    expect(div.classList.contains('active')).toBeTrue();

    classes.active = false;
    source.set(classes);
    frame.flush();
    expect(div.classList.contains('active')).toBeTrue();

    source.set({ ...classes });
    frame.flush();
    expect(div.classList.contains('active')).toBeFalse();
    table.destroy();
  });

  it('releases class-map ownership when a compiled table is replaced', () => {
    const first = atom<Record<string, unknown>>({ active: true });
    const second = atom<Record<string, unknown>>({});
    const div = document.createElement('div');
    div.classList.add('static');
    const firstTable = createBindingTable(1);

    ɵsxClassMap(firstTable, 0, div, first);
    expect(div.classList.contains('active')).toBeTrue();

    firstTable.destroy();
    const secondTable = createBindingTable(1);
    ɵsxClassMap(secondTable, 0, div, second);

    expect(div.classList.contains('active')).toBeFalse();
    expect(div.classList.contains('static')).toBeTrue();
    secondTable.destroy();
  });

  it('supports a dynamic style-map instruction', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(1, scheduler);
    const styles = atom<Record<string, unknown>>({ transform: 'scale(1)', opacity: '0.8' });
    const div = document.createElement('div');

    ɵsxStyleMap(table, 0, div, styles);

    expect(div.style.transform).toBe('scale(1)');
    expect(div.style.opacity).toBe('0.8');

    styles.set({ transform: 'scale(0.5)' });
    frame.flush();

    expect(div.style.transform).toBe('scale(0.5)');
    expect(div.style.opacity).toBe('');

    table.destroy();
  });

  it('requires a new style-map reference to observe in-place changes', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(1, scheduler);
    const styles = { color: 'red' };
    const source = atom(styles);
    const div = document.createElement('div');
    ɵsxStyleMap(table, 0, div, source);
    expect(div.style.color).toBe('red');

    styles.color = 'blue';
    source.set(styles);
    frame.flush();
    expect(div.style.color).toBe('red');

    source.set({ ...styles });
    frame.flush();
    expect(div.style.color).toBe('blue');
    table.destroy();
  });

  it('releases style-map ownership when a compiled table is replaced', () => {
    const first = atom<Record<string, unknown>>({ opacity: '0.5' });
    const second = atom<Record<string, unknown>>({});
    const div = document.createElement('div');
    div.style.color = 'red';
    const firstTable = createBindingTable(1);

    ɵsxStyleMap(firstTable, 0, div, first);
    expect(div.style.opacity).toBe('0.5');

    firstTable.destroy();
    const secondTable = createBindingTable(1);
    ɵsxStyleMap(secondTable, 0, div, second);

    expect(div.style.opacity).toBe('');
    expect(div.style.color).toBe('red');
    secondTable.destroy();
  });

  it('installs listeners and removes them on destroy and unbind', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(2, scheduler);
    const button = document.createElement('button');
    document.body.appendChild(button);
    let clicks = 0;

    ɵsxListener(table, 0, button, 'click', () => {
      clicks += 1;
    });
    ɵsxListener(table, 1, button, 'click', () => {
      clicks += 1;
    });

    button.click();
    expect(clicks).toBe(2);

    // Re-binding a slot replaces its listener without doubling it.
    ɵsxListener(table, 1, button, 'click', () => {
      clicks += 1;
    });
    button.click();
    expect(clicks).toBe(4);

    table.unbind(0);
    button.click();
    expect(clicks).toBe(5);

    table.destroy();

    // Destroying twice must not throw or remove anything twice.
    table.destroy();
    button.click();
    expect(clicks).toBe(5);

    button.remove();
  });

  it('attaches no listeners while server rendering', () => {
    const frame = new ManualFrameScheduler();
    const scheduler = new RendererScheduler(frame);
    const table = createBindingTable(1, scheduler);
    const button = document.createElement('button');
    document.body.appendChild(button);
    let clicks = 0;

    ɵsxListener(
      table,
      0,
      button,
      'click',
      () => {
        clicks += 1;
      },
      undefined,
      true,
    );

    button.click();
    expect(clicks).toBe(0);

    table.destroy();
    button.remove();
  });
});
import { idescribe } from '../../../src/tests/env.spec';
