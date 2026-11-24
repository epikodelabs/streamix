import {
  BindingType,
  HtmlParser,
  ImplicitReceiver,
  PropertyRead,
  R3TargetBinder,
  RecursiveAstVisitor,
  SafePropertyRead,
  ThisReceiver,
  TmplAstBoundDeferredTrigger,
  TmplAstRecursiveVisitor,
  type AST,
  type TmplAstBoundAttribute,
  type TmplAstBoundText,
  type TmplAstDeferredTrigger,
  type TmplAstElement,
  type TmplAstForLoopBlock,
  type TmplAstIfBlockBranch,
  type TmplAstLetDeclaration,
  type TmplAstNode,
  type TmplAstSwitchBlock,
  type TmplAstSwitchBlockCase,
  type TmplAstTemplate,
} from '@angular/compiler';
import type { SxSourceSpan } from './binding-plan';
import { SX_TEMPLATE_READ_FIELD } from './generated-names';
import type { SxReactiveSourceResolver, SxReactiveWritableResolver } from './source-resolution';
import { SOURCE_API_MEMBERS } from './text-expression';

export const TWO_WAY_NATIVE: Readonly<Record<string, { event: string; value: string }>> = {
  value: { event: 'input', value: 'event.target.value' },
  checked: { event: 'change', value: 'event.target.checked' },
  selectedIndex: { event: 'change', value: 'event.target.selectedIndex' },
  valueAsNumber: { event: 'input', value: 'event.target.valueAsNumber' },
};

