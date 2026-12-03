import { ɵdestroySxResources } from './block-construction';
import type {
  SxBlockInstance,
} from './structural-block';

export interface SxCompiledBlockInstance<C extends object>
  extends SxBlockInstance {
  update(context: C): void;
}

export type SxCompiledBlockFactory<C extends object> = (
  context: C,
) => SxCompiledBlockInstance<C>;

/**
 * Small runtime constructor used by compiler-generated block factories.
 *
 * Generated code creates concrete DOM nodes itself and passes only the final
 * range + update closure here. There is no HTML parsing and no Angular view.
 *
 * @internal
 */
export function ɵcreateSxCompiledBlock<C extends object>(
  first: Node,
  last: Node,
  update: (context: C) => void,
  initialContext: C,
  destroy: () => void | Promise<void> = () => {},
): SxCompiledBlockInstance<C> {
  let currentContext = initialContext;
  const instance: SxCompiledBlockInstance<C> = {
    first,
    last,
    update(context: C) {
      currentContext = context;
      update(context);
    },
    refresh() {
      update(currentContext);
    },
    destroy,
  };

  try {
    instance.update(initialContext);
  } catch (error) {
    // The update body runs last in the generated factory sequence: its
    // failure would otherwise orphan the instance whose destroy callback
    // owns the body's binding table and nested blocks.
    void ɵdestroySxResources(instance.destroy).catch(reason => {
      console.error('[streamix] A block construction resource failed to destroy.', reason);
    });
    throw error;
  }

  return instance;
}

/**
 * Compiler helper for a block whose top-level DOM consists of several nodes.
 * The fragment is used only as a detached construction container; once the
 * range is inserted by the structural runtime the fragment itself disappears.
 *
 * @internal
 */
export function ɵcreateSxFragmentRange(
  nodes: readonly Node[],
  ownerDocument?: Document,
): {
  readonly fragment: DocumentFragment;
  readonly first: Node;
  readonly last: Node;
} {
  // Server renderers can construct nodes from an injected document without
  // installing a global one. Derive the owner from the supplied nodes, then
  // fall back to the global document for the empty case on the browser path.
  const doc = ownerDocument
    ?? nodes[0]?.ownerDocument
    ?? (typeof document === 'undefined' ? undefined : document);
  if (!doc) {
    throw new Error(
      'ɵcreateSxFragmentRange requires a Document when no node supplies an ownerDocument.',
    );
  }

  const fragment = doc.createDocumentFragment();

  if (nodes.length === 0) {
    const empty = doc.createComment('sx:empty');
    fragment.appendChild(empty);

    return {
      fragment,
      first: empty,
      last: empty,
    };
  }

  for (const node of nodes) {
    fragment.appendChild(node);
  }

  return {
    fragment,
    first: nodes[0],
    last: nodes[nodes.length - 1],
  };
}
