import type { Edit, Replacement } from '../protocol.ts';
import type { Editor, Paragraph, WebContext } from './web.ts';

// The Lexical getter is the version-specific part of this integration. Never
// fall back to rewriting the clipboard projection, which expands references.
export function composer(ctx: WebContext, sessionId: string) {
  const scope = ctx.get('sessions').scope(sessionId);
  const conversation = scope.get('conversation') ?? ctx.get('conversation');
  return conversation.input.for(scope);
}

// Keep detect coordinates (one UTF-16 unit per chip, one newline per gap).
// Flattened DOM text has no linebreaks and includes editable text references.
// Keep those two coordinate systems separate; mask references for the model.
export function project(blocks: Paragraph[]) {
  let text = '', flat = '';
  const spans: { start: number; end: number; flat: number }[] = [];
  blocks.forEach((block, i) => {
    if (block.type !== 'paragraph') throw Error('unsupported block');
    if (i) text += '\n';
    for (const node of block.children) {
      switch (node.type) {
        case 'quote': case 'command-chip': case 'reference-chip': text += '\ufffc'; break;
        case 'linebreak': text += '\n'; break;
        case 'composer-text-ref':
          if (typeof node.text !== 'string') throw Error('invalid reference');
          text += '\ufffc'.repeat(node.text.length);
          flat += node.text;
          break;
        case 'text':
          if (typeof node.text !== 'string') throw Error('invalid text');
          spans.push({ start: text.length, end: text.length + node.text.length, flat: flat.length });
          text += node.text;
          flat += node.text;
          break;
        default: throw Error('unsupported leaf');
      }
    }
  });
  return { text, flat, spans };
}

export function snapshot(editor: Editor) {
  return project(editor.getEditorState().toJSON().root.children);
}

export const editEvents = ['beforeinput', 'input', 'paste', 'cut', 'compositionend', 'keydown'] as const;

// Lexical can handle deletion on keydown without a native input event.
// Include modified keys for whole-word deletion; draftRev confirms an edit.
export function isEditGesture(event: Pick<Event, 'type' | 'isTrusted'> & { key?: string; isComposing?: boolean }) {
  if (!event.isTrusted) return false;
  if (event.type === 'keydown') return !event.isComposing && (event.key === 'Backspace' || event.key === 'Delete');
  return editEvents.some(type => type === event.type);
}

export function draftIssue(text: string) {
  if (!text.replaceAll('\ufffc', '').trim()) return 'empty';
  if (text.length > 12000) return 'long';
  return null;
}

export interface WordHit { index: number; fragment: number }

// A marked phrase can wrap across lines. Anchor to the fragment actually clicked.
type Bounds = Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'>;
export function wordAt(lines: readonly ArrayLike<Bounds>[], x: number, y: number): WordHit | null {
  for (const [index, rects] of lines.entries()) {
    const fragment = Array.from(rects).findIndex(r =>
      r.right > r.left && r.left <= x && x <= r.right && r.top <= y && y <= r.bottom + 3);
    if (fragment >= 0) return { index, fragment };
  }
  return null;
}

export function rangesFor(root: HTMLElement, projection: ReturnType<typeof project>, edits: Edit[]) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win) throw Error('missing window');
  const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number; end: number }[] = [];
  let flat = '';
  for (let node; (node = walker.nextNode());) {
    if (!(node instanceof win.Text) || !node.parentElement?.isContentEditable || !node.length) continue;
    nodes.push({ node, start: flat.length, end: flat.length + node.length });
    flat += node.data;
  }
  if (flat !== projection.flat) throw Error('render mismatch');
  return edits.map(({ start, end, original }) => {
    if (projection.text.slice(start, end) !== original || /[\n\ufffc]/.test(original)) throw Error('stale');
    const span = projection.spans.find(s => s.start <= start && start < s.end);
    if (!span) throw Error('missing span');
    const from = span.flat + start - span.start, to = from + original.length;
    const first = nodes.find(n => n.end > from), last = nodes.find(n => n.end >= to);
    if (!first || !last) throw Error('missing range');
    const range = doc.createRange();
    range.setStart(first.node, from - first.start);
    range.setEnd(last.node, to - last.start);
    if (range.toString() !== original) throw Error('range mismatch');
    return range;
  });
}

// Show two nearby words on each side, without crossing a line or a masked reference.
export function suggestionContext(text: string, { start, end }: Edit) {
  const words = new Intl.Segmenter(undefined, { granularity: 'word' });
  function excerpt(side: string, before: boolean) {
    const parts = Array.from(words.segment(side));
    if (before) parts.reverse();
    let count = 0, result = '';
    for (const { segment, isWordLike } of parts) {
      if (isWordLike) count++;
      if (count > 2 || result.length + segment.length > 22) {
        // If the nearest word is too long, retain its separator next to the edit.
        if (!result.trim()) return before ? '…' + result : result + '…';
        return before ? '…' + result.trimStart() : result.trimEnd() + '…';
      }
      result = before ? segment + result : result + segment;
    }
    return result;
  }
  const boundary = /[\r\n\u2028\u2029\ufffc]/u;
  return {
    before: excerpt(text.slice(Math.max(0, start - 64), start).split(boundary).at(-1)!, true),
    after: excerpt(text.slice(end, end + 64).split(boundary)[0], false),
  };
}

export function afterEdit<T extends { text: string; edits: Edit[] }>(report: T, edit: Replacement, rev: number):
    Omit<T, 'rev' | 'rewrite'> & { rev: number; rewrite: undefined } {
  const { start, end, replacement } = edit;
  const delta = replacement.length - (end - start);
  const text = report.text.slice(0, start) + replacement + report.text.slice(end);
  // A sentence rewrite can supersede several marks. Keep only disjoint edits.
  const edits = report.edits.filter(e => e.end <= start || e.start >= end).map(e => e.start < end ? e :
    { ...e, start: e.start + delta, end: e.end + delta });
  return { ...report, text, rev, edits, rewrite: undefined };
}
