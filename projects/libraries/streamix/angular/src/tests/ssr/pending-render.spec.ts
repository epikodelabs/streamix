import '@angular/compiler';
import { Component, ErrorHandler } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { provideServerRendering, renderApplication } from '@angular/platform-server';
import { atom } from '@epikodelabs/streamix';
import { ɵsxNoInitialValue } from '../../lib/view-value';
import { transformAngularComponentTemplate } from '../../../compiler/src/build-transform';

describe('Angular pending SSR markup', () => {
  it('renders generated interpolation and native-binding fallbacks without a sentinel', async () => {
    const compiled = transformAngularComponentTemplate(
      '<output>{{ count.value + "!" }}</output><button [disabled]="count.value">Run</button>',
      'pending.html',
      { resolveReactiveSource: path => path === 'count' ? 'count' : undefined },
    );
    class PendingFixture {
      readonly count = atom<string>();
      readonly __sxNoInitialValue = ɵsxNoInitialValue;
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
      readonly count = atom<string>('stale');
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
});
