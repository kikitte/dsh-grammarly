import type { Lifecycle, Method, ModelId, Preferences, Reasoning, Reply, Responses } from './protocol.ts';

// Only the DSH service surface used by this plugin. The host supplies these
// objects at runtime; no copy of DSH is bundled with the plugin.
export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface CallConfig extends ModelId { maxTokens: number; reasoningEffort?: string }
export interface StreamOptions extends CallConfig {
  signal: AbortSignal;
  sessionId?: string;
  system: string;
  purpose: 'dsh-grammarly';
  tools?: ToolSchema[];
  messages: [{ role: 'user'; content: [{ type: 'text'; text: string }] }];
}
export interface Failure { code: string; message: string; status?: number }
export interface TokenUsage {
  inputTokens: number; outputTokens: number; totalTokens?: number;
  cacheReadTokens?: number; cacheWriteTokens?: number;
}
export type Chunk =
  | { type: 'block-start'; index: number; blockType: string }
  | { type: 'text-delta'; index: number; text: string }
  | { type: 'tool-call-delta'; index: number; id: string; name?: string; argumentsDelta: string }
  | { type: 'block-end'; index: number; block: { type: 'text' | 'reasoning'; text: string } |
      { type: 'tool-call'; id: string; name: string; arguments: string } }
  | { type: 'reasoning-delta'; text: string }
  | { type: 'usage'; usage: TokenUsage }
  | { type: 'finish'; reason: { kind: string; failure?: Failure } };

export interface ModelCall {
  config?: CallConfig;
  context?: { contextWindow: number };
  stream(options: StreamOptions): AsyncIterable<Chunk>;
}
export interface Llm extends Pick<ModelCall, 'stream'> {
  listProviders(): { id: string }[];
  listModels(provider: string): Promise<{ id: string; name: string; inputModalities?: string[] }[]>;
  resolveModelInfo?(provider: string, model: string, signal: AbortSignal): Promise<{ reasoning?: Reasoning }>;
  prepareCall?(config: CallConfig, signal: AbortSignal): Promise<ModelCall>;
}

export type Handler = (method: string, data: unknown, signal: AbortSignal,
  peer: { principal: { kind: string } }) => Promise<Reply<Responses[Method]>>;
export type PluginConfig = { [K in keyof Preferences]: { get(): Preferences[K] } };
export interface Host extends Lifecycle {
  llm: Llm;
  connection: { rpc: { handle(channel: '/dsh-grammarly', callback: Handler): void } };
  fiber: { entry?: object };
  get(key: 'configEditor'): {
    edit(entry: object, update: (old: Partial<Preferences>) => Preferences): Promise<void>;
  } | undefined;
}
