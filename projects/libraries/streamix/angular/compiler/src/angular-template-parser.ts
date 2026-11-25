import {
  ASTWithSource,
  Binary,
  Call,
  Chain,
  CssSelector,
  ImplicitReceiver,
  KeyedRead,
  LiteralPrimitive,
  NonNullAssert,
  ParenthesizedExpression,
  PropertyRead,
  R3TargetBinder,
  RecursiveAstVisitor,
  SafeKeyedRead,
  SafePropertyRead,
  SelectorMatcher,
  ThisReceiver,
  createCssSelectorFromNode,
  Interpolation,
  TmplAstBoundText,
  TmplAstContent,
  TmplAstElement,
  TmplAstTemplate,
  TmplAstText,
  parseTemplate,
  type AST,
  type ParseSourceSpan,
  type TmplAstBoundAttribute,
  type TmplAstBoundEvent,
  type TmplAstNode,
} from '@angular/compiler';

import { collectAngularOwnedReads, findTemplateSourceReads, htmlSourceOffsets, templateUsesAtomRef, TWO_WAY_NATIVE } from './angular-owned-reads';
import { jsStringLiteral } from './codegen';
import {
  createBindingPlan,
  type SxBindingKind,
  type SxBindingPlan,
  type SxSourceSpan,
} from './binding-plan';
import { parseNativeEventBinding } from './event-binding';
import { SX_TEMPLATE_WRITE_FIELD, SX_VIEW_SOURCE_FIELD } from './generated-names';
import {
  analyzeSxExpression,
  extractComponentSourcePath,
  extractDirectValueSource,
  rewriteDependencyReads,
  SOURCE_API_MEMBERS,
  stripAnyCasts,
} from './text-expression';
import {
  adaptDependencySourceResolver,
  type SxDependencySourceResolver,
  type SxReactiveSourceResolver,
  type SxReactiveWritableResolver,
} from './source-resolution';
import {
  MARKER_ATTRIBUTE,
  MIXED_STATE_REASON,
  angularOwnedReadError,
} from './structural-lowering';

export type { SxSourceSpan } from './binding-plan';

export interface SxTemplateBinding {
  readonly kind: SxBindingKind;
  readonly node: string;
  readonly source: string;
  readonly name?: string;
  readonly textChildIndex?: number;
  readonly dependencies?: readonly string[];
  /** Angular event modifiers (`stop`, `prevent`, `enter`, …). */
  readonly modifiers?: readonly string[];
  /** Prepared listener body, used verbatim instead of prefixing `source`. */
  readonly handler?: string;
  readonly span: SxSourceSpan;
}

/**
 * Element-only path from the component host.
 *
 * Each number is an index into `Element.children`, intentionally ignoring text
 * and comment nodes. This makes paths insensitive to template whitespace.
 */
export type SxElementPath = readonly number[];

export interface SxTemplateEdit extends SxSourceSpan {
  readonly replacement: string;
}

export interface ParseSxTemplateOptions {
  /** Selectors of Angular components in scope, including attribute selectors. */
  readonly componentSelectors?: readonly string[];
  /**
   * Compile-time source classifier supplied by the component TypeScript build
   * adapter. Runtime duck typing is intentionally not used.
   */
  readonly resolveReactiveSource?: SxReactiveSourceResolver;
  /**
   * Compile-time writable classifier for two-way bindings. A path resolves
   * only when it is backed by an atom the generated code can write.
   */
  readonly resolveReactiveWritable?: SxReactiveWritableResolver;
  /**
   * Mirrors the component's `preserveWhitespaces` option. Whitespace-only
   * text nodes survive Angular's compilation when it is enabled, so they must
   * be counted when addressing interpolation text nodes positionally.
   * @default false
   */
  readonly preserveWhitespaces?: boolean;
  /** @deprecated Prefer `resolveReactiveSource`. */
  readonly isDependencySource?: SxDependencySourceResolver;
}

export interface ParsedSxTemplate {
  readonly plan: SxBindingPlan;
  /** Source ranges recognized as compiler-owned bindings. */
  readonly bindingSpans: readonly SxSourceSpan[];
  /** Explicit sx bindings rewritten to Angular-native SSR/hydration fallbacks. */
  readonly bindingEdits: readonly SxTemplateEdit[];
  /** Component fields observed by the Angular-owned template reader. */
  readonly angularSourceFields?: readonly string[];
  /** The template passes an atom by reference through `atomRef(...)`. */
  readonly usesAtomRef?: boolean;
  readonly nodes: readonly string[];
  readonly nodePaths: Readonly<Record<string, SxElementPath>>;
  /** Direct-child markers assigned where Angular-owned control flow shifts sibling indices. */
  readonly nodeMarkerPaths: Readonly<Record<string, readonly string[]>>;
  /** Lowered structural marker id (its `data-sx-block` value) to node id. */
  readonly markers: Readonly<Record<string, string>>;
}

interface WalkState {
  readonly isComponentHost: (element: TmplAstElement) => boolean;
  readonly allowAngularReads: boolean;
  readonly isTemplateLocal?: (node: PropertyRead) => boolean;
  readonly hasLocalReads?: (expression: AST) => boolean;
  readonly template: string;
  readonly bindings: SxTemplateBinding[];
  readonly bindingSpans: SxSourceSpan[];
  readonly bindingEdits: SxTemplateEdit[];
  readonly nodes: string[];
  readonly nodePaths: Record<string, number[]>;
  readonly nodeMarkerPaths: Record<string, readonly string[]>;
  readonly nodeElements: Record<string, TmplAstElement>;
  readonly nodeIdsByPath: Record<string, string>;
  readonly unstableTargets: Set<string>;
  readonly markers: Record<string, string>;
  readonly strict: boolean;
  readonly preserveWhitespaces: boolean;
  readonly resolveReactiveSource?: SxReactiveSourceResolver;
  readonly resolveReactiveWritable?: SxReactiveWritableResolver;
  /**
   * Bound texts that follow a topology-shifting sibling are wrapped in a
   * compiler-owned marker element instead of being addressed by a text-node
   * index. The map assigns each wrapped text span start to the wrapper's node
   * id; the sibling walk fills in the wrapper's element path.
   */
  readonly textWraps: Map<number, string>;
  /** Marker elements created by the compiler: their tag already carries the data-sx-node attribute. */
  readonly preMarkedNodes: Set<string>;
  nextNode: number;
}


