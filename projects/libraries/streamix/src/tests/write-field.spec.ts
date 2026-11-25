import { atom } from '@epikodelabs/streamix';
import { ɵwriteAtomField } from '../lib/atoms/write-field';

describe('ɵwriteAtomField', () => {
  it('publishes an immutable nested field and returns the assigned value', () => {
    const initial = { name: 'Draft', contact: { name: 'Grace' } };
    const form = atom(initial);
    try {
      expect(ɵwriteAtomField(form, ['contact', 'name'], 'Ada')).toBe('Ada');
      expect(form.value).toEqual({ name: 'Draft', contact: { name: 'Ada' } });
      expect(form.value).not.toBe(initial);
      expect(form.value.contact).not.toBe(initial.contact);
      expect(initial.contact.name).toBe('Grace');
    } finally {
      form.dispose();
    }
  });

  it('creates a missing optional leaf while preserving the rest', () => {
    const form = atom<{ name?: string; count: number }>({ count: 1 });
    try {
      expect(ɵwriteAtomField(form, ['name'], 'Ada')).toBe('Ada');
      expect(form.value).toEqual({ count: 1, name: 'Ada' });
    } finally {
      form.dispose();
    }
  });

  it('rejects missing intermediate objects and accessor properties', () => {
    const missing = atom<{ contact?: { name: string } }>({});
    const accessor = atom(Object.defineProperty({} as Record<string, string>, 'name', {
      get: () => 'a',
      enumerable: true,
      configurable: true,
    }));
    try {
      expect(() => ɵwriteAtomField(missing, ['contact', 'name'], 'Ada')).toThrowError(TypeError);
      expect(() => ɵwriteAtomField(accessor, ['name'], 'Ada')).toThrowError(TypeError);
    } finally {
      missing.dispose();
      accessor.dispose();
    }
  });
});
