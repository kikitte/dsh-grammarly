import type { CheckUsage } from '../protocol.ts';
import type { Label } from './locale.ts';

const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });
function share(part: number, total: number) {
  const value = percent.format(part / total);
  if (part > 0 && value === percent.format(0)) return `<${percent.format(0.0001)}`;
  if (part < total && value === percent.format(1)) return `>${percent.format(0.9999)}`;
  return value;
}

export function usageRows(usage: CheckUsage): [Label, string][] {
  const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, contextUsed, contextWindow } = usage;
  const prompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  const rows: [Label, string][] = [
    ['cacheHit', cacheReadTokens !== undefined && prompt > 0 ? share(cacheReadTokens, prompt) : '—'],
    ['uncachedInput', inputTokens.toLocaleString()],
    ['cachedInput', cacheReadTokens?.toLocaleString() ?? '—'],
  ];
  if (cacheWriteTokens) rows.push(['cacheWrite', cacheWriteTokens.toLocaleString()]);
  rows.push(['output', outputTokens.toLocaleString()],
    ['contextUsed', contextWindow
      ? `${contextUsed.toLocaleString()} / ${contextWindow.toLocaleString()} (${share(contextUsed, contextWindow)})`
      : contextUsed.toLocaleString()]);
  return rows;
}