const SAFE_DOM_PROPERTIES: Readonly<Record<string, string>> = {
  alt: 'alt',
  checked: 'checked',
  className: 'className',
  cols: 'cols',
  colSpan: 'colSpan',
  colspan: 'colSpan',
  contentEditable: 'contentEditable',
  disabled: 'disabled',
  draggable: 'draggable',
  height: 'height',
  hidden: 'hidden',
  htmlFor: 'htmlFor',
  id: 'id',
  max: 'max',
  min: 'min',
  multiple: 'multiple',
  name: 'name',
  open: 'open',
  placeholder: 'placeholder',
  readOnly: 'readOnly',
  readonly: 'readOnly',
  required: 'required',
  rows: 'rows',
  rowSpan: 'rowSpan',
  rowspan: 'rowSpan',
  selected: 'selected',
  spellcheck: 'spellcheck',
  step: 'step',
  tabIndex: 'tabIndex',
  tabindex: 'tabIndex',
  textContent: 'textContent',
  title: 'title',
  type: 'type',
  value: 'value',
  width: 'width',
};

// Auto-lowering must not bypass Angular's sanitizer. URL/resource/HTML
// properties (href/src/innerHTML/etc.) deliberately do not appear above.
const SAFE_AUTO_ATTRIBUTES = new Set([
  'role',
  'title',
  'tabindex',
]);

const SAFE_AUTO_STYLES = new Set([
  'display',
  'height',
  'opacity',
  'transform',
  'visibility',
  'width',
]);


const DYNAMIC_TOPOLOGY_ERROR =
  'Direct sx bindings require a static element topology: Angular ' +
  'structural/template blocks, structural directives (*ngIf), and content ' +
  'projection are not yet supported by the static-node compiler. Compile ' +
  'dynamic structure with the sx structural compiler stage.';

const PROJECTED_TOPOLOGY_ERROR =
  'Direct sx bindings require a static element topology. Angular content projection ' +
  'can move the rendered node. Move the binding or block into the receiving component ' +
  'or outside the projection host.';

/**
 * Parses an Angular template and extracts Streamix-owned bindings.
 *
 * The compiler recognizes:
 *
 * - interpolation reading Streamix sources either explicitly through `.value`
 *   or transparently when a compile-time resolver proves the source type;
 * - safe native Angular property/attribute/class/style bindings whose expression
 *   is either `<source>.value` or a compile-time-proven `<source>`.
 *
 * Pure Streamix expressions are emitted as direct bindings while Angular gets
 * an SSR/hydration `.value` fallback. Hybrid text expressions stay Angular-owned
 * and receive Streamix-driven local view invalidation. Security-sensitive sinks
 * stay Angular-owned so Angular sanitization remains in the path.
 */
export function parseSxTemplate(
  template: string,
  templateUrl = 'inline-template.html',
  options: ParseSxTemplateOptions = {},
  allowAngularReads = false,
): ParsedSxTemplate {
  const parsed = parseTemplate(template, templateUrl, {
    preserveWhitespaces: true,
  });

  if (parsed.errors?.length) {
    throw new Error(parsed.errors.map(error => error.toString()).join('\n'));
  }

  const resolveReactiveSource = options.resolveReactiveSource ??
    adaptDependencySourceResolver(options.isDependencySource);
  const target = allowAngularReads ? new R3TargetBinder(null).bind({ template: parsed.nodes }) : undefined;
  const isTemplateLocal = target ? (node: PropertyRead) => !!target.getExpressionTarget(node) : undefined;

  const state: WalkState = {
    isComponentHost: createComponentHostCheck(options.componentSelectors),
    allowAngularReads,
    isTemplateLocal,
    hasLocalReads: isTemplateLocal ? expression => {
      let local = false;
      expression.visit(new class extends RecursiveAstVisitor {
        override visitPropertyRead(node: PropertyRead, context: unknown): void {
          if (isTemplateLocal?.(node)) local = true;
          else super.visitPropertyRead(node, context);
        }
      }(), undefined);
      return local;
    } : undefined,
    template,
    bindings: [],
    bindingSpans: [],
    bindingEdits: [],
    nodes: [],
    nodePaths: {},
    nodeMarkerPaths: {},
    nodeElements: {},
    nodeIdsByPath: {},
    unstableTargets: new Set(),
    markers: {},
    strict: containsCompiledBinding(
      parsed.nodes,
      template,
      resolveReactiveSource,
    ),
    preserveWhitespaces: options.preserveWhitespaces ?? false,
    textWraps: new Map(),
    preMarkedNodes: new Set(),
    resolveReactiveSource,
    resolveReactiveWritable: options.resolveReactiveWritable,
    nextNode: 0,
  };

  walkStaticChildren(parsed.nodes, state, []);
  installStableTargetMarkers(state);
  const angular = allowAngularReads && resolveReactiveSource
    ? collectAngularOwnedReads(template, parsed.nodes, resolveReactiveSource, state.bindingSpans,
        state.resolveReactiveWritable, state.isComponentHost)
    : undefined;

  return {
    plan: createBindingPlan(state.bindings),
    bindingSpans: state.bindingSpans,
    bindingEdits: angular ? [...state.bindingEdits, ...angular.edits] : state.bindingEdits,
    ...(angular?.fields.length ? { angularSourceFields: angular.fields } : {}),
    ...(templateUsesAtomRef(parsed.nodes) ? { usesAtomRef: true } : {}),
    nodes: state.nodes,
    nodePaths: state.nodePaths,
    nodeMarkerPaths: state.nodeMarkerPaths,
    markers: state.markers,
  };
}

export function createComponentHostCheck(selectors: readonly string[] = []): (element: TmplAstElement) => boolean {
  const matcher = new SelectorMatcher<boolean>();
  for (const selector of selectors) matcher.addSelectables(CssSelector.parse(selector), true);
  return element => element.name.includes('-') || matcher.match(createCssSelectorFromNode(element), null);
}

