import '@angular/compiler';
import { DOCUMENT } from '@angular/common';
import { Component, ElementRef, ErrorHandler, inject } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideServerRendering, renderApplication } from '@angular/platform-server';
import { atom, flow } from '@epikodelabs/streamix';
import { ɵcreateSxFragmentRange } from '../../lib/compiled-block';
import { ɵsxViewSource } from '../../lib/view-value';
import { transformAngularComponentTemplate } from '../../../compiler/src/build-transform';

describe('Angular pending SSR markup', () => {
  it('uses the Angular server document for a multi-node fragment', async () => {
    @Component({ selector: 'sx-fragment', standalone: true, template: '' })
    class FragmentFixture {
      private readonly document = inject(DOCUMENT);
      private readonly host = inject<ElementRef<Element>>(ElementRef).nativeElement;

      ngAfterViewInit() {
        const document = this.document;
        const legacyGlobal = Reflect.get(globalThis, 'document');
        expect(legacyGlobal).toBeUndefined();
        const first = document.createElement('span');
        const last = document.createElement('span');
        first.textContent = 'first';
        last.textContent = 'last';
        const range = ɵcreateSxFragmentRange([first, last]);
        expect(range.fragment.ownerDocument).toBe(document);
        this.host.appendChild(range.fragment);
      }
    }
    const html = await renderApplication(context => bootstrapApplication(FragmentFixture, {
      providers: [provideServerRendering()],
    }, context), {
      document: '<sx-fragment></sx-fragment>',
      url: 'http://localhost/',
      allowedHosts: ['localhost'],
    });
    expect(html).toContain('<span>first</span><span>last</span>');
  });

  it('renders generated interpolation and native-binding fallbacks without a sentinel', async () => {
    const compiled = transformAngularComponentTemplate(
      '<output>{{ count.value + "!" }}</output><button [disabled]="count.value">Run</button>',
      'pending.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );
    class PendingFixture {
      readonly count = atom<string>();
      readonly __streamixViewSource = ɵsxViewSource;
    }
    Component({ selector: 'sx-pending', standalone: true, template: compiled.template })(PendingFixture);
    const html = await renderApplication(context => bootstrapApplication(PendingFixture, {
      providers: [provideServerRendering()],
    }, context), {
      document: '<sx-pending></sx-pending>',
      url: 'http://localhost/',
      allowedHosts: ['localhost'],
    });
    expect(html).toContain('<output></output>');
    expect(html).not.toContain('disabled="');
    expect(html).not.toContain('streamix.noInitialValue');
  });

  it('renders an initialized source value during server rendering', async () => {
    const compiled = transformAngularComponentTemplate(
      '<output>{{ count.value }}</output>',
      'ready.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );
    class ReadyFixture {
      readonly __streamixViewSource = ɵsxViewSource;
      readonly count = atom('ready');
    }
    Component({ selector: 'sx-ready', standalone: true, template: compiled.template })(ReadyFixture);

    const html = await renderApplication(context => bootstrapApplication(ReadyFixture, {
      providers: [provideServerRendering()],
    }, context), {
      document: '<sx-ready></sx-ready>',
      url: 'http://localhost/',
      allowedHosts: ['localhost'],
    });

    expect(html).toContain('<output>ready</output>');
  });

  it('reports an errored source through ErrorHandler and never renders stale markup', async () => {
    const compiled = transformAngularComponentTemplate(
      '<output>{{ count.value }}</output>',
      'failed.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );
    const handled: unknown[] = [];
    class CapturingErrorHandler {
      handleError(error: unknown): void { handled.push(error); }
    }
    class FailedFixture {
      readonly __streamixViewSource = ɵsxViewSource;
      readonly count = atom<string>('stale', { terminateOnError: true });
      constructor() {
        this.count.fail(new Error('source failed'));
      }
    }
    Component({ selector: 'sx-failed', standalone: true, template: compiled.template })(FailedFixture);

    const html = await renderApplication(context => bootstrapApplication(FailedFixture, {
      providers: [
        provideServerRendering(),
        { provide: ErrorHandler, useClass: CapturingErrorHandler },
      ],
    }, context), {
      document: '<sx-failed></sx-failed>',
      url: 'http://localhost/',
      allowedHosts: ['localhost'],
    });

    expect(html).toContain('<output></output>');
    expect(html).not.toContain('stale');
    expect(handled.some(error => (error as Error)?.message === 'source failed')).toBeTrue();
  });

  it('renders the retained value of a completed flow during server rendering', async () => {
    const completed = flow(['retained']);
    try {
      for await (const value of completed) expect(value).toBe('retained');
      const compiled = transformAngularComponentTemplate('<output>{{ count.value }}</output>', 'completed.html', {
        resolveReactiveSource: path => path === 'count' ? 'count' : undefined,
      });
      class CompletedFixture {
        readonly __streamixViewSource = ɵsxViewSource;
        readonly count = completed;
      }
      Component({ selector: 'sx-completed', standalone: true, template: compiled.template })(CompletedFixture);
      const html = await renderApplication(context => bootstrapApplication(CompletedFixture, {
        providers: [provideServerRendering()],
      }, context), {
        document: '<sx-completed></sx-completed>',
        url: 'http://localhost/',
        allowedHosts: ['localhost'],
      });
      expect(html).toContain('<output>retained</output>');
    } finally {
      await completed.dispose();
    }
  });

  it('renders the retained value of a completed source after disposal', async () => {
    const compiled = transformAngularComponentTemplate(
      '<output>{{ count.value }}</output>',
      'disposed.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );
    class DisposedFixtureComponent {
      readonly __streamixViewSource = ɵsxViewSource;
      readonly count = atom('retained');
      constructor() {
        void this.count.dispose();
      }
    }
    Component({ selector: 'sx-disposed', standalone: true, template: compiled.template })(DisposedFixtureComponent);

    const html = await renderApplication(context => bootstrapApplication(DisposedFixtureComponent, {
      providers: [provideServerRendering()],
    }, context), {
      document: '<sx-disposed></sx-disposed>',
      url: 'http://localhost/',
      allowedHosts: ['localhost'],
    });

    expect(html).toContain('<output>retained</output>');
  });

  it('renders empty for a completed source that never produced a value', async () => {
    const compiled = transformAngularComponentTemplate(
      '<output>{{ count.value }}</output>',
      'completed-empty.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );
    const handled: unknown[] = [];
    class CapturingErrorHandler {
      handleError(error: unknown): void { handled.push(error); }
    }
    class EmptyCompletedFixtureComponent {
      readonly __streamixViewSource = ɵsxViewSource;
      readonly count = atom<string>();
      constructor() {
        void this.count.dispose();
      }
    }
    Component({ selector: 'sx-completed-empty', standalone: true, template: compiled.template })(EmptyCompletedFixtureComponent);

    const html = await renderApplication(context => bootstrapApplication(EmptyCompletedFixtureComponent, {
      providers: [
        provideServerRendering(),
        { provide: ErrorHandler, useClass: CapturingErrorHandler },
      ],
    }, context), {
      document: '<sx-completed-empty></sx-completed-empty>',
      url: 'http://localhost/',
      allowedHosts: ['localhost'],
    });

    expect(html).toContain('<output></output>');
    expect(handled).toEqual([]);
  });
});
