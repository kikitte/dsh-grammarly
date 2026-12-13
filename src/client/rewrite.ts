import type { Replacement } from '../protocol.ts';

interface Preview {
  rev: number;
  edit: Replacement;
  apply(): void;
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