function walkStaticChildren(
  nodes: readonly TmplAstNode[],
  state: WalkState,
  parentPath: readonly number[],
  parentUnstable = false,
  preserveWhitespaces = state.preserveWhitespaces,
): void {
  let elementIndex = 0;
  let rootTextIndex = 0;
  const siblings = flattenTransparentContainers(nodes);
  let precedingDynamic = parentUnstable;

  for (let index = 0; index < siblings.length; index += 1) {
    const node = siblings[index];
    if (parentPath.length === 0 && (node instanceof TmplAstBoundText || node instanceof TmplAstText)) {
      if (node instanceof TmplAstBoundText) {
        const wrapId = state.textWraps.get(node.sourceSpan.start.offset);
        if (wrapId !== undefined) {
          // The compiler wrapped this interpolation in its own marker
          // element, which occupies an element slot of its own.
          const path = [...parentPath, elementIndex++];
          state.nodePaths[wrapId] = path;
          state.nodeIdsByPath[path.join('/')] = wrapId;
          continue;
        }
        const hostId = 'hostNode';
        if (precedingDynamic) {
          const id = `node${state.nextNode++}`;
          bindTextInterpolation(node, state, hostId, undefined, id);
          if (state.textWraps.has(node.sourceSpan.start.offset)) {
            const path = [elementIndex++];
            state.nodePaths[id] = path;
            state.nodeIdsByPath[path.join('/')] = id;
          }
          continue;
        }
        if (!state.nodePaths[hostId]) {
          state.nodes.push(hostId);
          state.nodePaths[hostId] = [];
        }
        bindTextInterpolation(node, state, hostId, rootTextIndex);
      }
      if (node instanceof TmplAstBoundText || node.value.trim() || preserveWhitespaces) {
        rootTextIndex++;
      }
      continue;
    }

    const wrapId = node instanceof TmplAstBoundText
      ? state.textWraps.get(node.sourceSpan.start.offset)
      : undefined;
    if (wrapId !== undefined) {
      const path = [...parentPath, elementIndex++];
      state.nodePaths[wrapId] = path;
      state.nodeIdsByPath[path.join('/')] = wrapId;
      continue;
    }

    if (node instanceof TmplAstElement) {
      if (state.allowAngularReads && state.isComponentHost(node)) {
        elementIndex++;
        continue;
      }
      // Children of a component host are projected into a component-owned
      // view. Their eventual DOM position is not the authored child index,
      // so a direct binding must fail loudly rather than walk into the host's
      // rendered implementation.
      if (
        state.strict &&
        state.isComponentHost(node) &&
        (node.attributes.some(attribute => attribute.name === MARKER_ATTRIBUTE) ||
        node.children.some(child =>
          containsCompiledBinding(
            child,
            state.template,
            state.resolveReactiveSource,
          )
        ))
      ) {
        throw new Error(PROJECTED_TOPOLOGY_ERROR);
      }

      const path = [...parentPath, elementIndex++];
      const preserveChildren = preserveWhitespaces || node.name === 'pre' || node.name === 'textarea' ||
        node.attributes.some(attribute => attribute.name === 'ngPreserveWhitespaces');
      visitElement(node, state, path, precedingDynamic, preserveChildren);
      walkStaticChildren(node.children, state, path, precedingDynamic, preserveChildren);
      continue;
    }

    if (state.strict && !state.allowAngularReads && !isInertText(node)) {
      // A structural block or projected content renders a variable number of
      // element children, so a compiled binding on any following sibling (or
      // in its subtree) would be addressed by a path that shifts whenever the
      // dynamic region renders. containsCompiledBinding deliberately skips
      // dynamic-node interiors, so bindings owned by the Angular control-flow
      // lowering do not trip this guard.
      // Nodes after an Angular-owned dynamic sibling receive an explicit
      // element marker instead of a brittle Element.children[index] path.
      // Only the dynamic region itself is still forbidden to contain reads
      // that the compiler cannot own.

      if (
        containsCompiledBinding(node, state.template, state.resolveReactiveSource)
      ) {
        throw new Error(DYNAMIC_TOPOLOGY_ERROR);
      }
    }
    if (shiftsElementTopology(node)) precedingDynamic = true;
  }
}





/**
 * Nodes whose rendered content joins the sibling element sequence at runtime,
 * shifting the element indices the static path compiler computes.
 */
function shiftsElementTopology(node: TmplAstNode): boolean {
  return isAngularDynamicNode(node) || node instanceof TmplAstContent;
}

/**
 * `ng-container` renders no element: its children join the parent's element
 * sequence, so they are spliced into the sibling list before paths are
 * computed.
 */
function flattenTransparentContainers(
  nodes: readonly TmplAstNode[],
): TmplAstNode[] {
  const flattened: TmplAstNode[] = [];

  for (const node of nodes) {
    if (node instanceof TmplAstElement && node.name === 'ng-container') {
      flattened.push(...flattenTransparentContainers(node.children));
    } else {
      flattened.push(node);
    }
  }

  return flattened;
}

/** Text-only nodes never appear in `Element.children`, so they are inert. */
function isInertText(node: TmplAstNode): boolean {
  return node instanceof TmplAstText || node instanceof TmplAstBoundText;
}

