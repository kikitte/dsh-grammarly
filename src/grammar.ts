import type { ModelCall } from './host.ts';
import type { CheckResult, Edit, Feedback, ModelId, Rewrite } from './protocol.ts';
import { system } from './prompt.ts';
import { checkUsage, maxRewrites, readReport, reportTool, validateReport } from './report.ts';

export const maxTokens = 8192;

const unsafe = /[\u0000-\u001f\ue100-\ue11d\ufffc\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const sentenceSegments = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const isProse = (text: string) => text.isWellFormed() && /\p{L}/u.test(text) && !unsafe.test(text) && !/`|https?:\/\/|^\//i.test(text);

function* proseLines(text: string) {
  let fence: string | undefined;
  let offset = 0;
  for (const line of text.split('\n')) {
    const start = offset;
    offset += line.length + 1;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined;
      continue;
    }
    if (marker) { fence = marker; continue; }
    if (line.trim()) yield { line, start };
  }
}

// Resolve all coordinates locally. Only legacy single-rewrite reports need a caret.
function* sentences(text: string, caret?: number) {
  for (const { line, start: offset } of proseLines(text)) {
    if (caret !== undefined && (caret < offset || caret > offset + line.length)) continue;
    for (const part of sentenceSegments.segment(line)) {
      if (caret !== undefined && (caret < offset + part.index ||
          Math.min(caret - offset, line.length - 1) >= part.index + part.segment.length)) continue;
      const original = part.segment.trim();
      if (original.length > 600 || !isProse(original)) continue;
      const start = offset + part.index + part.segment.indexOf(original);
      yield { original, start, end: start + original.length };
    }
  }
}

export function sentenceAt(text: string, caret: number) {
  if (Number.isInteger(caret)) return sentences(text, caret).next().value;
}

// The model quotes words, never supplies edit coordinates.
export function parseEdits(text: string, output: string): Edit[] {
  return parseResult(text, output).edits;
}

// A repeated quote is safe only when it identifies one place per identical
// prose line. Never guess which word in a line or which of two readings fits.
function matchStarts(text: string, needle: string): number[] {
  const first = text.indexOf(needle);
  if (first < 0) return [];
  if (first === text.lastIndexOf(needle)) return [first];
  if (needle.includes('\n')) return [];

  const starts: number[] = [];
  let repeated: string | undefined;
  for (const { line, start } of proseLines(text)) {
    const at = line.indexOf(needle);
    if (at < 0) continue;
    if (at !== line.lastIndexOf(needle) || !isProse(line) || (repeated !== undefined && line !== repeated)) return [];
    repeated = line;
    // Still check later matches for ambiguity, even beyond the report limit.
    if (starts.length < 20) starts.push(start + at);
  }
  return starts;
}

function note(value: unknown) {
  return typeof value === 'string' && value.length <= 220 && value.isWellFormed() && !unsafe.test(value) && /\p{L}/u.test(value)
    ? value.trim() : '';
}

function styleFeedback(value: unknown) {
  const feedback: Feedback[] = [];
  if (!Array.isArray(value) || value.length > 2) return feedback;
  for (const item of value as unknown[]) {
    if (!item || typeof item !== 'object' || !('category' in item) || !('explanation' in item) || Object.keys(item).length !== 2) continue;
    const { category } = item;
    const explanation = note(item.explanation);
    if ((category === 'clarity' || category === 'delivery') && explanation &&
        !feedback.some(f => f.category === category || f.explanation === explanation)) feedback.push({ category, explanation });
  }
  return feedback;
}

function improvement(original: string, value: unknown, notes: unknown) {
  if (typeof value !== 'string' || unsafe.test(value)) return;
  const replacement = value.trim();
  if (replacement.length > 800 || replacement === original || !isProse(replacement) ||
      sentenceSegments.segment(replacement).containing(0)?.segment !== replacement) return;
  const feedback = styleFeedback(notes);
  return { replacement, ...(feedback.length ? { feedback } : {}) };
}

function parseRewrites(text: string, result: object, caret?: number): Rewrite[] {
  if (!('rewrites' in result)) {
    if (!('rewrite' in result) || caret === undefined) return [];
    // The current request doesn't identify a caret sentence. An unquoted
    // legacy answer is only unambiguous if the whole draft is that sentence.
    const target = sentenceAt(text, caret);
    if (!target || target.original !== text.trim()) return [];
    const change = improvement(target.original, result.rewrite, 'feedback' in result ? result.feedback : undefined);
    return change ? [{ ...target, ...change }] : [];
  }
  if (!Array.isArray(result.rewrites) || result.rewrites.length > maxRewrites) return [];
  const changes = new Map<string, ReturnType<typeof improvement>>();
  for (const item of result.rewrites as unknown[]) {
    if (!item || typeof item !== 'object' || !('original' in item) || typeof item.original !== 'string' ||
        !('replacement' in item) || Object.keys(item).some(k => !['original', 'replacement', 'feedback'].includes(k))) continue;
    const change = improvement(item.original, item.replacement, 'feedback' in item ? item.feedback : undefined);
    if (!change) continue;
    // Never choose between conflicting alternatives for the same sentence.
    if (!changes.has(item.original)) changes.set(item.original, change);
    else if (changes.get(item.original)?.replacement !== change.replacement) changes.set(item.original, undefined);
  }
  const rewrites: Rewrite[] = [];
  if (!changes.size) return rewrites;
  for (const target of sentences(text)) {
    const change = changes.get(target.original);
    if (change) rewrites.push({ ...target, ...change });
    if (rewrites.length === maxRewrites) break;
  }
  return rewrites;
}

function parseResult(text: string, output: string, caret?: number, tool = false): { edits: Edit[]; rewrites?: Rewrite[] } {
  const raw = tool ? output : output.trim().replace(/^```(?:json)?\s*([\s\S]+?)\s*```$/i, '$1');
  const parsed: unknown = JSON.parse(raw);
  if (tool) validateReport(parsed);
  const result = parsed && typeof parsed === 'object' && 'edits' in parsed ? parsed : undefined;
  const list = result ? result.edits : parsed;
  if (!Array.isArray(list) || list.length > 20) throw Error('format');
  const edits: Edit[] = [];
  for (const item of list as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const { original, replacement, left = '', right = '', reason = '' } = item as Record<string, unknown>;
    if (typeof original !== 'string' || typeof replacement !== 'string' || typeof left !== 'string' ||
        typeof right !== 'string' || typeof reason !== 'string' ||
        !original.trim() || original === replacement || original.length > 180 || replacement.length > 220 ||
        unsafe.test(original + replacement) ||
        !original.isWellFormed() || !replacement.isWellFormed()) continue;
    const explanation = 'explanation' in item ? note(item.explanation) : '';
    for (const at of matchStarts(text, left + original + right)) {
      const start = at + left.length, end = start + original.length;
      if (edits.some(other => start < other.end && end > other.start)) continue;
      edits.push({ start, end, original, replacement, reason: note(reason), ...(explanation ? { explanation } : {}) });
    }
  }
  const rewrites = result ? parseRewrites(text, result, caret) : [];
  if (list.length && !edits.length && !rewrites.length) throw Error('format');
  edits.sort((a, b) => a.start - b.start);
  if (edits.length > 20) edits.length = 20;
  return rewrites.length ? { edits, rewrites } : { edits };
}

// Per host activation, never per draft. Codex maps sessionId to its prompt cache key.
// Keep this identity separate from chat and store no messages or results here.
export function createCheckState() {
  return { textOnly: new Set<string>(), codexSessionId: crypto.randomUUID() };
}

export async function checkText(call: ModelCall, { provider, model }: ModelId,
    text: string, signal: AbortSignal, caret?: number, state = createCheckState()): Promise<CheckResult> {
  signal.throwIfAborted();
  const route = JSON.stringify([provider, model]);
  const useTool = !state.textOnly.has(route);
  // No second copy of the prose or cursor-dependent suffix in the request.
  const content = JSON.stringify({ draft: text });
  const stream = call.stream({ ...call.config, provider, model, signal, system,
    purpose: 'dsh-grammarly', maxTokens,
    ...(provider === 'openai-codex' ? { sessionId: state.codexSessionId } : {}),
    ...(useTool ? { tools: [reportTool()] } : {}),
    messages: [{ role: 'user', content: [{ type: 'text', text: content }] }],
  });
  let usage: CheckResult['usage'];
  const output = await readReport(stream, signal, useTool, raw => {
    // Usage chunks are cumulative snapshots, not deltas.
    usage = checkUsage(raw, call.context?.contextWindow);
  });
  signal.throwIfAborted();
  const stats = usage ? { usage } : {};
  if ('error' in output) {
    // Never send the same draft again to probe for tool support.
    if (output.unsupported) state.textOnly.add(route);
    return { error: output.error, ...stats };
  }
  try { return { ...parseResult(text, output.json, caret, output.tool), ...stats }; }
  catch { return { error: 'invalid', ...stats }; }
}
