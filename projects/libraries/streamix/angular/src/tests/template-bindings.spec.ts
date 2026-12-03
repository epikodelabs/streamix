import { DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, EventEmitter, Input, Output, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { atom, waitForDisposal } from '@epikodelabs/streamix';
import { transformAngularComponentTemplate } from '../../compiler/src/build-transform';
import { compileSxComponent } from '../../compiler/src/component-build-adapter';
import { installSxLifecycleIntoComponentSource } from '../../compiler/src/install-lifecycle';
import { createWritableSourcePathResolver } from '../../compiler/src/source-resolution';
import { atomRef, ɵinstallSxSourceReferences, ɵinstallSxTemplateReader, ɵsxViewSource, ɵsxWriteValue } from '../lib';
import { useAngularTestEnvironment } from './angular-test-environment';
import { idescribe } from './env.spec';

@Component({
  selector: 'sx-atom-field',
  template: '<ng-content></ng-content><button (click)="valueChange.emit(value + 1)">Add</button>',
})
class AtomFieldComponent {
  @Input() value = 0;
  @Output() readonly valueChange = new EventEmitter<number>();
}

idescribe('Streamix atom bindings in Angular templates', () => {
  useAngularTestEnvironment();

  it('passes the atom itself through an atomRef template call', () => {
    const compiled = compileSxComponent({
      componentPath: 'atom-ref.ts',
      template: '<button (click)="receive(atomRef(count))">Pass</button>',
      reactiveSourcePaths: { count: 'count' },
    });
    expect(compiled.usesAtomRef).toBeTrue();
    const installed = installSxLifecycleIntoComponentSource(
      'export class HostComponent {}',
      { usesAtomRef: compiled.usesAtomRef },
    );
    expect(installed.source).toContain('readonly atomRef = atomRef');

    @Component({ template: '' })
    class HostComponent {
      readonly count = atom(0);
      readonly atomRef = atomRef;
      received: unknown;
      receive(value: unknown): void { this.received = value; }
    }

    TestBed.overrideTemplate(HostComponent, compiled.transformedTemplate);
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    try {
      fixture.detectChanges();
      fixture.nativeElement.querySelector('button').click();
      expect(host.received).toBe(host.count);
      expect(atomRef(host.count)).toBe(host.count);
    } finally {
      fixture.destroy();
      host.count.dispose();
    }
  });

  it('writes object fields from events inside Angular-owned structural blocks', () => {
    const compiled = compileSxComponent({
      componentPath: 'block-field-write.ts',
      template: `@if (visible) { <button (click)="form.name = 'Saved'">Save</button> }
        <p>{{ form.name }}</p>`,
      reactiveSourcePaths: { visible: 'visible', form: 'form' },
      writableSourcePaths: ['form'],
    });
    expect(compiled.transformedTemplate).toContain('@if');
    expect(compiled.setupCode ?? '').not.toContain('currentContext');

    @Component({ template: '' })
    class HostComponent {
      readonly visible = atom(true);
      readonly form = atom({ name: 'Draft' });
      readonly __streamixRefs = ɵinstallSxSourceReferences(this, compiled.angularSourceFields);
      readonly __streamixRead = ɵinstallSxTemplateReader(this, this.__streamixRefs, compiled.angularSourceFields);
      readonly __streamixViewSource = ɵsxViewSource;
      readonly __streamixWrite = ɵsxWriteValue;
    }

    TestBed.overrideTemplate(HostComponent, compiled.transformedTemplate);
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    try {
      fixture.detectChanges();
      fixture.nativeElement.querySelector('button').click();
      fixture.detectChanges();
      expect(host.form.value.name).toBe('Saved');
      expect(fixture.nativeElement.querySelector('p').textContent).toContain('Saved');
    } finally {
      fixture.destroy();
      host.visible.dispose();
      host.form.dispose();
    }
  });

  it('publishes root and nested atom field assignments from events', () => {
    const initial = { name: 'Draft', contact: { name: 'Grace' }, settings: { enabled: true } };
    const compiled = compileSxComponent({
      componentPath: 'object-field.ts',
      template: `<button (click)="run(form.name = 'Saved')">Save</button>
        <button (click)="run(form.contact.name = nextName(form.contact.name))">Rename</button>`,
      reactiveSourcePaths: { form: 'form' },
      writableSourcePaths: ['form'],
    });
    expect(compiled.usesTemplateWriter).toBeTrue();

    @Component({ template: '' })
    class HostComponent {
      readonly form = atom(initial);
      readonly __streamixWrite = ɵsxWriteValue;
      readonly received: string[] = [];
      evaluations = 0;
      nextName(current: string): string {
        expect(current).toBe('Grace');
        this.evaluations++;
        return 'Ada';
      }
      run(value: string): void { this.received.push(value); }
    }

    TestBed.overrideTemplate(HostComponent, compiled.transformedTemplate);
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    try {
      fixture.detectChanges();
      const buttons = fixture.nativeElement.querySelectorAll('button');
      buttons[0].click();
      const afterRoot = host.form.value;
      expect(afterRoot.name).toBe('Saved');
      expect(afterRoot.contact).toBe(initial.contact);
      buttons[1].click();
      expect(host.form.value.contact.name).toBe('Ada');
      expect(host.form.value.contact).not.toBe(initial.contact);
      expect(host.form.value.settings).toBe(initial.settings);
      expect(initial.contact.name).toBe('Grace');
      expect(host.received).toEqual(['Saved', 'Ada']);
      expect(host.evaluations).toBe(1);
    } finally {
      fixture.destroy();
      host.form.dispose();
    }
  });

  it('returns the assigned value to the handler after one write and one RHS evaluation', () => {
    const compiled = compileSxComponent({
      componentPath: 'event-value.ts',
      template: '<button (click)="run(count = nextValue())">Write</button>',
      reactiveSourcePaths: { count: 'count' },
      writableSourcePaths: ['count'],
    });
    const installed = installSxLifecycleIntoComponentSource('export class HostComponent {}', {
      usesTemplateWriter: compiled.usesTemplateWriter,
    });
    expect(compiled.bindingCount).toBe(0);
    expect(installed.source).toContain('readonly __streamixWrite = ɵsxWriteValue');

    @Component({ template: '' })
    class HostComponent {
      readonly count = atom(0);
      readonly __streamixWrite = ɵsxWriteValue;
      readonly received: number[] = [];
      evaluations = 0;
      nextValue(): number { this.evaluations++; return 2; }
      run(value: number): void { this.received.push(value); }
    }

    TestBed.overrideTemplate(HostComponent, compiled.transformedTemplate);
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    const writes: number[] = [];
    const stop = host.count.subscribe(value => {
      writes.push(value);
      if (value === 2) host.count.set(3);
    });
    try {
      fixture.detectChanges();
      fixture.nativeElement.querySelector('button').click();
      expect(host.evaluations).toBe(1);
      expect(writes).toEqual([0, 2, 3]);
      expect(host.received).toEqual([2]);
      expect(host.count.value).toBe(3);
    } finally {
      fixture.destroy();
      stop();
      host.count.dispose();
    }
  });

  it('reevaluates Angular track keys when their atom changes, even with the same collection', async () => {
    const compiled = transformAngularComponentTemplate(
      '@for (row of rows; track recordKey(row.id + count)) { <p>{{ row.name }} {{ heading }}</p> }',
      'track.html',
      { resolveReactiveSource: path => ['rows', 'count'].includes(path) ? path : undefined },
    );
    @Component({ changeDetection: ChangeDetectionStrategy.OnPush, template: '' })
    class HostComponent {
      readonly rows = atom([{ id: 1, name: 'First' }, { id: 2, name: 'Second' }]);
      readonly count = atom(10);
      readonly heading = 'row';
      readonly keys: number[] = [];
      readonly refs = ɵinstallSxSourceReferences(this, compiled.angularSourceFields);
      readonly __streamixRead = ɵinstallSxTemplateReader(this, this.refs, compiled.angularSourceFields);

      recordKey(key: number): number {
        this.keys.push(key);
        return key;
      }
    }

    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    TestBed.overrideTemplate(HostComponent, compiled.template);
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    const paragraphs = () => Array.from(fixture.nativeElement.querySelectorAll('p') as NodeListOf<HTMLParagraphElement>);
    try {
      await fixture.whenStable();
      const initial = paragraphs();
      expect(initial.map(node => node.textContent)).toEqual(['First row', 'Second row']);
      expect(host.keys).toEqual(jasmine.arrayContaining([11, 12]));
      host.keys.length = 0;

      host.count.set(20);
      await fixture.whenStable();
      expect(host.keys).toEqual(jasmine.arrayContaining([21, 22]));
      expect(paragraphs()[0]).toBe(initial[0]);
      expect(paragraphs()[1]).toBe(initial[1]);
    } finally {
      fixture.destroy();
      await host.rows.dispose();
      await host.count.dispose();
    }
  });

  it('updates an OnPush template, projected content and a component two-way binding in zoneless Angular', async () => {
    const compiled = transformAngularComponentTemplate(
      `@let doubled = count * 2;
       @if (show && count > 0) { <output>{{ doubled | number:'1.0-0' }}</output> }
       <sx-atom-field [(value)]="count"><span>{{ count | number:'1.0-0' }}</span></sx-atom-field>`,
      'template-bindings.html',
      {
        resolveReactiveSource: path => path === 'count' ? 'count' : undefined,
        resolveReactiveWritable: createWritableSourcePathResolver(['count']),
      },
    );
    expect(compiled.structuralBlockCount).toBe(0);
    expect(compiled.bindingCount).toBe(0);
    expect(compiled.angularSourceFields).toEqual(['count']);

    @Component({
      changeDetection: ChangeDetectionStrategy.OnPush,
      template: '',
    })
    class HostComponent {
      count = atom(2);
      readonly show = true;
      readonly refs = ɵinstallSxSourceReferences(this, compiled.angularSourceFields);
      readonly __streamixRead = ɵinstallSxTemplateReader(this, this.refs, compiled.angularSourceFields);
    }

    TestBed.configureTestingModule({
      providers: [provideZonelessChangeDetection()],
    });
    TestBed.overrideComponent(HostComponent, {
      set: { imports: [AtomFieldComponent, DecimalPipe], template: compiled.template },
    });
    const fixture = TestBed.createComponent(HostComponent);
    const host = fixture.componentInstance;
    const initial = host.count;
    const replacement = atom(6);
    const output = (selector: string) => fixture.nativeElement.querySelector(selector)?.textContent?.trim();
    try {
      await fixture.whenStable();
      expect(output('output')).toBe('4');
      expect(output('span')).toBe('2');
      expect(initial.subscriberCount).toBe(1);

      initial.set(3);
      await fixture.whenStable();
      expect(output('output')).toBe('6');
      expect(output('span')).toBe('3');

      fixture.nativeElement.querySelector('button').click();
      await fixture.whenStable();
      expect(initial.value).toBe(4);
      expect(output('output')).toBe('8');

      host.count = replacement;
      await fixture.whenStable();
      expect(output('output')).toBe('12');
      expect(output('span')).toBe('6');
      expect(initial.subscriberCount).toBe(0);
      expect(replacement.subscriberCount).toBe(1);
    } finally {
      fixture.destroy();
      await waitForDisposal(host);
      expect(replacement.subscriberCount).toBe(0);
      await initial.dispose();
      await replacement.dispose();
    }
  });
});