function visitElement(
  element: TmplAstElement,
  state: WalkState,
  path: readonly number[],
  unstable: boolean,
  preserveWhitespaces: boolean,
): void {
  const nodeId = `node${state.nextNode++}`;
  const bindingsBefore = state.bindings.length;
  state.nodes.push(nodeId);
  state.nodePaths[nodeId] = [...path];
  state.nodeElements[nodeId] = element;
  state.nodeIdsByPath[path.join('/')] = nodeId;

  const marker = element.attributes.find(
    attribute => attribute.name === MARKER_ATTRIBUTE,
  );

  if (marker) {
    state.markers[marker.value] = nodeId;
  }

  let hasExplicitTextBinding = false;

  // Two-way sugar is lowered first: its input and output share one span, and
  // both loops below must skip it once handled.
  const twoWay = collectTwoWayBindings(element, nodeId, state);

  for (const handled of twoWay.values()) {
    state.bindingEdits.push({
      ...handled.span,
      replacement: angularFallbackForExpression(handled.property, handled.readExpression,
        handled.bindings.filter(binding => binding.kind === 'property').map(binding => binding.source)),
    });

    for (const binding of handled.bindings) {
      state.bindings.push({ ...binding, span: handled.span });
      state.bindingSpans.push(handled.span);
    }
  }

  for (const input of element.inputs) {
    if (twoWay.has(spanKey(input.sourceSpan))) {
      continue;
    }
    if (state.hasLocalReads?.(input.value)) continue;

    const raw = sourceText(state.template, input.sourceSpan);
    const publicName = bracketBindingName(input, raw);

    if (!publicName) {
      const analysis = analyzeInterpolation(input.value, state);
      if (!analysis) continue;
      // Angular 21+ parses interpolated data-* attributes into `inputs` with
      // the `data-` prefix stripped from the node name; read the authored
      // name from the source text instead so the sanitization allowlist and
      // the emitted `[attr.<name>]` fallback keep the real attribute name.
      const attributeName = /^\s*([^\s=]+)/.exec(raw)?.[1] ?? input.name;
      if (!/^(?:title|role|tabindex|aria-[\w-]+|data-[\w-]+)$/.test(attributeName)) {
        if (state.allowAngularReads) continue;
        throw new Error(angularOwnedReadError(analysis.dependencies[0], 'This interpolated attribute requires Angular sanitization.'));
      }
      if (analysis.mode === 'unsupported') {
        if (state.allowAngularReads) continue;
        throw new Error(angularOwnedReadError(analysis.dependencies[0], MIXED_STATE_REASON));
      }
      const span = { start: input.sourceSpan.start.offset, end: input.sourceSpan.end.offset };
      state.bindings.push({ kind: 'attribute-expression', node: nodeId, name: attributeName,
        source: analysis.expression, dependencies: analysis.dependencies, span });
      state.bindingSpans.push(span);
      state.bindingEdits.push({ ...span, replacement: angularFallbackForExpression('attr.' + attributeName, analysis.expression, analysis.dependencies) });
      continue;
    }

    const expression = bindingExpression(input);
    if (expression === undefined) continue;
    const span = {
      start: input.sourceSpan.start.offset,
      end: input.sourceSpan.end.offset,
    };

    if (publicName.startsWith('sx.')) {
      throw new Error(
        `Unsupported legacy Streamix binding ${JSON.stringify(publicName)}. ` +
        'Use the equivalent standard Angular binding instead.',
      );
    }

    // Native Angular bindings can be authored either as `<source>.value` or,
    // when the TypeScript-aware build adapter proves the path is a
    // DependencySource, transparently as `<source>`.
    // `$any(read)` is the editor-silencing spelling of a direct read, so the
    // source extraction has to look through the cast.
    const unwrappedExpression = stripAnyCasts(expression);
    const explicitSource = extractDirectValueSource(unwrappedExpression);
    // A .value member alone is not reactive proof (DTOs and form controls
    // expose it too). Only the resolver can transfer ownership from Angular.
    const reactiveExplicitSource = explicitSource && state.resolveReactiveSource?.(explicitSource);
    if (explicitSource && !reactiveExplicitSource) continue;
    const transparentPath = !explicitSource
      ? extractComponentSourcePath(unwrappedExpression)
      : undefined;
    const transparentSource = transparentPath &&
      state.resolveReactiveSource?.(transparentPath);
    const source = reactiveExplicitSource || transparentSource;

    if (!source) {
      // An expression the compiler cannot prove: silent when it reads no
      // Streamix value, compiled when every read is reactive, and a build
      // error when it mixes reactive reads with state Angular evaluates on
      // its own.
      const analysis = analyzeSxExpression(
        expression,
        state.resolveReactiveSource,
        true,
      );

      if (!analysis) {
        continue;
      }

      if (analysis.mode === 'unsupported') {
        if (state.allowAngularReads) continue;
        throw new Error(
          angularOwnedReadError(
            analysis.dependencies[0] ?? expression,
            MIXED_STATE_REASON,
          ),
        );
      }

      const expressionBinding = classifyExpressionBinding(
        publicName,
        nodeId,
        expression,
        state.resolveReactiveSource,
      );

      if (!expressionBinding) {
        if (state.allowAngularReads) continue;
        throw new Error(
          angularOwnedReadError(analysis.dependencies[0] ?? expression),
        );
      }

      // Angular renders the SSR/hydration value from the same expression;
      // the compiled binding owns the DOM once installed.
      state.bindingEdits.push({
        ...span,
        replacement: angularFallbackForExpression(
          publicName,
          analysis.expression,
          analysis.dependencies,
        ),
      });

      state.bindings.push({ ...expressionBinding, span });
      state.bindingSpans.push(span);
      continue;
    }

    if (publicName.startsWith('(')) {
      if (state.allowAngularReads) continue;
      // `[(prop)]` sugar the two-way pass did not lower: a reactive read here
      // would render once and never update.
      throw new Error(angularOwnedReadError(source, TWO_WAY_REASON));
    }

    const binding = classifyNativeAngularBinding(publicName, nodeId, source);

    if (binding) {
      // Guard both explicit and transparent reads before Angular evaluates
      // the initial server/hydration template.
      state.bindingEdits.push({
        ...span,
        replacement: angularFallbackForNativeBinding(publicName, source),
      });
    } else if (transparentSource && !state.allowAngularReads) {
      // Angular evaluates this input itself: a directive/component input
      // (`ngSwitch`, `[item]`, …) or a sanitizer-sensitive sink.
      throw new Error(angularOwnedReadError(transparentPath!));
    }

    if (!binding) {
      continue;
    }

    state.bindings.push({ ...binding, span });
    state.bindingSpans.push(span);
  }

  for (const output of element.outputs) {
    if (twoWay.has(spanKey(output.sourceSpan))) {
      continue;
    }

    // Lower atom writes independently of listener adoption: an Angular-owned
    // handler must not replace the component's atom reference.
    state.bindingEdits.push(...eventWriteEdits(output, state));
    if (state.hasLocalReads?.(output.handler)) continue;

    const binding = classifyEventBinding(
      element,
      output,
      nodeId,
      state.template,
    );

    if (!binding) {
      continue;
    }

    const span = {
      start: output.sourceSpan.start.offset,
      end: output.sourceSpan.end.offset,
    };

    // The compiled listener replaces Angular's binding entirely: leaving both
    // in place would run the handler twice.
    state.bindingEdits.push({ ...span, replacement: '' });
    state.bindings.push({ ...binding, span });
    state.bindingSpans.push(span);
  }

  // Each Angular bound-text node can contain literals and several runs.
  // Keep sibling elements and their text nodes intact when updating a run.
  if (!hasExplicitTextBinding) {
    let textIndex = 0;
    let textChildIndex = 0;
    let dynamicSibling = false;
    // Transparent containers render their children as siblings at this
    // element level, so the DOM text order follows the flattened sequence -
    // the same order the element path computation uses.
    const textSiblings = flattenTransparentContainers(element.children);
    for (const child of textSiblings) {
      if (child instanceof TmplAstBoundText) {
        const index = textIndex++;
        const childIndex = textChildIndex++;
        // A topology-shifting sibling renders a runtime-decided number of
        // text nodes (dynamic block content, lowered block ranges), so a
        // positional text index would follow the shifts. Such interpolations
        // are wrapped in a compiler-owned marker element and addressed as an
        // element of their own instead.
        const wrapId = dynamicSibling
          ? `node${state.nextNode++}`
          : undefined;
        // A sole interpolation child keeps the nameless form: the runtime
        // resolves the element's first text node, inserting it if missing.
        const positional = !dynamicSibling && textSiblings.length > 1;

        bindTextInterpolation(child, state, nodeId, positional ? index : undefined, wrapId,
          positional ? childIndex : undefined);
        continue;
      }
      if (child instanceof TmplAstText) {
        if (!child.value.trim() && !preserveWhitespaces) continue;
        textIndex += 1;
        textChildIndex += 1;
        continue;
      }
      if (child instanceof TmplAstElement) textChildIndex += 1;
      if (shiftsElementTopology(child) ||
          (child instanceof TmplAstElement &&
            child.attributes.some(attribute => attribute.name === MARKER_ATTRIBUTE))) {
        dynamicSibling = true;
      }
    }
  }

  if (unstable && (state.bindings.length > bindingsBefore || marker)) {
    state.unstableTargets.add(nodeId);
  }

}

/**
 * Mark each direct-child segment from the Angular component host. A direct
 * path stays inside the declaring component's DOM and avoids dependency on
 * selector features that differ between browser and server renderers.
 */
