import type { Edit, Feedback, Replacement, Rewrite } from '../protocol.ts';

// Reuse the word explanations, but only for corrections in this sentence.
export function rewriteFeedback(rewrite: Rewrite, edits: Edit[]) {
  const groups: { category: 'grammar' | Feedback['category']; notes: string[] }[] = [];
  const grammar = new Set<string>();
  for (const edit of edits) {
    if (edit.start >= rewrite.start && edit.end <= rewrite.end && edit.explanation) grammar.add(edit.explanation);
  }
  if (grammar.size) groups.push({ category: 'grammar', notes: [...grammar] });
  for (const category of ['clarity', 'delivery'] as const) {
    const note = rewrite.feedback?.find(item => item.category === category)?.explanation;
    if (note && !grammar.has(note)) groups.push({ category, notes: [note] });
  }
  return groups;
}

// The preview stays tied to the checked sentence even if the cursor moves.
export function rewriteOccurrence(text: string, { original, start }: Rewrite) {
  if (text.indexOf(original) === text.lastIndexOf(original)) return;
  const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
  let count = 0, selected = 0;
  for (const { segment, index } of sentences.segment(text)) {
    if (segment.trim() !== original) continue;
    count++;
    if (index + segment.indexOf(original) === start) selected = count;
  }
  if (selected && count > 1) return `${selected}/${count}`;
}

export type RewriteAction = 'previous' | 'next' | 'accept' | 'dismiss' | 'all';

export function navigate(index: number, count: number, direction: 'previous' | 'next') {
  return (index + (direction === 'next' ? 1 : -1) + count) % count;
}

export interface Preview {
  rev: number;
  edit: Rewrite;
  selected: number;
  count: number;
  occurrence?: string;
  groups: ReturnType<typeof rewriteFeedback>;
  decide(action: RewriteAction): void;
}

// The composer tools and the full-width dock are separate React slots. Only
// the tool that owns the current suggestion can publish or withdraw its action.
export function rewritePreviews() {
  const previews = new Map<string, Preview>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(fn => fn());
  return {
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    get: (session: string) => previews.get(session),
    show(session: string, preview: Preview) {
      previews.set(session, preview);
      notify();
      return () => {
        if (previews.get(session) === preview) {
          previews.delete(session);
          notify();
        }
      };
    },
  };
}

// Only render the new sentence. A word-level common subsequence lets changed
// words stand out without painting the unchanged words between two edits.
export function rewriteParts({ original, replacement }: Replacement) {
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'word' });
  const split = (text: string) => Array.from(segmenter.segment(text), part => part.segment);
  const a = split(original), b = split(replacement);
  const lengths = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      lengths[i][j] = a[i - 1] === b[j - 1] ? lengths[i - 1][j - 1] + 1 : Math.max(lengths[i - 1][j], lengths[i][j - 1]);
    }
  }
  const changed = b.map(token => !!token.trim());
  let i = a.length, j = b.length;
  while (i && j) {
    if (a[i - 1] === b[j - 1]) { changed[--j] = false; i--; }
    else if (lengths[i - 1][j] >= lengths[i][j - 1]) i--;
    else j--;
  }
  return b.map((text, index) => ({ text, changed: changed[index] }));
}