/** Maps decoded Angular expression offsets to positions in the authored HTML. */
export function htmlSourceOffsets(template: string, start: number, end: number): (offset: number) => number {
  const raw = template.slice(start, end);
  const entities = [...raw.matchAll(/&(?:#x[\da-f]+|#\d+|[a-z][\da-z]+);/gi)];
  if (!entities.length) return offset => offset;

  const parser = new HtmlParser();
  const positions: { offset: number; shift: number }[] = [];
  let shift = 0;
  for (const entity of entities) {
    const token = parser.parse(entity[0], 'entity.html').rootNodes[0];
    if (!token || !('value' in token) || typeof token.value !== 'string') continue;
    const decodedEnd = start + entity.index - shift + token.value.length;
    shift += entity[0].length - token.value.length;
    positions.push({ offset: decodedEnd, shift });
  }
  return offset => offset + (positions.findLast(position => position.offset <= offset)?.shift ?? 0);
}

export function findTemplateSourceReads(
  expression: AST,
  resolve: SxReactiveSourceResolver,
  isLocal: (node: PropertyRead | SafePropertyRead) => boolean,
) {
  const reads: Array<{ source: string; path: string; start: number; last: PropertyRead | SafePropertyRead }> = [];
  expression.visit(new class extends RecursiveAstVisitor {
    override visitPropertyRead(node: PropertyRead): void { this.read(node); }
    override visitSafePropertyRead(node: SafePropertyRead): void { this.read(node); }

    private read(node: PropertyRead | SafePropertyRead): void {
      const chain = [node];
      let root = node;
      while (root.receiver instanceof PropertyRead || root.receiver instanceof SafePropertyRead) {
        root = root.receiver;
        chain.unshift(root);
      }
      const explicitThis = root.receiver instanceof ThisReceiver;
      if (!explicitThis && !(root.receiver instanceof ImplicitReceiver)) {
        root.receiver.visit(this);
        return;
      }
      if (root.name.startsWith('$') || (!explicitThis && isLocal(root))) return;

      for (let length = chain.length; length > 0; length--) {
        const path = chain.slice(0, length).map(member => member.name).join('.');
        const source = resolve(path);
        if (!source) continue;
        const next = chain[length]?.name;
        if (next && next !== 'value' && SOURCE_API_MEMBERS.has(next) && !resolve.hasValueMember?.(path, next)) return;
        const last = chain[next === 'value' ? length : length - 1];
        reads.push({ path, source, start: root.sourceSpan.start, last });
        return;
      }
    }
  }(), undefined);
  return reads;
}

/** Lowers atom reads while leaving Angular's expressions and DOM ownership intact. */
export function collectAngularOwnedReads(
  template: string,
  nodes: readonly TmplAstNode[],
  resolve: SxReactiveSourceResolver,
  directBindings: readonly SxSourceSpan[],
  resolveWritable: SxReactiveWritableResolver | undefined,
  isComponentHost: (element: TmplAstElement) => boolean,
) {
  const target = new R3TargetBinder(null).bind({ template: [...nodes] });
  const sources = new Map<string, number>();
  const fields = new Set<string>();
  const edits = new Map<number, SxSourceSpan & { replacement: string }>();
  const usedByDirectBinding = (start: number, end: number) =>
    directBindings.some(binding => binding.start < end && start < binding.end);

  const visitExpression = (ast: AST, range?: SxSourceSpan, quote?: string): void => {
    if (range && usedByDirectBinding(range.start, range.end)) return;
    const offset = range ? htmlSourceOffsets(template, range.start, range.end) : (position: number) => position;
    for (const read of findTemplateSourceReads(ast, resolve, node => !!target.getExpressionTarget(node))) {
      const { path, source, last } = read;
      const start = offset(read.start);
      const end = offset(last.nameSpan.end);
      if (usedByDirectBinding(start, end) || edits.has(start)) continue;
      if (template.slice(offset(last.nameSpan.start), end) !== last.name) {
        throw new Error(`Unable to locate the Angular source read ${JSON.stringify(path)}.`);
      }

      const field = /^[A-Za-z_$][\w$]*/.exec(source)?.[0];
      if (field) fields.add(field);
      const slot = sources.get(source) ?? sources.size;
      sources.set(source, slot);
      let replacement = `this.${SX_TEMPLATE_READ_FIELD}(${slot}, this.${source})`;
      if (quote === '"') replacement = replacement.replaceAll('"', '&quot;');
      if (quote === "'") replacement = replacement.replaceAll("'", '&#39;');
      edits.set(start, { start, end, replacement });
    }
  };

  const visitor = new class extends TmplAstRecursiveVisitor {
    private componentHost = false;

    override visitElement(node: TmplAstElement): void {
      const previous = this.componentHost;
      this.componentHost = isComponentHost(node);
      super.visitElement(node);
      this.componentHost = previous;
    }

    override visitBoundText(node: TmplAstBoundText): void {
      visitExpression(node.value, { start: node.sourceSpan.start.offset, end: node.sourceSpan.end.offset });
    }
    override visitBoundAttribute(node: TmplAstBoundAttribute): void {
      const span = node.valueSpan ?? node.sourceSpan;
      const start = span.start.offset;
      const end = span.end.offset;
      if (node.type !== BindingType.TwoWay) {
        visitExpression(node.value, { start, end }, template[start - 1]);
        return;
      }
      if (usedByDirectBinding(start, end)) return;
      visitExpression(node.value, { start, end }, '"');
      const read = [...edits.values()].find(edit => edit.start >= start && edit.end <= end);
      if (!read) return;

      const path = template.slice(start, end).trim().replace(/^this\./, '');
      const writable = resolveWritable?.(path) ?? resolveWritable?.(path.replace(/\.value$/, ''));
      const mapping = this.componentHost ? undefined : TWO_WAY_NATIVE[node.name];
      if (!writable || (!this.componentHost && !mapping)) {
        throw new Error(`Two-way binding requires a writable Streamix source and a supported input: ${JSON.stringify(path)}.`);
      }

      const event = mapping?.event ?? `${node.name}Change`;
      const value = mapping ? mapping.value.replace('event.target', '$any($event.target)') : '$event';
      const write = writable.write(value).replace(/^ctx\./, 'this.').replaceAll('"', '&quot;');
      edits.delete(read.start);
      const attributeStart = node.sourceSpan.start.offset;
      edits.set(attributeStart, {
        start: attributeStart,
        end: node.sourceSpan.end.offset,
        replacement: `[${node.name}]="${read.replacement}" (${event})="${write}"`,
      });
    }
    override visitTemplate(node: TmplAstTemplate): void {
      for (const attr of node.templateAttrs) attr.visit(this);
      super.visitTemplate(node);
    }
    override visitLetDeclaration(node: TmplAstLetDeclaration): void { visitExpression(node.value); }
    override visitIfBlockBranch(node: TmplAstIfBlockBranch): void {
      if (node.expression) visitExpression(node.expression);
      super.visitIfBlockBranch(node);
    }
    override visitForLoopBlock(node: TmplAstForLoopBlock): void {
      visitExpression(node.expression);
      const beforeTrack = edits.size;
      visitExpression(node.trackBy);
      if (edits.size > beforeTrack) {
        // Angular evaluates track keys outside the active view consumer.
        // Observe the reader version during collection evaluation so key
        // changes request another reconciliation of the same collection.
        const { start, end } = node.expression.sourceSpan;
        const collectionEdits = [...edits.values()]
          .filter(edit => edit.start >= start && edit.end <= end)
          .sort((a, b) => b.start - a.start);
        let collection = template.slice(start, end);
        for (const edit of collectionEdits) {
          collection = collection.slice(0, edit.start - start) + edit.replacement + collection.slice(edit.end - start);
          edits.delete(edit.start);
        }
        edits.set(start, { start, end, replacement: `this.${SX_TEMPLATE_READ_FIELD}.trackCollection(${collection})` });
      }
      super.visitForLoopBlock(node);
    }
    override visitSwitchBlock(node: TmplAstSwitchBlock): void {
      visitExpression(node.expression);
      super.visitSwitchBlock(node);
    }
    override visitSwitchBlockCase(node: TmplAstSwitchBlockCase): void {
      if (node.expression) visitExpression(node.expression);
      super.visitSwitchBlockCase(node);
    }
    override visitDeferredTrigger(node: TmplAstDeferredTrigger): void {
      if (node instanceof TmplAstBoundDeferredTrigger) visitExpression(node.value);
    }
  }();
  for (const node of nodes) node.visit(visitor);
  return { edits: [...edits.values()], fields: [...fields] };
}