function installStableTargetMarkers(state: WalkState): void {
  const marked = new Set<string>();
  for (const target of state.unstableTargets) {
    const path = state.nodePaths[target];
    const segments: string[] = [];
    for (let length = 1; length <= path.length; length++) {
      const ancestor = state.nodeIdsByPath[path.slice(0, length).join('/')];
      if (!ancestor) {
        throw new Error(`Cannot locate static ancestor for Streamix target ${target}.`);
      }
      if (!marked.has(ancestor)) {
        if (state.preMarkedNodes.has(ancestor)) {
          // A compiler-created marker element: its tag already carries the
          // data-sx-node attribute from the wrapping edit.
          marked.add(ancestor);
        } else {
          const element = state.nodeElements[ancestor];
          if (!element) {
            throw new Error(`Cannot locate static ancestor for Streamix target ${target}.`);
          }
          if (element.attributes.some(attribute => attribute.name === 'data-sx-node')) {
            throw new Error('data-sx-node is reserved for compiler-owned DOM addressing.');
          }
          const afterTag = element.sourceSpan.start.offset + 1 + element.name.length;
          state.bindingEdits.push({
            start: afterTag, end: afterTag,
            replacement: ` data-sx-node="${ancestor}"`,
          });
          marked.add(ancestor);
        }
      }
      segments.push(ancestor);
    }
    state.nodeMarkerPaths[target] = segments;
  }
}

function isScopeBackingSource(source: string): boolean {
  return source.includes('.get(');
}

/**
 * Deep compiled-binding detection. Structural blocks store children in
 * version-specific shapes, so this walks object values generically instead of
 * enumerating Angular node classes that change across versions.
 */
function containsCompiledBinding(
  node: unknown,
  template: string,
  resolveReactiveSource?: SxReactiveSourceResolver,
  visited = new WeakSet<object>(),
): boolean {
  if (Array.isArray(node)) {
    return node.some(child =>
      containsCompiledBinding(child, template, resolveReactiveSource, visited)
    );
  }

  if (!node || typeof node !== 'object') {
    return false;
  }

  if (visited.has(node)) return false;
  visited.add(node);

  if (isAngularDynamicNode(node)) {
    return false;
  }

  if (node instanceof TmplAstBoundText) {
    return !!analyzeInterpolation(node.value, { template, resolveReactiveSource });
  }

  if (node instanceof TmplAstElement) {
    if (node.attributes.some(attribute => attribute.name === MARKER_ATTRIBUTE)) return true;
    let hasExplicitTextBinding = false;

    for (const output of node.outputs) {
      if (classifyEventBinding(node, output, 'node', template)) {
        return true;
      }
    }

    for (const input of node.inputs) {
      const raw = sourceText(template, input.sourceSpan);
      const publicName = bracketBindingName(input, raw);

      if (!publicName) {
        continue;
      }

      if (publicName.startsWith('sx.')) {
        hasExplicitTextBinding ||= publicName === 'sx.text';
        return true;
      }

      const expression = bindingExpression(input);
      if (expression) {
        const unwrappedExpression = stripAnyCasts(expression);
        const explicitSource = extractDirectValueSource(unwrappedExpression);
        const reactiveExplicitSource = explicitSource && resolveReactiveSource?.(explicitSource);
        if (explicitSource && !reactiveExplicitSource) continue;
        const transparentPath = !explicitSource
          ? extractComponentSourcePath(unwrappedExpression)
          : undefined;
        const source = reactiveExplicitSource || (
          transparentPath
            ? resolveReactiveSource?.(transparentPath)
            : undefined
        );

        if (
          source
            ? classifyNativeAngularBinding(publicName, 'node', source)
            : classifyExpressionBinding(
                publicName,
                'node',
                expression,
                resolveReactiveSource,
              )
        ) {
          return true;
        }
      }
    }

    if (!hasExplicitTextBinding && node.children.some(child => child instanceof TmplAstBoundText &&
      analyzeInterpolation(child.value, { template, resolveReactiveSource }))) return true;
  }

  const record = node as Record<string, unknown>;
  return Object.values(record).some(
    value => value !== (record as { inputs?: unknown }).inputs &&
      containsCompiledBinding(value, template, resolveReactiveSource, visited),
  );
}

function sourceText(template: string, span: ParseSourceSpan): string {
  return template.slice(span.start.offset, span.end.offset);
}

function bracketBindingName(input: TmplAstBoundAttribute, source: string): string | undefined {
  const authored = source.trimStart();
  if (!authored.startsWith('[')) return undefined;
  // Angular normalizes class and style names. Keep the authored prefix and unit.
  const name = input.keySpan.toString();
  // `[(prop)]` is handled by the two-way pass before this lookup; when it is
  // not lowered the `(` marker keeps it out of native-property classification
  // so the caller can reject the unlowered reactive write.
  return authored.startsWith('[(') ? `(${name}` : name;
}

function bindingExpression(input: TmplAstBoundAttribute): string | undefined {
  return input.value instanceof ASTWithSource ? input.value.source?.trim() : undefined;
}

/**
 * Lowers writes to writable Streamix atoms into `.set(...)` calls, matching
 * the React and Vue compilers:
 *
 * `(click)="status = 'Saved'"` -> `(click)="status.set('Saved')"`
 *
 * A scope-member write keeps its property assignment because the scope setter
 * forwards to the backing atom. Assignments used as values call a writer
 * that also returns the assigned value.
 */
type EventWriteContext = Pick<
  WalkState,
  'template' | 'resolveReactiveSource' | 'resolveReactiveWritable' | 'isTemplateLocal'
> & { readonly useTemplateWriter?: () => void };

/**
 * Removes the wrappers Angular's template parser allows in an assignment
 * target but that do not change which object is written: parentheses,
 * non-null assertions, and the `$any(...)` cast the editor guidance uses.
 */
function unwrapWriteReceiver(node: AST): AST {
  let current = node;
  for (;;) {
    if (current instanceof ParenthesizedExpression || current instanceof NonNullAssert) {
      current = current.expression;
      continue;
    }
    if (current instanceof Call && current.receiver instanceof PropertyRead &&
        current.receiver.name === '$any' &&
        current.receiver.receiver instanceof ImplicitReceiver &&
        current.args.length === 1) {
      current = current.args[0];
      continue;
    }
    return current;
  }
}

/**
 * Finds an assignment that reaches through a source API member such as
 * `.value` or `.safeValue`.
 *
 * Resolvers prove that a path names a source; they do not make its value
 * object writable. Even when a custom resolver maps the full path
 * (`form.value.name`) back to the atom, lowering the write would mutate the
 * current snapshot without publishing a replacement, so the assignment must
 * fail before any lowering branch runs.
 */
function sourceApiMemberOwner(
  parts: readonly (string | undefined)[],
  resolveSource: SxReactiveSourceResolver,
): string | undefined {
  let prefix = '';

  for (let index = 0; index < parts.length - 1; index += 1) {
    const part = parts[index];
    if (part === undefined) return undefined;
    prefix = prefix ? `${prefix}.${part}` : part;
    if (!resolveSource(prefix)) continue;

    const member = parts[index + 1];
    if (member !== undefined && SOURCE_API_MEMBERS.has(member)) {
      return prefix;
    }
  }

  return undefined;
}

