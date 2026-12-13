export const delayMs = { min: 1000, max: 10000, step: 1000, default: 3000 } as const;
export function validDelay(value: unknown): value is number {
  return typeof value === 'number' && value >= delayMs.min && value <= delayMs.max &&
    (value - delayMs.min) % delayMs.step === 0;
}

export interface ModelId { provider: string; model: string }
export interface Model extends ModelId { name: string }
export interface Reasoning {
  efforts: readonly { id: string; name: string }[];
  defaultEffort?: string;
}
// Empty string follows the model default; an explicit "off" is a distinct choice.
export interface Selection extends ModelId { automatic: boolean; rewrites: boolean; reasoningEffort: string }
export interface Preferences extends Selection { delayMs: number }
export interface Catalog {
  models: Model[];
  selection: Selection | null;
  reasoning?: Reasoning;
  delayMs: number;
  canSave: boolean;
  unavailable: boolean;
}

export interface Replacement {
  start: number;
  end: number;
  original: string;
  replacement: string;
}
export interface Edit extends Replacement {
  reason: string;
  explanation?: string;
}
export interface Feedback {
  category: 'clarity' | 'delivery';
  explanation: string;
}
export interface Rewrite extends Replacement {
  feedback?: Feedback[];
}

export interface CheckUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextUsed: number;
  contextWindow?: number;
}
export type CheckResult = { usage?: CheckUsage } & (
  { edits: Edit[]; rewrites?: Rewrite[]; error?: never } |
  { error: 'configure' | 'failed' | 'invalid'; edits?: never; rewrites?: never });
export interface Requests {
  settings: Record<string, never>;
  save: Preferences;
  check: ModelId & { automatic: true; text: string; caret?: number; reasoningEffort?: string };
}
export interface Responses {
  settings: Catalog | { error: 'failed' };
  save: { selection: Selection; delayMs: number; reasoning?: Reasoning } | { error: 'saveFailed' };
  check: CheckResult;
}
export type Method = keyof Requests;
export type Reply<T> = { ok: true; value: T } |
  { ok: false; error: { code: string; message: string; details: Record<string, unknown> } };

export interface Lifecycle {
  effect(setup: () => () => void): void;
}
export interface Transport extends Lifecycle {
  connection: { rpc: {
    call<M extends Method>(channel: '/dsh-grammarly', method: M, data: Requests[M], signal: AbortSignal): Promise<Reply<Responses[M]>>;
  } };
}
