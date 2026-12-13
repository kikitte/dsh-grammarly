import { delayMs, validDelay, type CheckResult, type Method, type Model, type ModelId, type Preferences, type Requests,
  type Reasoning, type Responses, type Selection, type Transport } from '../protocol.ts';

export interface SettingsState {
  models: Model[];
  selection: Selection | null;
  reasoning?: Reasoning;
  delayMs: number;
  canSave?: boolean;
  unavailable?: boolean;
  loading?: boolean;
  saving?: boolean;
  saveFailed?: boolean;
  error?: boolean;
}
export type SettingsStore = ReturnType<typeof settingsStore>;

// Preview visibility must not invalidate a completed or in-flight check.
export function checkKey(selection: Selection | null) {
  return selection?.automatic ? JSON.stringify([selection.provider, selection.model, selection.reasoningEffort]) : null;
}

const sameModel = (a: ModelId | null, b: ModelId) => a?.provider === b.provider && a.model === b.model;

export function settingsStore(ctx: Transport) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  let state: SettingsState = { loading: true, models: [], selection: null, delayMs: delayMs.default };
  let generation = 0;
  let queued: Preferences | undefined;
  let writing: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  function publish(value: SettingsState) {
    // A catalog refresh should not dismiss suggestions for the same model.
    const a = state.selection, b = value.selection;
    const unchanged = a && b && sameModel(a, b) && a.reasoningEffort === b.reasoningEffort &&
      a.automatic === b.automatic && a.rewrites === b.rewrites;
    state = { ...value, selection: unchanged ? a : b,
      delayMs: validDelay(value.delayMs) ? value.delayMs : delayMs.default };
    listeners.forEach(fn => fn());
  }
  async function call<M extends Method>(method: M, data: Requests[M], signal = lifetime.signal): Promise<Responses[M]> {
    signal.throwIfAborted();
    const response = await ctx.connection.rpc.call('/dsh-grammarly', method, data, signal);
    if (!response.ok || !response.value) throw Error('rpc');
    return response.value;
  }
  async function refresh({ background = false } = {}) {
    if (state.saving) return;
    const id = ++generation;
    // Keep cached controls interactive. A newer edit invalidates this read.
    const cached = background && state.models.length > 0;
    if (!cached) publish({ ...state, loading: true, error: false });
    try {
      const value = await call('settings', {});
      if ('error' in value || !Array.isArray(value.models)) throw Error('catalog');
      if (id === generation) publish({ ...value, saveFailed: background && state.saveFailed });
    } catch {
      if (id === generation && !cached) publish({ models: [], selection: null, error: true, delayMs: state.delayMs });
    }
  }
  // One writer per profile connection, independent of popup lifetime. During a
  // slider drag only the latest pending snapshot needs to follow the active write.
  async function persist(confirmed: SettingsState) {
    while (queued) {
      const input = queued;
      queued = undefined;
      try {
        const value = await call('save', input);
        if ('error' in value || !value.selection) throw Error('save');
        confirmed = { models: state.models, canSave: true, selection: value.selection, delayMs: value.delayMs, reasoning: value.reasoning };
      } catch (error) {
        if (queued) continue;
        writing = undefined;
        publish({ ...confirmed, loading: false, saveFailed: true });
        throw error;
      }
    }
    writing = undefined;
    publish(confirmed);
  }
  function save(input: Preferences) {
    generation++;
    const previous = state;
    queued = input;
    const pending = writing ??= Promise.resolve().then(() => persist(previous));
    const { provider, model, automatic, rewrites, delayMs, reasoningEffort } = input;
    const reasoning = sameModel(state.selection, input) ? state.reasoning : undefined;
    publish({ ...state, selection: { provider, model, automatic, rewrites, reasoningEffort }, reasoning, delayMs, unavailable: false,
      loading: false, saving: true, saveFailed: false });
    return pending;
  }
  function update(change: { model?: ModelId; automatic?: boolean; rewrites?: boolean; delayMs?: number; reasoningEffort?: string }) {
    const target = change.model ?? state.selection;
    if (!target || state.loading || state.canSave === false) return;
    const retained = state.selection && sameModel(state.selection, target) ? state.selection.reasoningEffort : '';
    // Merge with the latest local values, even if the previous write is pending.
    void save({ provider: target.provider, model: target.model,
      reasoningEffort: change.reasoningEffort ?? retained,
      automatic: change.automatic ?? state.selection?.automatic ?? false,
      rewrites: change.rewrites ?? state.selection?.rewrites ?? true,
      delayMs: change.delayMs ?? state.delayMs }).catch(() => { /* persist published the error for the popup. */ });
  }
  async function check(selection: Selection | null, text: string, signal: AbortSignal, caret?: number): Promise<CheckResult> {
    if (state.saving || state.saveFailed || !selection?.automatic || !selection.provider || !selection.model || selection !== state.selection) {
      return { error: 'configure' };
    }
    const { provider, model, reasoningEffort } = selection;
    return call('check', { provider, model, reasoningEffort, text, automatic: true, caret }, signal);
  }
  return { check, refresh, save, update, get: () => state, pendingSave: () => writing,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; } };
}