function eventWriteEdits(output: TmplAstBoundEvent, state: EventWriteContext): SxTemplateEdit[] {
  const resolveSource = state.resolveReactiveSource;
  if (!resolveSource) return [];

  const statements = new Set<object>();
  const root = (output.handler as ASTWithSource).ast;
  const start = output.handlerSpan.start.offset;
  const offset = htmlSourceOffsets(state.template, start, output.handlerSpan.end.offset);
  const quote = state.template[start - 1];
  if (root instanceof Chain) {
    for (const expression of root.expressions) statements.add(expression);
  } else if (root) {
    statements.add(root);
  }

  const edits: SxTemplateEdit[] = [];
  output.handler.visit(new class extends RecursiveAstVisitor {
    override visitBinary(expression: Binary, context: unknown): void {
      const firstNestedEdit = edits.length;
      super.visitBinary(expression, context);
      if (Binary.isAssignmentOperation(expression.operation)) {
        const parts: (string | undefined)[] = [];
        let target: AST = expression.left;
        let rootRead: PropertyRead | undefined;
        for (;;) {
          target = unwrapWriteReceiver(target);
          if (target instanceof PropertyRead || target instanceof SafePropertyRead) {
            parts.push(target.name);
            if (target instanceof PropertyRead) rootRead = target;
            target = target.receiver;
            continue;
          }
          if (target instanceof KeyedRead || target instanceof SafeKeyedRead) {
            parts.push(target.key instanceof LiteralPrimitive && typeof target.key.value === 'string' &&
              !target.key.value.includes('.') ? target.key.value : undefined);
            target = target.receiver;
            continue;
          }
          break;
        }
        if (!rootRead || !(target instanceof ThisReceiver ||
            (target instanceof ImplicitReceiver && !state.isTemplateLocal?.(rootRead)))) return;
        parts.reverse();
        const path = parts.every(part => part !== undefined) ? parts.join('.') : undefined;
        const source = path ? resolveSource(path) : undefined;
        const memberOwner = sourceApiMemberOwner(parts, resolveSource);
        if (memberOwner) {
          throw new Error(`Cannot assign to a member of Streamix source ${JSON.stringify(memberOwner)} in an Angular event expression. ` +
            'Assign the source itself with set(...), or model the fields with scope().');
        }
        const argument = '\0';
        const replaceAssignment = (replacement: string, readValues = false): void => {
          const rightStart = offset(expression.right.sourceSpan.start);
          const rightEnd = offset(expression.right.sourceSpan.end);
          let right = state.template.slice(rightStart, rightEnd);
          const rightEdits = edits.splice(firstNestedEdit);
          if (readValues) {
            for (const read of findTemplateSourceReads(expression.right, resolveSource,
              node => node instanceof PropertyRead && !!state.isTemplateLocal?.(node))) {
              const start = offset(read.start);
              const end = offset(read.last.nameSpan.end);
              if (rightEdits.some(edit => edit.start < end && start < edit.end)) continue;
              let text = `this.${read.source}.value`;
              if (quote === '"') text = text.replaceAll('"', '&quot;');
              if (quote === "'") text = text.replaceAll("'", '&#39;');
              rightEdits.push({ start, end, replacement: text });
            }
          }
          for (const edit of rightEdits.sort((left, right) => right.start - left.start)) {
            right = right.slice(0, edit.start - rightStart) + edit.replacement + right.slice(edit.end - rightStart);
          }
          if (quote === '"') replacement = replacement.replaceAll('"', '&quot;');
          if (quote === "'") replacement = replacement.replaceAll("'", '&#39;');
          edits.push({
            start: offset(expression.sourceSpan.start),
            end: offset(expression.sourceSpan.end),
            replacement: replacement.replace(argument, () => right),
          });
        };
        if (!source) {
          let prefix = '';
          for (let index = 0; index < parts.length - 1; index++) {
            const part = parts[index];
            if (part === undefined) break;
            prefix = prefix ? `${prefix}.${part}` : part;
            const owner = resolveSource(prefix);
            if (!owner) continue;
            const writable = state.resolveReactiveWritable?.(prefix);
            const fields = parts.slice(index + 1);
            if (expression.operation === '=' && path && !SOURCE_API_MEMBERS.has(fields[0]!) && !isScopeBackingSource(owner) &&
                (writable || !state.resolveReactiveWritable)) {
              state.useTemplateWriter?.();
              replaceAssignment(`this.${SX_TEMPLATE_WRITE_FIELD}.field(this.${writable?.source ?? prefix}, ${JSON.stringify(fields)}, ${argument})`, true);
              return;
            }
            throw new Error(`Cannot assign to a member of Streamix source ${JSON.stringify(prefix)} in an Angular event expression. ` +
              'Replace the whole value with set(...), or model the fields with scope().');
          }
        }

        if (path && source) {
          // When the integration exposes writability metadata, reject
          // assignments to read-only (derived) sources at build time. Scope
          // members without metadata keep their property assignment because
          // the scope setter forwards to the backing atom.
          const writable = state.resolveReactiveWritable?.(path);
          if (!writable && state.resolveReactiveWritable && !isScopeBackingSource(source)) {
            throw new Error(
              `Cannot assign to read-only Streamix source ${JSON.stringify(path)} in an Angular event expression. ` +
              'Use a component method instead.',
            );
          }
          if (writable || !isScopeBackingSource(source)) {
            const returnsValue = !statements.has(expression);
            const atom = `${returnsValue ? 'this.' : ''}${writable?.source ?? path}`;
            const operator = expression.operation.slice(0, -1);
            const logical = operator === '&&' || operator === '||' || operator === '??';
            const value = !operator || logical
              ? argument
              : `(${atom}.value) ${operator} (${argument})`;
            let replacement: string;
            if (returnsValue) {
              state.useTemplateWriter?.();
              replacement = `this.${SX_TEMPLATE_WRITE_FIELD}(${atom}, ${value})`;
            } else {
              // Writable statements are emitted for the setup context; the
              // template evaluates against the component instance directly.
              replacement = writable ? writable.write(value).replace(/^ctx\./, '') : `${path}.set(${value})`;
            }
            if (logical) replacement = `(${atom}.value) ${operator} ${replacement}`;
            // The right-hand side is a value position: reactive reads there
            // must observe the current value, matching React and Vue.
            replaceAssignment(replacement, true);
          }
        }
      }
    }
  }());
  return edits;
}

/**
 * Rewrites atom writes in event handlers to `.set(...)` before structural
 * blocks are lowered. Compiler-owned `@if`/`@for` blocks compile event
 * handlers themselves, so they must see the method-call form rather than an
 * assignment statement.
 */
