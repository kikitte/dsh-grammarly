import z from '@deepseek-ai/schemastery';
import { checkText, createCheckState, maxTokens } from './grammar.ts';
import { delayMs, validDelay } from './protocol.ts';
import type { Host, Llm, PluginConfig } from './host.ts';
import type { Method, ModelId, Reply, Responses, Selection } from './protocol.ts';

// On cold start, connection can exist before the WebServer that mounts RPC routes.
export const inject = ['connection', 'llm', 'webServer'];
export const Config = z.object({
  provider: z.string().default('').volatile(),
  model: z.string().default('').volatile(),
  reasoningEffort: z.string().default('').volatile(),
  automatic: z.boolean().default(false).volatile(),
  rewrites: z.boolean().default(true).volatile(),
  delayMs: z.union([
    z.number().min(delayMs.min).max(delayMs.max).step(delayMs.step),
    // Accept older profiles without rewriting them. New saves only accept whole seconds.
    z.transform(z.number().min(500).max(5000).step(500),
      ms => Math.max(delayMs.min, Math.ceil(ms / delayMs.step) * delayMs.step)),
    z.transform(z.number().min(11000).max(15000).step(1000), () => delayMs.max),
  ]).default(delayMs.default).volatile(),
});

async function textModels(llm: Llm, provider: string) {
  return (await llm.listModels(provider)).filter(m => !m.inputModalities || m.inputModalities.includes('text'))
    .map(({ id: model, name }) => ({ provider, model, name }));
}

async function catalog(llm: Llm) {
  const groups = await Promise.allSettled(llm.listProviders().map(({ id }) => textModels(llm, id)));
  return groups.flatMap(g => g.status === 'fulfilled' ? g.value : []);
}

function isModel(data: unknown): data is ModelId {
  return typeof data === 'object' && data !== null &&
    'provider' in data && typeof data.provider === 'string' && !!data.provider &&
    'model' in data && typeof data.model === 'string' && !!data.model;
}
const same = (a: ModelId, b: ModelId) => a.provider === b.provider && a.model === b.model;
async function available(llm: Llm, selection: ModelId) {
  return llm.listProviders().some(p => p.id === selection.provider) &&
    (await textModels(llm, selection.provider)).some(m => same(m, selection));
}

// Resolve capabilities only for the selected route, never for every catalog entry.
async function reasoningFor(llm: Llm, { provider, model }: ModelId, signal: AbortSignal) {
  try {
    return (await llm.resolveModelInfo?.(provider, model, signal))?.reasoning;
  } catch {
    signal.throwIfAborted();
    // A missing capability lookup must not prevent using provider defaults.
    return undefined;
  }
}
const ok = <T extends Responses[Method]>(value: T): Reply<T> => ({ ok: true, value });

export function apply(ctx: Host, config: PluginConfig) {
  const lifetime = new AbortController();
  const checkState = createCheckState();
  ctx.effect(() => () => lifetime.abort());
  const current = () => ({ provider: config.provider.get(), model: config.model.get(),
    automatic: config.automatic.get(), rewrites: config.rewrites.get(), reasoningEffort: config.reasoningEffort.get() });

  ctx.connection.rpc.handle('/dsh-grammarly', async (method, data, signal, peer) => {
    if (peer.principal.kind !== 'owner') return { ok: false,
      error: { code: 'grammar/forbidden', message: 'Owner access required.', details: {} } };
    try {
      signal.throwIfAborted();
      if (method === 'settings') {
        const models = await catalog(ctx.llm);
        const saved = current();
        const known = models.some(m => same(m, saved));
        const reasoning = known ? await reasoningFor(ctx.llm, saved, signal) : undefined;
        const canSave = !!ctx.fiber.entry && typeof ctx.get('configEditor')?.edit === 'function';
        return ok<Responses['settings']>({ models, canSave, reasoning, selection: known ? saved : null,
          delayMs: config.delayMs.get(), unavailable: !!saved.model && !known });
      }
      if (method === 'save') {
        const editor = ctx.get('configEditor');
        const entry = ctx.fiber.entry;
        if (!editor || !entry || !isModel(data) || !('automatic' in data) || typeof data.automatic !== 'boolean' ||
            !('rewrites' in data) || typeof data.rewrites !== 'boolean' || !('delayMs' in data) || !validDelay(data.delayMs) ||
            !await available(ctx.llm, data)) return ok({ error: 'saveFailed' });
        const { provider, model, automatic, rewrites, delayMs } = data;
        const previous = current();
        const retained = same(previous, data) ? previous.reasoningEffort : '';
        const reasoningEffort = 'reasoningEffort' in data ? data.reasoningEffort : retained;
        const reasoning = await reasoningFor(ctx.llm, data, signal);
        // Losing a previously supported level must never prevent opting out.
        const pausing = !automatic && reasoningEffort === retained;
        if (typeof reasoningEffort !== 'string' || (reasoningEffort && !pausing && !reasoning?.efforts.some(e => e.id === reasoningEffort))) {
          return ok({ error: 'saveFailed' });
        }
        signal.throwIfAborted();
        const selection = { provider, model, automatic, rewrites, reasoningEffort };
        await editor.edit(entry, old => ({ ...old, ...selection, delayMs }));
        return ok({ selection, reasoning, delayMs });
      }
      if (method !== 'check' || !isModel(data) || !('automatic' in data) || data.automatic !== true ||
          !('text' in data) || typeof data.text !== 'string' ||
          !data.text.trim() || data.text.length > 12000) return ok({ error: 'failed' });

      // Recheck after awaiting the catalog, in case another tab changed the selection.
      const requested = 'reasoningEffort' in data ? data.reasoningEffort : '';
      const allowed = (s: Selection) => s.automatic && same(s, data) && s.reasoningEffort === requested;
      const saved = current();
      if (!allowed(saved) || !await available(ctx.llm, saved) || !allowed(current())) return ok({ error: 'configure' });
      const guard = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(60000)]);
      guard.throwIfAborted();
      // Bind the window size and dispatch to the same model, not the chat route.
      const { provider, model, reasoningEffort } = saved;
      const options = { provider, model, maxTokens, ...(reasoningEffort ? { reasoningEffort } : {}) };
      // prepareCall validates explicit efforts and resolves any model-owned default.
      const call = await ctx.llm.prepareCall?.(options, guard);
      if (!call && reasoningEffort && !(await reasoningFor(ctx.llm, saved, guard))?.efforts.some(e => e.id === reasoningEffort)) {
        return ok({ error: 'configure' });
      }
      guard.throwIfAborted();
      if (!allowed(current())) return ok({ error: 'configure' });
      const caret = 'caret' in data && typeof data.caret === 'number' ? data.caret : undefined;
      return ok(await checkText(call ?? { config: options, stream: request => ctx.llm.stream(request) }, saved, data.text, guard, caret, checkState));
    } catch (error) {
      if (method === 'check' && error instanceof Error && 'code' in error && error.code === 'UNSUPPORTED_REASONING_EFFORT') {
        return ok({ error: 'configure' });
      }
      return ok({ error: method === 'save' ? 'saveFailed' : 'failed' });
    }
  });
}
