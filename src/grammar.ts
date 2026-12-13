import type { ModelCall } from './host.ts';
import type { CheckResult, Edit, Feedback, ModelId, Rewrite } from './protocol.ts';
import { system } from './prompt.ts';
import { checkUsage, readReport, reportTool, validateReport } from './report.ts';

export const maxTokens = 4096;

const unsafe = /[\u0000-\u001f\ue100-\ue11d\ufffc\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;
const sentenceSegments = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const isProse = (text: string) => text.isWellFormed() && /\p{L}/u.test(text) && !unsafe.test(text) && !/`|https?:\/\/|^\//i.test(text);

// Resolve offsets locally, including when the same sentence appears more than once.
export function sentenceAt(text: string, caret: number) {
  if (!Number.isInteger(caret) || caret < 0 || caret > text.length) return;
  const lineStart = caret === 0 ? 0 : text.lastIndexOf('\n', caret - 1) + 1;
  const newline = text.indexOf('\n', caret);
  const line = text.slice(lineStart, newline < 0 ? undefined : newline);
  if (!line.trim() || (text.slice(0, lineStart).match(/^\s*```/gm)?.length ?? 0) % 2) return;
  const sentences = sentenceSegments.segment(line);
  const part = sentences.containing(Math.min(caret - lineStart, line.length - 1));
  if (!part) return;
  const original = part.segment.trim();
  if (original.length > 600 || !isProse(original)) return;
  const start = lineStart + part.index + part.segment.indexOf(original);
  return { original, start, end: start + original.length };
}

// The model quotes words, never supplies edit coordinates. Resolve a unique
// match locally, then keep only disjoint, unambiguous single-line spans.
export function parseEdits(text: string, output: string): Edit[] {
  return parseResult(text, output).edits;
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

function parseResult(text: string, output: string, target?: ReturnType<typeof sentenceAt>, tool = false): { edits: Edit[]; rewrite?: Rewrite } {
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
    const needle = left + original + right;
    const at = text.indexOf(needle);
    if (at < 0 || at !== text.lastIndexOf(needle)) continue;
    const start = at + left.length, end = start + original.length;
    if (edits.some(other => start < other.end && end > other.start)) continue;
    const explanation = 'explanation' in item ? note(item.explanation) : '';
    edits.push({ start, end, original, replacement, reason: note(reason), ...(explanation ? { explanation } : {}) });
  }
  if (list.length && !edits.length) throw Error('format');
  edits.sort((a, b) => a.start - b.start);
  if (target && result && 'rewrite' in result && typeof result.rewrite === 'string') {
    const replacement = result.rewrite.trim();
    if (replacement.length <= 800 && replacement !== target.original && !unsafe.test(result.rewrite) && isProse(replacement) &&
        sentenceSegments.segment(replacement).containing(0)?.segment === replacement) {
      const feedback = styleFeedback('feedback' in result ? result.feedback : undefined);
      return { edits, rewrite: { ...target, replacement, ...(feedback.length ? { feedback } : {}) } };
    }
  }
  return { edits };
}

// Per host activation, never per draft. Codex maps sessionId to its prompt cache key.
// Keep this identity separate from chat and store no messages or results here.
export function createCheckState() {
  return { textOnly: new Set<string>(), codexSessionId: crypto.randomUUID() };
}

export async function checkText(call: ModelCall, { provider, model }: ModelId,
    text: string, signal: AbortSignal, caret?: number, state = createCheckState()): Promise<CheckResult> {
  signal.throwIfAborted();
  const target = caret === undefined ? undefined : sentenceAt(text, caret);
  const route = JSON.stringify([provider, model]);
  const useTool = !state.textOnly.has(route);
  // Put the changing sentence last so appending text preserves the draft prefix.
  const content = JSON.stringify({ draft: text, sentence: target?.original ?? null });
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
  try { return { ...parseResult(text, output.json, target, output.tool), ...stats }; }
  catch { return { error: 'invalid', ...stats }; }
}