export function lowerTemplateEventWrites(
  template: string,
  options: ParseSxTemplateOptions = {},
  useTemplateWriter?: () => void,
): string {
  const resolveReactiveSource = options.resolveReactiveSource ??
    adaptDependencySourceResolver(options.isDependencySource);
  if (!resolveReactiveSource) return template;

  const parsed = parseTemplate(template, 'inline-template.html', {
    preserveWhitespaces: options.preserveWhitespaces ?? false,
  });
  const edits: SxTemplateEdit[] = [];
  const target = new R3TargetBinder(null).bind({ template: parsed.nodes });
  const context: EventWriteContext = {
    template,
    resolveReactiveSource,
    resolveReactiveWritable: options.resolveReactiveWritable,
    isTemplateLocal: node => !!target.getExpressionTarget(node),
    useTemplateWriter,
  };
  const visitOutputs = (inputs: readonly TmplAstBoundAttribute[], outputs: readonly TmplAstBoundEvent[]): void => {
    // Two-way sugar is handled by the two-way pass, never as a raw assignment.
    const inputSpans = new Set(inputs.map(input => spanKey(input.sourceSpan)));
    for (const output of outputs) {
      if (inputSpans.has(spanKey(output.sourceSpan))) continue;
      edits.push(...eventWriteEdits(output, context));
    }
  };
  // Structural blocks store their children in version-specific shapes
  // (`IfBlock.branches`, `ForLoopBlock.item`, ...), so walk object values
  // generically instead of enumerating Angular node classes.
  const seen = new WeakSet<object>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const child of value) visit(child);
      return;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (value instanceof TmplAstElement || value instanceof TmplAstTemplate) {
      visitOutputs(value.inputs, value.outputs);
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(parsed.nodes);

  if (edits.length === 0) return template;
  let rewritten = template;
  for (const edit of edits.sort((left, right) => right.start - left.start)) {
    rewritten = rewritten.slice(0, edit.start) + edit.replacement + rewritten.slice(edit.end);
  }
  return rewritten;
}

function angularFallbackForNativeBinding(
  publicName: string,
  source: string,
): string {
  return angularFallbackForExpression(publicName, `${source}.value`, [source]);
}

/**
 * SSR fallback for a compiled expression binding. The normalized expression
 * already reads `value` from every reactive source, so Angular renders the
 * server value and hydration agrees with the compiled DOM.
 */
function angularFallbackForExpression(
  publicName: string,
  expression: string,
  dependencies: readonly string[] = [],
): string {
  const fallback = pendingSafeExpression(expression, dependencies)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;');
  return `[${publicName}]=\"${fallback}\"`;
}

function pendingSafeExpression(expression: string, dependencies: readonly string[]): string {
  if (dependencies.length === 0) return expression;
  const sources = [...new Set(dependencies)];
  const guarded = rewriteDependencyReads(expression, sources, source => `${SX_VIEW_SOURCE_FIELD}.read(${source})`);
  return `${SX_VIEW_SOURCE_FIELD}.ready([${sources.join(', ')}]) ? (${guarded}) : undefined`;
}



/**
 * Maps simple Angular native binding syntax to the equivalent direct sx kind.
 *
 * Unit-qualified styles (`[style.width.px]`) intentionally remain Angular-owned
 * because direct `sx.style.*` currently writes the provided value verbatim.
 */
function classifyExpressionBinding(
  publicName: string,
  node: string,
  expression: string,
  resolveReactiveSource?: SxReactiveSourceResolver,
): Omit<SxTemplateBinding, 'span'> | undefined {
  const analysis = analyzeSxExpression(expression, resolveReactiveSource, true);

  if (!analysis || analysis.mode !== 'expression') {
    return undefined;
  }

  const base = classifyNativeAngularBinding(
    publicName,
    node,
    analysis.expression,
  );

  if (!base) {
    return undefined;
  }

  return {
    ...base,
    kind: EXPRESSION_BINDING_KINDS[base.kind] ?? base.kind,
    dependencies: analysis.dependencies,
  };
}

/** Expression forms of the native binding kinds. */
const EXPRESSION_BINDING_KINDS: Partial<Record<SxBindingKind, SxBindingKind>> = {
  property: 'property-expression',
  attribute: 'attribute-expression',
  class: 'class-expression',
  style: 'style-expression',
};

/**
 * Two-way properties the compiler writes back, with the event and the value
 * expression that carry the DOM value. Everything else — URL/HTML sinks,
 * `attr.*`, `style.*`, component elements — is refused: those must keep
 * Angular's sanitizer in the write path.
 */
const TWO_WAY_REASON =
  'Two-way binding is only supported for a writable atom or scope member ' +
  'bound to a native `value`, `checked`, `selectedIndex`, or `valueAsNumber` ' +
  'property.';

interface SxTwoWayBinding {
  readonly property: string;
  readonly readExpression: string;
  readonly span: SxSourceSpan;
  readonly bindings: readonly Omit<SxTemplateBinding, 'span'>[];
}

/**
 * Recognizes `[(property)]="source"` on a native element. Angular desugars the
 * sugar into an input and a `propertyChange` output sharing one span; when the
 * source resolves to a writable atom the pair compiles to a property binding
 * plus a listener that writes the DOM value back.
 */
function collectTwoWayBindings(
  element: TmplAstElement,
  nodeId: string,
  state: WalkState,
): ReadonlyMap<string, SxTwoWayBinding> {
  const handled = new Map<string, SxTwoWayBinding>();

  if (element.name.includes('-')) {
    return handled;
  }

  for (const output of element.outputs) {
    if (output.phase != null || output.target != null) {
      continue;
    }

    if (!output.name.endsWith('Change')) {
      continue;
    }

    const property = output.name.slice(0, -'Change'.length);
    const mapping = TWO_WAY_NATIVE[property];

    if (!mapping) {
      continue;
    }

    const input = element.inputs.find(
      candidate =>
        candidate.sourceSpan.start.offset === output.sourceSpan.start.offset &&
        candidate.sourceSpan.end.offset === output.sourceSpan.end.offset,
    );

    if (!input) {
      continue;
    }

    const expression = bindingExpression(input);

    if (!expression) {
      continue;
    }

    // Angular's sugar passes the bound expression through as the handler.
    if (bindingHandlerSource(output.handler) !== expression) {
      continue;
    }

    const writable = state.resolveReactiveWritable?.(expression);

    if (!writable) {
      // Plain Angular state round-trips through Angular correctly; a reactive
      // read that cannot be written back would go stale.
      const reactive = !!state.resolveReactiveSource?.(expression);

      if (reactive) {
        throw new Error(angularOwnedReadError(expression, TWO_WAY_REASON));
      }

      continue;
    }

    handled.set(spanKey(input.sourceSpan), {
      property,
      readExpression: `${writable.source}.value`,
      span: {
        start: input.sourceSpan.start.offset,
        end: input.sourceSpan.end.offset,
      },
      bindings: [
        {
          kind: 'property',
          node: nodeId,
          source: writable.source,
          name: property,
        },
        {
          kind: 'event',
          node: nodeId,
          source: '',
          name: mapping.event,
          handler: writable.write(mapping.value),
        },
      ],
    });
  }

  return handled;
}

