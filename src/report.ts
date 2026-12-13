import type { Chunk, Failure, TokenUsage, ToolSchema } from './host.ts';
import type { CheckUsage } from './protocol.ts';

// A declaration for this one stream, not a registered DSH tool. Its arguments
// are the result; no tool is executed and no tool response goes to the model.
export const reportName = 'report_grammar_result';
export const maxRewrites = 20;
const explanation = { type: 'string', minLength: 1, maxLength: 220, description: 'One short sentence in the affected prose’s language.' };
const editProperties = {
  original: { type: 'string', minLength: 1, maxLength: 180 },
  replacement: { type: 'string', maxLength: 220 },
  reason: { type: 'string', description: 'Short issue title in the draft language.' },
  explanation,
  left: { type: 'string', description: 'Exact preceding context to disambiguate repeated text, otherwise empty.' },
  right: { type: 'string', description: 'Exact following context to disambiguate repeated text, otherwise empty.' },
};

export function reportTool(): ToolSchema {
  return {
    name: reportName,
    description: 'Report the complete proofreading result once. Use an empty edits array for a correct draft.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['edits', 'rewrites'],
      properties: {
        edits: { type: 'array', maxItems: 20, items: {
          type: 'object', additionalProperties: false, required: ['original', 'replacement', 'reason', 'explanation'], properties: editProperties,
        } },
        rewrites: { type: 'array', maxItems: maxRewrites, description: 'Improved sentences throughout the draft, in reading order.', items: {
          type: 'object', additionalProperties: false, required: ['original', 'replacement', 'feedback'],
          properties: {
            original: { type: 'string', minLength: 1, maxLength: 600, description: 'Exact full sentence without surrounding whitespace.' },
            replacement: { type: 'string', minLength: 1, maxLength: 800 },
            feedback: { type: 'array', maxItems: 2, description: 'Only explain style changes in this sentence, once per category.', items: {
              type: 'object', additionalProperties: false, required: ['category', 'explanation'],
              properties: { category: { type: 'string', enum: ['clarity', 'delivery'] }, explanation },
            } },
          },
        } },
      },
    },
  };
}

// DSH exposes JSON Schema for tool arguments but not a strict-mode flag.
// Keep accepting older reports. Optional commentary is filtered separately so
// an unusable explanation never invalidates a good correction.
export function validateReport(value: unknown) {
  if (!value || typeof value !== 'object' || !('edits' in value) || !Array.isArray(value.edits) || value.edits.length > 20) throw Error('report');
  if ('rewrites' in value) {
    if (!Array.isArray(value.rewrites) || value.rewrites.length > maxRewrites ||
        Object.keys(value).some(k => k !== 'edits' && k !== 'rewrites')) throw Error('rewrites');
  } else {
    if (!('rewrite' in value) || Object.keys(value).some(k => k !== 'edits' && k !== 'rewrite' && k !== 'feedback')) throw Error('report');
    if (value.rewrite !== null && (typeof value.rewrite !== 'string' || value.rewrite.length > 800)) throw Error('rewrite');
  }
  for (const edit of value.edits as unknown[]) {
    if (!edit || typeof edit !== 'object' || !('original' in edit) || !('replacement' in edit) ||
        Object.entries(edit).some(([k, v]) => !Object.hasOwn(editProperties, k) || (k !== 'explanation' && typeof v !== 'string'))) throw Error('edit');
  }
}

// Only explicit capability rejections count. A timeout, bad schema or malformed
// report does not imply that this model lacks tool support.
function unsupported(failure: Failure) {
  if (/^(UNSUPPORTED_TOOLS|TOOLS_NOT_SUPPORTED|UNSUPPORTED_TOOL_CALLING)$/i.test(failure.code)) return true;
  if (failure.status !== undefined && ![400, 404, 422].includes(failure.status)) return false;
  return /\b(?:tools?|tool calling|function calling)\b['"` ]*(?:is |are )?(?:not supported|unsupported|not available)\b|\b(?:does not support|doesn't support|cannot use) (?:tools?|tool calling|function calling)\b/i.test(failure.message);
}

type ReportOutput = { json: string; tool: boolean } | { error: 'failed' | 'invalid'; unsupported?: boolean };

function count(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

// DSH reports disjoint input buckets; output already includes reasoning.
// Only numeric counters from the adapter cross the RPC boundary.
export function checkUsage(raw: TokenUsage, window?: number): CheckUsage | undefined {
  if (!raw || !count(raw.inputTokens) || !count(raw.outputTokens)) return;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens } = raw;
  if ((cacheReadTokens !== undefined && !count(cacheReadTokens)) ||
      (cacheWriteTokens !== undefined && !count(cacheWriteTokens))) return;
  const sum = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0) + outputTokens;
  if (!count(sum)) return;
  return { inputTokens, outputTokens, contextUsed: count(totalTokens) && totalTokens >= sum ? totalTokens : sum,
    ...(count(cacheReadTokens) ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens ? { cacheWriteTokens } : {}),
    ...(count(window) && window > 0 ? { contextWindow: window } : {}) };
}

export async function readReport(stream: AsyncIterable<Chunk>, signal: AbortSignal, allowTool: boolean,
    onUsage: (usage: TokenUsage) => void): Promise<ReportOutput> {
  const text = new Map<number, string>();
  let size = 0;
  let call: { index: number; name: string; id: string; args: string; closed: boolean } | undefined;
  for await (const chunk of stream) {
    signal.throwIfAborted();
    if (chunk.type === 'finish') {
      const { kind, failure } = chunk.reason;
      if (kind === 'error' && failure && allowTool && !call && !size && unsupported(failure)) {
        return { error: 'failed', unsupported: true };
      }
      if (kind !== 'stop' && kind !== 'tool-calls') return { error: 'failed' };
      // Never interpret accompanying prose as a second or substitute result.
      if (call) {
        if (call.name !== reportName || (!call.closed && kind !== 'tool-calls')) return { error: 'invalid' };
        return { json: call.args, tool: true };
      }
      if (kind === 'tool-calls') return { error: 'invalid' };
      return { json: [...text.values()].join(''), tool: false };
    }
    if (chunk.type === 'usage') { onUsage(chunk.usage); continue; }
    if (chunk.type === 'reasoning-delta') continue;
    const { index } = chunk;
    const part = chunk.type === 'block-end' ? chunk.block : chunk;
    if (part.type === 'tool-call-delta' || part.type === 'tool-call' ||
        (part.type === 'block-start' && part.blockType === 'tool-call')) {
      call ??= { index, name: '', id: '', args: '', closed: false };
      if (!allowTool || call.index !== index || call.closed || text.has(index)) return { error: 'invalid' };
      if (part.type === 'block-start') continue;
      if ((part.id && call.id && part.id !== call.id) || (part.name && part.name !== reportName)) return { error: 'invalid' };
      call.id ||= part.id;
      call.name ||= part.name ?? '';
      // Adapters can re-serialize parsed arguments at block-end. That value
      // supersedes the deltas; appending it would duplicate the JSON.
      if (part.type === 'tool-call') {
        if (part.name !== reportName) return { error: 'invalid' };
        call.args = part.arguments;
        call.closed = true;
      } else call.args += part.argumentsDelta;
    } else if (part.type === 'text-delta' || part.type === 'text') {
      if (call?.index === index) return { error: 'invalid' };
      const previous = text.get(index) ?? '';
      const next = part.type === 'text-delta' ? previous + part.text : part.text;
      size += next.length - previous.length;
      text.set(index, next);
    }
    if (size + (call?.args.length ?? 0) > 65536) return { error: 'invalid' };
  }
  return { error: 'failed' };
}