function bindingHandlerSource(handler: unknown): string {
  const source = (handler as { source?: unknown } | undefined)?.source;

  return typeof source === 'string' ? source.trim() : '';
}

function spanKey(span: {
  start: { offset: number };
  end: { offset: number };
}): string {
  return `${span.start.offset}:${span.end.offset}`;
}

function classifyNativeAngularBinding(
  publicName: string,
  node: string,
  source: string,
): Omit<SxTemplateBinding, 'span'> | undefined {
  if (publicName.startsWith('attr.')) {
    const name = publicName.slice('attr.'.length);
    const normalized = name.toLowerCase();
    const safe = normalized.startsWith('aria-') ||
      normalized.startsWith('data-') ||
      SAFE_AUTO_ATTRIBUTES.has(normalized);
    return name && safe
      ? { kind: 'attribute', node, source, name }
      : undefined;
  }

  if (publicName.startsWith('class.')) {
    const name = publicName.slice('class.'.length);
    return name && !name.includes('.')
      ? { kind: 'class', node, source, name }
      : undefined;
  }

  if (publicName.startsWith('style.')) {
    const name = publicName.slice('style.'.length);
    return name && !name.includes('.') && SAFE_AUTO_STYLES.has(name.toLowerCase())
      ? { kind: 'style', node, source, name }
      : undefined;
  }

  // Angular gives `[class]` and `[style]` special merge semantics, so do not
  // reinterpret them as ordinary DOM properties.
  if (
    !publicName ||
    publicName === 'class' ||
    publicName === 'style' ||
    publicName.startsWith('@') ||
    publicName.includes('.') ||
    publicName.includes('(') ||
    publicName.includes(')')
  ) {
    return undefined;
  }

  // A plain Angular `[name]` may be a directive/component input rather than a
  // DOM property. Only auto-lower names with unambiguous native DOM semantics;
  // arbitrary properties remain Angular-owned.
  const property = SAFE_DOM_PROPERTIES[publicName];
  return property
    ? { kind: 'property', node, source, name: property }
    : undefined;
}

/**
 * A `(event)="handler(...)"` binding the compiler installs directly.
 *
 * The handler must be a method call with literal arguments: it runs
 * imperatively at dispatch time, so a handler that reads Streamix state reads
 * the current value rather than needing a binding.
 */
export function classifyEventBinding(
  element: TmplAstElement,
  output: TmplAstBoundEvent,
  nodeId: string,
  template: string,
): Omit<SxTemplateBinding, 'span'> | undefined {
  const parsed = parseNativeEventBinding(
    element.name,
    output.name,
    output.phase,
    output.target,
    sourceText(template, output.handlerSpan),
  );

  if (!parsed) {
    return undefined;
  }

  return {
    kind: 'event',
    node: nodeId,
    source: `${parsed.method}(${parsed.argumentText})`,
    name: parsed.type,
    modifiers: parsed.modifiers.length > 0 ? parsed.modifiers : undefined,
  };
}

function isAngularDynamicNode(node: object): boolean {
  const name = (node as { constructor?: { name?: string } }).constructor?.name;
  return name === 'Template' ||
    name === 'IfBlock' ||
    name === 'ForLoopBlock' ||
    name === 'SwitchBlock' ||
    name === 'DeferredBlock';
}

/** Uses Angular's interpolation AST, including quoted braces and literal runs. */
function analyzeInterpolation(
  value: unknown,
  state: Pick<WalkState, 'template' | 'resolveReactiveSource'>,
): ReturnType<typeof analyzeSxExpression> {
  const ast = value instanceof Interpolation ? value : (value as { ast?: unknown })?.ast;
  if (!(ast instanceof Interpolation)) return undefined;
  const analyses = ast.expressions.map(expression => analyzeSxExpression(
    state.template.slice(expression.sourceSpan.start, expression.sourceSpan.end),
    state.resolveReactiveSource, true,
  ));
  const reactive = analyses.filter((analysis): analysis is NonNullable<typeof analysis> => !!analysis);
  if (!reactive.length) return undefined;
  if (ast.expressions.length === 1 && ast.strings.every(text => text === '')) return reactive[0];
  const parts: string[] = [];
  ast.expressions.forEach((expression, index) => {
    parts.push(jsStringLiteral(ast.strings[index]));
    const normalized = analyses[index]?.expression ??
      state.template.slice(expression.sourceSpan.start, expression.sourceSpan.end);
    parts.push('((' + normalized + ') ?? "")');
  });
  parts.push(jsStringLiteral(ast.strings[ast.strings.length - 1]));
  const combined = '[' + parts.join(', ') + '].join("")';
  return { expression: combined, dependencies: [...new Set(reactive.flatMap(analysis => analysis.dependencies))],
    mode: reactive.some(analysis => analysis.mode === 'unsupported') ||
      analyzeSxExpression(combined, state.resolveReactiveSource, true)?.mode === 'unsupported'
      ? 'unsupported' : 'expression',
    sourceTransparent: true };
}

function bindTextInterpolation(
  child: TmplAstBoundText,
  state: WalkState,
  nodeId: string,
  index?: number,
  wrapId?: string,
  textChildIndex?: number,
): void {
  if (state.hasLocalReads?.(child.value)) return;
  const analysis = analyzeInterpolation(child.value, state);
  if (!analysis) return;
  if (analysis.mode === 'unsupported') {
    if (state.allowAngularReads) return;
    throw new Error(angularOwnedReadError(analysis.dependencies[0], MIXED_STATE_REASON));
  }
  const span = { start: child.sourceSpan.start.offset, end: child.sourceSpan.end.offset };
  const pending = pendingSafeExpression(analysis.expression, analysis.dependencies);
  if (wrapId !== undefined) {
    state.nodes.push(wrapId);
    state.unstableTargets.add(wrapId);
    state.preMarkedNodes.add(wrapId);
    state.textWraps.set(span.start, wrapId);
    // The wrapper element carries the stable-target marker itself, so the
    // runtime addresses it like any other compiler-owned element and binds
    // the single text node Angular renders inside it.
    const inner = analysis.dependencies.length > 0
      ? '{{ ' + pending + ' }}'
      : state.template.slice(span.start, span.end);
    state.bindingEdits.push({
      ...span,
      replacement: `<span data-sx-node="${wrapId}">${inner}</span>`,
    });
  } else if (analysis.dependencies.length > 0) {
    state.bindingEdits.push({ ...span, replacement: '{{ ' + pending + ' }}' });
  }
  state.bindings.push({
    kind: analysis.mode === 'direct' ? 'text-node' : 'text-expression-node',
    node: wrapId ?? nodeId, name: wrapId !== undefined ? undefined : index === undefined ? undefined : String(index),
    textChildIndex,
    source: analysis.directSource ?? analysis.expression,
    dependencies: analysis.dependencies, span,
  });
  state.bindingSpans.push(span);
}
