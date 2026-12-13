import test from 'node:test';
import assert from 'node:assert/strict';
import { apply, Config, inject } from '../src/index.ts';
import { parseEdits, checkText, sentenceAt } from '../src/grammar.ts';
import { system } from '../src/prompt.ts';
import { afterEdit, applySuggestions, dismissSuggestion, draftIssue, editEvents, isEditGesture, project, suggestionContext, wordAt } from '../src/client/editor.ts';
import { checkKey, settingsStore } from '../src/client/settings.ts';
import { iconStatus, reviewResult } from '../src/client/status.ts';
import { usageRows } from '../src/client/usage.ts';
import { navigate, rewriteFeedback, rewriteOccurrence, rewriteParts, rewritePreviews } from '../src/client/rewrite.ts';
import { effortLabel, labels } from '../src/client/locale.ts';
import type { Chunk, Handler, Llm, StreamOptions } from '../src/host.ts';
import type { Method, Reply, Requests, Responses } from '../src/protocol.ts';
import type { Leaf } from '../src/client/web.ts';

const sample = "He don't know how to fixing this issue.";
const changes = [{ original: "don't", replacement: "doesn't" }, { original: 'fixing', replacement: 'fix' }];
const output = JSON.stringify(changes);
const selection = { provider: 'test', model: 'proofreader', reasoningEffort: '', automatic: false, rewrites: false, delayMs: 3000 };
const enabled = { ...selection, automatic: true } as const;
const request = { ...enabled, text: sample };
const signal = new AbortController().signal;

test('host activation requires the web server, not just connection and llm', () => {
  assert.ok(inject.includes('webServer'), 'RPC registration must wait for webServer on cold start');
});

test('grammar icon distinguishes idle, running, passed and error for the current draft', () => {
  assert.equal(iconStatus(false, {}, null).state, 'idle');
  assert.deepEqual(iconStatus(true, {}, null), { state: 'running', message: 'checking' });
  assert.deepEqual(iconStatus(false, {}, { message: 'clean' }), { state: 'passed', message: 'clean' });
  assert.equal(iconStatus(false, {}, { edits: [], message: 'clean' }).state, 'passed'); // Rewrite only.
  assert.equal(iconStatus(false, {}, { edits: [] }).state, 'idle'); // Dismissed last issue; unrelated rewrite remains.
  assert.deepEqual(iconStatus(false, {}, { edits: changes }), { state: 'error', message: 'issues' });
  assert.equal(iconStatus(false, {}, { message: 'done' }).state, 'idle');
  for (const message of ['failed', 'invalid', 'editor', 'stale', 'long'] as const) {
    assert.deepEqual(iconStatus(false, {}, { message }), { state: 'error', message });
  }
  assert.deepEqual(iconStatus(false, { saveFailed: true }, { message: 'clean' }), { state: 'error', message: 'saveFailed' });
  assert.equal(iconStatus(false, { unavailable: true }, null).message, 'missing');
  assert.equal(iconStatus(false, { error: true }, null).message, 'loadFailed');
});

test('applying the first suggestion shifts the next, retaining all unrelated text', () => {
  const text = '📝 \ufffc\n' + sample;
  const edits = parseEdits(text, '```json\n' + output + '\n```');
  const first = afterEdit({ text, edits }, edits[0], 2);
  assert.equal(first.rev, 2);
  assert.equal(iconStatus(false, {}, reviewResult(first, true)).state, 'error');
  assert.equal(first.edits[0].start, first.text.indexOf('fixing'));
  const second = afterEdit(first, first.edits[0], 3);
  assert.equal(second.text, "📝 \ufffc\nHe doesn't know how to fix this issue.");
  assert.deepEqual(second.edits, []);
  assert.deepEqual(iconStatus(false, {}, reviewResult(second, true)), { state: 'passed', message: 'accepted' });
});

test('accepting a rewrite passes when it clears the draft, not while other issues remain', () => {
  const rewrite = { start: 0, end: sample.length, original: sample, replacement: 'He is unsure how to fix this issue.' };
  for (const edits of [[], parseEdits(sample, output)]) {
    const next = afterEdit({ text: sample, edits, rewrites: [rewrite] }, rewrite, 2);
    assert.deepEqual(iconStatus(false, {}, reviewResult(next, true)), { state: 'passed', message: 'accepted' });
  }
  const text = sample + ' Teh end.';
  const edits = parseEdits(text, JSON.stringify([...changes, { original: 'Teh', replacement: 'The' }]));
  const next = afterEdit({ text, edits, rewrites: [rewrite] }, rewrite, 2);
  assert.equal(iconStatus(false, {}, reviewResult(next, true)).state, 'error');
});

test('dismissing an issue does not count as accepting all corrections', () => {
  assert.equal(iconStatus(false, {}, reviewResult({ edits: [] }, false)).state, 'idle');
  const remaining = parseEdits(sample, output).slice(1);
  const partial = reviewResult({ text: sample, edits: remaining }, false);
  assert.ok('edits' in partial);
  assert.equal(iconStatus(false, {}, partial).state, 'error');
  const last = afterEdit(partial, remaining[0], 2);
  assert.equal(iconStatus(false, {}, reviewResult(last, true)).state, 'idle');
});

test('suggestion preview uses the clicked occurrence and preserves nearby punctuation', () => {
  const text = 'Keep fixing it. Learn how to fixing this issue before launch.';
  const [edit] = parseEdits(text, JSON.stringify([{ ...changes[1], left: 'to ', reason: 'Verb problem' }]));
  assert.equal(edit.reason, 'Verb problem');
  assert.deepEqual(suggestionContext(text, edit), { before: '…how to ', after: ' this issue…' });
  assert.deepEqual(suggestionContext(sample, parseEdits(sample, output)[1]), { before: '…how to ', after: ' this issue.' });
  const [only] = parseEdits('fixing', output);
  assert.deepEqual(suggestionContext('fixing', only), { before: '', after: '' });
});

test('preview stays on one line, excludes references, and handles deletions and long words', () => {
  const text = 'private\ufffc📝 A very very long line.\nrest';
  const [edit] = parseEdits(text, JSON.stringify([{ original: 'very ', left: 'A ', replacement: '' }]));
  assert.deepEqual(suggestionContext(text, edit), { before: '📝 A ', after: 'very long…' });
  const line = 'hide\ufffcA fixing!\nother';
  assert.deepEqual(suggestionContext(line, parseEdits(line, output)[0]), { before: 'A ', after: '!' });
  const long = 'x'.repeat(200) + ' fixing ' + 'y'.repeat(200);
  assert.deepEqual(suggestionContext(long, parseEdits(long, output)[0]), { before: '… ', after: ' …' });
});

test('ambiguous and overlapping edits never target an arbitrary occurrence', () => {
  const text = "I don't. He don't.";
  assert.throws(() => parseEdits(text, output));
  const edits = parseEdits(text, JSON.stringify([{ ...changes[0], left: 'He ' },
    { original: "He don't", replacement: "He doesn't" }]));
  assert.equal(edits.length, 1);
  assert.equal(edits[0].start, text.lastIndexOf("don't"));
});

test('identical paragraphs get independent corrections and independently selectable rewrites', async () => {
  const text = [sample, sample, sample].join('\n\n');
  const rewrite = "He doesn't know how to fix this issue.";
  const edits = [{ ...changes[0], explanation: 'Use the singular verb.' },
    { ...changes[1], explanation: 'Use the base form after to.' }];
  const args = JSON.stringify({ edits, rewrites: [{ original: sample, replacement: rewrite, feedback: [] }] });
  const middle = sample.length + 2;
  const result = await checkText(scripted(report(args), finish), selection, text, signal, middle + 4);
  assert.ok(result.edits && result.rewrites);
  assert.deepEqual(result.edits.map(e => e.start), [0, middle, 2 * middle].flatMap(offset => [offset + 3, offset + 21]));
  assert.deepEqual(result.rewrites.map(r => r.start), [0, middle, 2 * middle]);
  const target = result.rewrites[1];
  assert.equal(rewriteOccurrence(text, target), '2/3');
  assert.equal(rewriteOccurrence(text, result.rewrites[2]), '3/3');
  assert.equal(rewriteOccurrence(`Earlier: ${sample}\n${sample}`, { ...target, start: sample.length + 10 }), undefined);
  assert.deepEqual(rewriteFeedback(target, result.edits), [{ category: 'grammar', notes: edits.map(e => e.explanation) }]);
  const next = afterEdit({ text, edits: result.edits, rewrites: result.rewrites, selected: 1 }, target, 2);
  assert.equal(next.selected, 1);
  assert.equal(next.rewrites.length, 2);
  assert.equal(next.rewrites[1].start, next.text.lastIndexOf(sample));
  assert.equal(next.text, [sample, rewrite, sample].join('\n\n'));
  assert.equal(next.edits.length, 4);
  const last = afterEdit(next, next.edits[2], 3);
  assert.equal(last.rewrites.length, 1);
  assert.equal(last.selected, 0);
  assert.equal(last.text, [sample, rewrite, sample.replace("don't", "doesn't")].join('\n\n'));
  for (const edit of last.edits) assert.equal(last.text.slice(edit.start, edit.end), edit.original);
});

test('repeat matching respects exact context, code fences, duplicate reports and ambiguity', () => {
  const text = `I don't.\n\n${sample}\n\n\`\`\`txt\n${sample}\n\`\`\`\n\n${sample}`;
  const edit = { ...changes[0], left: 'He ' };
  assert.deepEqual(parseEdits(text, JSON.stringify([edit, edit])).map(e => e.start),
    [text.indexOf(sample) + 3, text.lastIndexOf(sample) + 3]);
  for (const ambiguous of [text, `${sample}\nShe don't.`, "He don't. He don't.\nHe don't. He don't."]) {
    assert.throws(() => parseEdits(ambiguous, JSON.stringify([changes[0]])));
  }
});

test('expanded corrections stay capped in reading order and check ambiguity beyond the cap', () => {
  const text = Array(25).fill(sample).join('\n');
  const edits = parseEdits(text, output);
  assert.deepEqual(edits.map(e => e.original), Array(10).fill(["don't", 'fixing']).flat());
  assert.throws(() => parseEdits(text + "\nI don't.", JSON.stringify([changes[0]])));
});

test('bad responses, unsafe spans and no-ops are not reported as clean', () => {
  assert.deepEqual(parseEdits(sample, '[]'), []);
  for (const invalid of ['[', 'null', '{}', '[null]', JSON.stringify(Array(21).fill(changes[0]))]) {
    assert.throws(() => parseEdits(sample, invalid));
  }
  for (const replacement of ['\n', '\ufffc', '\ue101', '\u0000', '\ud800', "don't", 'a'.repeat(221)]) {
    assert.throws(() => parseEdits(sample, JSON.stringify([{ original: "don't", replacement }])));
  }
  assert.throws(() => parseEdits('bad\ufffcword', '[{"original":"bad\\ufffcword","replacement":"good"}]'));
});

test('corrections target only the clicked marked text or its red underline, including wrapped phrases', () => {
  const marks = [[{ left: 10, right: 38, top: 10, bottom: 25 }], [
    { left: 90, right: 118, top: 10, bottom: 25 },
    { left: 10, right: 50, top: 30, bottom: 45 },
  ]];
  assert.equal(wordAt([], 20, 20), null);
  assert.equal(wordAt(marks, 55, 20), null);
  assert.equal(wordAt(marks, 20, 49), null);
  assert.deepEqual(wordAt(marks, 20, 27), { index: 0, fragment: 0 });
  assert.deepEqual(wordAt(marks, 100, 18), { index: 1, fragment: 0 });
  assert.deepEqual(wordAt(marks, 20, 37), { index: 1, fragment: 1 });
});

test('keyboard deletion counts as an edit gesture even without a native input event', () => {
  assert.ok(editEvents.includes('keydown'));
  const down = { type: 'keydown', isTrusted: true };
  for (const key of ['Backspace', 'Delete']) {
    for (const modifier of [{}, { ctrlKey: true }, { altKey: true }, { metaKey: true }]) {
      assert.ok(isEditGesture({ ...down, key, ...modifier }));
    }
    assert.ok(!isEditGesture({ ...down, key, isTrusted: false }));
    assert.ok(!isEditGesture({ ...down, key, isComposing: true }));
    assert.ok(!isEditGesture({ ...down, key, type: 'keyup' }));
  }
  for (const key of ['ArrowLeft', 'Enter', 'Escape', 'Tab', 'a']) assert.ok(!isEditGesture({ ...down, key }));
  for (const type of ['beforeinput', 'input', 'paste', 'cut', 'compositionend']) {
    assert.ok(isEditGesture({ type, isTrusted: true }));
    assert.ok(!isEditGesture({ type, isTrusted: false }));
  }
});

test('empty and oversized drafts are detected locally before automatic checking', () => {
  for (const text of ['', ' \n\t', '\ufffc \ufffc']) assert.equal(draftIssue(text), 'empty');
  assert.equal(draftIssue('x'.repeat(12001)), 'long');
  assert.equal(draftIssue('x'.repeat(12000)), null);
  assert.equal(draftIssue('\ufffc ' + sample), null);
});

test('projection masks chip and reference contents while preserving detect offsets', () => {
  const paragraph = (...children: Leaf[]) => ({ type: 'paragraph', children });
  const doc = project([paragraph({ type: 'quote', text: 'private' }, { type: 'reference-chip', text: 'file' },
    { type: 'command-chip' }, { type: 'composer-text-ref', text: '@abc' }, { type: 'linebreak' }),
    paragraph({ type: 'text', text: sample })]);
  assert.equal(doc.text, '\ufffc'.repeat(7) + '\n\n' + sample);
  assert.equal(doc.flat, '@abc' + sample);
  assert.deepEqual(doc.spans, [{ start: 9, end: 9 + sample.length, flat: 4 }]);
  assert.throws(() => project([paragraph({ type: 'unknown' })]));
});

// Exercise both sides of the plugin's RPC protocol with an in-memory catalog.
// Never contact a provider, a live conversation or the user's profile.
function fixture(response = output, provider = 'test') {
  let handler: Handler;
  const config = { provider: '', model: '', reasoningEffort: '', automatic: false, rewrites: true, delayMs: 3000, unrelated: 'preserved' };
  const streams: StreamOptions[] = [], requests: Method[] = [], dispose: (() => void)[] = [];
  const models = [{ id: 'proofreader', name: 'Proofreader', inputModalities: ['text'] },
    { id: 'vision-only', name: 'Not text', inputModalities: ['image'] }];
  const llm: Llm = {
    listProviders: () => [{ id: 'offline' }, { id: provider }],
    async listModels(id) { if (id !== provider) throw Error('offline'); return models; },
    async *stream(options) {
      streams.push(options);
      yield { type: 'reasoning-delta', text: 'not the result' };
      yield { type: 'text-delta', index: 1, text: response };
      yield { type: 'block-end', index: 1, block: { type: 'text', text: response } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    },
  };
  const effect = (fn: () => () => void) => dispose.push(fn());
  apply({ llm, effect, connection: { rpc: { handle(_channel, fn) { handler = fn; } } }, fiber: { entry: {} },
    get: () => ({ async edit(_entry, change) { Object.assign(config, change(config)); } }),
  }, { provider: { get: () => config.provider }, model: { get: () => config.model }, reasoningEffort: { get: () => config.reasoningEffort },
    automatic: { get: () => config.automatic }, rewrites: { get: () => config.rewrites }, delayMs: { get: () => config.delayMs } });
  function invoke<M extends Method>(method: M, data: Requests[M], kind = 'owner', abort = signal) {
    // The real transport decodes the reply according to the requested method.
    return handler(method, data, abort, { principal: { kind } }) as Promise<Reply<Responses[M]>>;
  }
  async function checkError(data: Requests['check'], abort = signal) {
    const reply = await invoke('check', data, 'owner', abort);
    assert.ok(reply.ok);
    return reply.value.error;
  }
  const store = settingsStore({ effect, connection: { rpc: { call(_channel, method, data, signal) {
    requests.push(method);
    return invoke(method, data, 'owner', signal);
  } } } });
  const raw = (method: string, data: unknown) => handler(method, data, signal, { principal: { kind: 'owner' } });
  return { config, streams, models, requests, invoke, raw, checkError, store, llm, dispose };
}

const reasoning = { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' },
  { id: 'custom', name: 'Custom effort' }], defaultEffort: 'high' };

test('effort follows the selected model and is sent as a call option, never prompt text', async () => {
  const { llm, store, streams, config, models } = fixture();
  const resolved: string[] = [];
  models.push({ id: 'basic', name: 'Basic', inputModalities: ['text'] });
  llm.resolveModelInfo = async (provider, model) => {
    resolved.push(`${provider}/${model}`);
    return model === enabled.model ? { reasoning } : {};
  };
  const prepared: (string | undefined)[] = [];
  llm.prepareCall = async options => {
    prepared.push(options.reasoningEffort);
    return { config: options, stream: llm.stream };
  };
  assert.equal(Config({}).reasoningEffort.get(), '');
  await store.refresh();
  assert.deepEqual(resolved, []);
  store.update({ model: store.get().models[0], automatic: true });
  await store.pendingSave();
  assert.deepEqual(resolved, ['test/proofreader']);
  assert.deepEqual(store.get().reasoning, reasoning);
  const initial = store.get().selection;
  await store.check(initial, sample, signal);
  store.update({ reasoningEffort: 'off' });
  store.update({ delayMs: 1000 });
  await store.pendingSave();
  await store.refresh();
  assert.equal(config.reasoningEffort, 'off');
  assert.equal(store.get().selection?.reasoningEffort, 'off');
  assert.notEqual(checkKey(initial), checkKey(store.get().selection));
  assert.equal((await store.check(initial, sample, signal)).error, 'configure');
  await store.check(store.get().selection, sample, signal);
  assert.equal(streams[1].reasoningEffort, 'off');
  assert.equal(streams[1].system, streams[0].system);
  assert.deepEqual(streams[1].messages, streams[0].messages);
  store.update({ reasoningEffort: '' });
  await store.pendingSave();
  await store.check(store.get().selection, sample, signal);
  assert.deepEqual(prepared, [undefined, 'off', undefined]);
  assert.ok(!('reasoningEffort' in streams[2]));
  store.update({ reasoningEffort: 'custom' });
  await store.pendingSave();
  store.update({ model: store.get().models[1] });
  assert.equal(store.get().reasoning, undefined);
  await store.pendingSave();
  assert.equal(config.model, 'basic');
  assert.equal(config.reasoningEffort, '');
  assert.equal(store.get().reasoning, undefined);
  assert.equal(streams.length, 3);
});

test('effort validation rejects forged and stale choices and still lets the user disable checks', async () => {
  const { llm, store, streams, raw, checkError, config } = fixture();
  llm.resolveModelInfo = async () => ({ reasoning });
  await store.save({ ...enabled, reasoningEffort: 'custom' });
  for (const reasoningEffort of [true, null, 42, 'unsupported']) {
    assert.deepEqual(await raw('save', { ...enabled, reasoningEffort }), { ok: true, value: { error: 'saveFailed' } });
  }
  assert.equal(await checkError({ ...request, reasoningEffort: 'off' }), 'configure');
  assert.equal(config.reasoningEffort, 'custom');
  await store.check(store.get().selection, sample, signal);
  assert.equal(streams[0].reasoningEffort, 'custom');
  llm.prepareCall = async options => {
    config.reasoningEffort = 'high';
    return { config: options, stream: llm.stream };
  };
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'configure');
  delete llm.prepareCall;
  llm.resolveModelInfo = async () => { throw Error('unavailable'); };
  await store.refresh();
  assert.equal(store.get().reasoning, undefined);
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'configure');
  store.update({ automatic: false });
  await store.pendingSave();
  assert.equal(config.automatic, false);
  store.update({ reasoningEffort: '' });
  await store.pendingSave();
  assert.equal(config.reasoningEffort, '');
  assert.equal(streams.length, 1);
});

test('thinking effort labels localize known choices without hiding custom levels', () => {
  assert.equal(effortLabel(key => labels.zh[key], reasoning.efforts[0]), '关闭');
  assert.equal(effortLabel(key => labels.en[key], reasoning.efforts[2]), 'Custom effort');
});

test('rewrite visibility persists without changing the check, its result or its cache prefix', async () => {
  assert.equal(Config({}).rewrites.get(), true);
  const rewrite = "He doesn't know how to fix this issue.";
  const { store, streams, config } = fixture(JSON.stringify({ edits: changes, rewrites: [{ original: sample, replacement: rewrite }] }));
  await store.refresh();
  store.update({ model: store.get().models[0], automatic: true });
  await store.pendingSave();
  const route = checkKey(store.get().selection);
  const result = await store.check(store.get().selection, sample, signal, sample.length);
  assert.equal(streams.length, 1);
  assert.ok(result.edits);
  assert.equal(result.edits.length, 2);
  assert.deepEqual(result.rewrites, [{ original: sample, replacement: rewrite, start: 0, end: sample.length }]);
  assert.deepEqual(JSON.parse(streams[0].messages[0].content[0].text), { draft: sample });
  store.update({ rewrites: false });
  await store.pendingSave();
  await store.refresh();
  assert.equal(config.rewrites, false);
  assert.equal(store.get().selection?.rewrites, false);
  assert.equal(store.get().selection?.automatic, true);
  assert.equal(checkKey(store.get().selection), route);
  assert.notEqual(checkKey(selection), route);
  assert.notEqual(checkKey({ ...enabled, model: 'other' }), route);
  assert.equal(streams.length, 1);
  const hidden = await store.check(store.get().selection, sample, signal, sample.length);
  assert.deepEqual(hidden, result);
  assert.deepEqual(streams[1].messages, streams[0].messages);
  assert.equal(streams[1].system, streams[0].system);
  assert.equal(JSON.stringify(streams[1].tools), JSON.stringify(streams[0].tools));
  store.update({ rewrites: true });
  await store.pendingSave();
  assert.equal(checkKey(store.get().selection), route);
  assert.equal(streams.length, 2);
});

test('draft-first JSON preserves the prefix across appends, cursor moves and ineligible targets', async () => {
  const { store, streams } = fixture('{"edits":[],"rewrite":null}');
  await store.save(enabled);
  const draft = 'First sentence. Second sentence.';
  const longer = draft + '\nUse `code`.';
  for (const [text, caret] of [[draft, 1], [draft, draft.length], [longer, longer.length], [longer, undefined]] as const) {
    await store.check(store.get().selection, text, signal, caret);
    const options = streams.at(-1)!;
    assert.equal(options.system, streams[0].system);
    assert.equal(JSON.stringify(options.tools), JSON.stringify(streams[0].tools));
    assert.equal(options.messages[0].content[0].text, JSON.stringify({ draft: text }));
  }
  assert.equal(streams.length, 4);
});

test('sentence target uses the caret, not the first match, and avoids masked content', () => {
  const text = '📝 Intro. ' + sample + '\n  ' + sample + '  ';
  const start = text.lastIndexOf(sample);
  assert.deepEqual(sentenceAt(text, start + 4), { original: sample, start, end: start + sample.length });
  assert.equal(sentenceAt('最初の文。次の文です。', 8)?.original, '次の文です。');
  for (const invalid of ['\ufffc ' + sample, 'See https://example.org', 'Use `code`', '```js\nlet x = 1', 'x'.repeat(601), '', '  ']) {
    assert.equal(sentenceAt(invalid, invalid.length), undefined);
  }
  for (const caret of [-1, NaN, 2.5, 999]) assert.equal(sentenceAt(sample, caret), undefined);
});

test('a rewrite alone can appear; applying it drops covered marks and keeps other sentences', async () => {
  const replacement = 'He is unsure how to fix this issue.';
  const text = 'Bad start. ' + sample + ' Teh end.';
  const { store } = fixture(JSON.stringify({ edits: [], rewrites: [{ original: sample, replacement }] }));
  await store.save({ ...enabled, rewrites: true });
  const result = await store.check(store.get().selection, text, signal, text.indexOf('fixing'));
  assert.ok(result.edits && result.rewrites);
  assert.equal(result.edits.length, 0);
  const edits = parseEdits(text, JSON.stringify([{ original: 'Bad', replacement: 'Good' }, ...changes,
    { original: 'Teh', replacement: 'The' }]));
  const next = afterEdit({ text, edits, rewrites: result.rewrites }, result.rewrites[0], 2);
  assert.equal(next.text, 'Bad start. ' + replacement + ' Teh end.');
  assert.deepEqual(next.edits.map(e => e.original), ['Bad', 'Teh']);
  assert.equal(next.edits[1].start, next.text.indexOf('Teh'));
  assert.deepEqual(next.rewrites, []);
});

test('legacy reports can only target a single eligible sentence spanning the draft', async () => {
  const replacement = "He doesn't know how to fix this issue.";
  const { store } = fixture(JSON.stringify({ edits: changes, rewrite: replacement }));
  await store.save(enabled);
  const check = (text: string) => store.check(store.get().selection, text, signal, text.length);
  assert.equal((await check(sample)).rewrites?.[0].replacement, replacement);
  assert.equal((await check(`${sample} Another sentence.`)).rewrites, undefined);
  assert.equal((await check(`\ufffc\n${sample}`)).rewrites, undefined);
});

test('invalid or unchanged rewrites do not suppress valid word corrections', async () => {
  for (const rewrite of [null, sample, ' ', 123, 'Extra. Sentence.', 'Line\nbreak', 'Changed\ufffc', 'x'.repeat(801), '\ud800', 'https://example.com']) {
    const { store } = fixture(JSON.stringify({ edits: changes, rewrites: [{ original: sample, replacement: rewrite }] }));
    await store.save({ ...enabled, rewrites: true });
    const result = await store.check(store.get().selection, sample, signal, sample.length);
    assert.equal(result.edits?.length, 2);
    assert.ok(!('rewrites' in result));
  }
});

// Model the public revision-guarded input actions, not the Lexical editor or DOM.
function documentActions(text: string, failAt = -1) {
  let rev = 1;
  const writes: number[] = [];
  return {
    writes, read: () => text,
    captureInsertion: () => ({ draftRev: rev, start: 0, end: 0 }),
    insertText(value: string, span: { draftRev: number; start: number; end: number }) {
      if (span.draftRev !== rev || writes.length === failAt) return false;
      writes.push(span.start);
      text = text.slice(0, span.start) + value + text.slice(span.end);
      rev++;
      return true;
    },
  };
}

test('one request yields five independent previews in reading order with scoped feedback and bulk acceptance', async () => {
  const originals = ['The play is about love.', 'Marriage is diffficult.', 'This is a story of conflict.',
    'Obviously, expectations differ.', 'Hermia seeks automony.'];
  const replacements = ['The play explores love.', 'Marriage is difficult.', 'The story depicts conflict.',
    'Expectations differ.', 'Hermia seeks autonomy.'];
  const paragraphs = (s: string[]) => `${s[0]} ${s[1]}\n\n${s.slice(2).join(' ')}`;
  const text = paragraphs(originals);
  const edits = [{ original: 'diffficult', replacement: 'difficult', explanation: 'Use two f’s.' },
    { original: 'automony', replacement: 'autonomy', explanation: 'The n comes before the m.' }];
  const rewrites = originals.map((original, i) => ({ original, replacement: replacements[i],
    feedback: i === 3 ? [{ category: 'delivery', explanation: 'Avoid assuming agreement.' }] :
      i % 2 === 0 && i < 4 ? [{ category: 'clarity', explanation: 'Use a more specific verb.' }] : [] }));
  const { store, streams, llm } = fixture();
  llm.stream = async function* (options) {
    streams.push(options);
    yield report(JSON.stringify({ edits, rewrites: rewrites.toReversed() }));
    yield finish;
  };
  await store.save({ ...enabled, rewrites: true });
  const result = await store.check(store.get().selection, text, signal, text.length);
  assert.ok(result.edits && result.rewrites);
  assert.deepEqual(result.rewrites.map(r => r.original), originals);
  assert.deepEqual(result.rewrites.map(r => rewriteFeedback(r, result.edits!).map(g => g.category)),
    [['clarity'], ['grammar'], ['clarity'], ['delivery'], ['grammar']]);
  assert.equal(navigate(0, 5, 'previous'), 4);
  assert.equal(navigate(4, 5, 'next'), 0);
  const review = { text, edits: result.edits, rewrites: result.rewrites, rev: 1, selected: navigate(0, 5, 'next') };
  const doc = documentActions(text);
  const first = applySuggestions(review, [review.rewrites[review.selected]], doc, doc.read);
  assert.ok(first.next);
  assert.equal(first.next.rewrites[first.next.selected].original, originals[2]);
  assert.equal(first.next.edits.length, 1);
  const skipped = dismissSuggestion(first.next, first.next.rewrites[first.next.selected]);
  assert.equal(skipped.rewrites[skipped.selected].original, originals[3]);
  const all = applySuggestions(skipped, skipped.rewrites, doc, doc.read);
  assert.ok(all.next);
  assert.equal(doc.read(), paragraphs(replacements.with(2, originals[2])));
  assert.deepEqual(all.next.rewrites, []);
  assert.deepEqual(all.next.edits, []);
  assert.equal(all.next.rev, 5);
  assert.equal(streams.length, 1);
});

test('Accept all preserves masked references, dismissed words and unrelated corrections', async () => {
  const text = `First part.\n\n\ufffc\n\n${sample} Last part.`;
  const rewrites = [{ original: 'First part.', replacement: 'Opening section.' },
    { original: sample, replacement: "He doesn't know how to fix this issue." },
    { original: 'Last part.', replacement: 'Conclusion.' }];
  const { store } = fixture(JSON.stringify({ edits: changes, rewrites }));
  await store.save(enabled);
  const result = await store.check(store.get().selection, text, signal);
  assert.ok(result.rewrites && result.edits);
  const review = { text, edits: result.edits, rewrites: result.rewrites, rev: 1, selected: 2 };
  const skipped = dismissSuggestion(review, review.edits[0]);
  assert.equal(skipped.selected, 1);
  assert.equal(skipped.rewrites.length, 2);
  const doc = documentActions(text);
  const all = applySuggestions(skipped, skipped.rewrites, doc, doc.read);
  assert.ok(all.next);
  assert.deepEqual(doc.writes, [text.indexOf('Last'), 0]);
  assert.equal(doc.read(), `Opening section.\n\n\ufffc\n\n${sample} Conclusion.`);
  assert.equal(all.next.edits[0].start, doc.read().indexOf('fixing'));
  const dismissed = dismissSuggestion(review, review.rewrites[1]);
  assert.deepEqual(dismissed.edits, review.edits);
  const word = afterEdit(review, review.edits[0], 2);
  assert.equal(word.rewrites[word.selected].start, word.text.indexOf('Last'));
});

test('batch acceptance preflights every span, rejects stale revisions and stops on a refused write', () => {
  const text = 'One. Two.';
  const rewrites = [{ original: 'One.', start: 0, end: 4, replacement: 'First.' },
    { original: 'Two.', start: 5, end: 9, replacement: 'Second.' }];
  const review = { text, edits: [], rewrites, rev: 1 };
  const doc = documentActions(text, 1);
  assert.equal(applySuggestions(review, rewrites, doc, () => 'New text.').error, 'stale');
  assert.equal(applySuggestions({ ...review, rev: 0 }, rewrites, doc, doc.read).error, 'stale');
  assert.equal(applySuggestions(review, [{ ...rewrites[0], original: 'Old.' }, rewrites[1]], doc, doc.read).error, 'stale');
  assert.equal(applySuggestions(review, [rewrites[1], rewrites[1]], doc, doc.read).error, 'stale');
  assert.deepEqual(doc.writes, []);
  assert.equal(applySuggestions(review, rewrites, doc, doc.read).error, 'partial');
  assert.equal(doc.read(), 'One. Second.');
});

test('only exact eligible sentences survive conflicts, unsafe siblings and fabricated offsets', async () => {
  const text = 'Keep this. Another sentence.\n\n```txt\nHidden words.\n```\n~~~\nHidden too.\n~~~\n\ufffc Masked.\nSee https://example.org\nLast sentence.';
  const safe = { original: 'Last sentence.', replacement: 'Final sentence.' };
  const rewrites = ['Keep this.', 'Another', 'Hidden words.', 'Hidden too.', 'Masked.', 'See https://example.org', 'Absent.']
    .map(original => ({ original, replacement: 'New words.' }));
  const args = JSON.stringify({ edits: [], rewrites: [...rewrites, safe, safe,
    { original: 'Keep this.', replacement: 'Alternative.' },
    { original: 'Another sentence.', replacement: 'New.', start: 11 },
    { original: 'Another sentence.', replacement: 'Bad. Split.' }, null] });
  const result = await checkText(scripted(report(args), finish), selection, text, signal);
  assert.deepEqual(result.rewrites, [{ ...safe, start: text.indexOf('Last'), end: text.length }]);
});

test('rewrite highlighting preserves exact text and session previews expire independently', () => {
  const edit = { original: sample, replacement: "He doesn't know how to fix this issue.", start: 0, end: sample.length };
  const parts = rewriteParts(edit);
  assert.equal(parts.map(p => p.text).join(''), edit.replacement);
  assert.deepEqual(parts.filter(p => p.changed).map(p => p.text), ["doesn't", 'fix']);
  const previews = rewritePreviews();
  const preview = { rev: 1, edit, groups: [], selected: 0, count: 1, decide() {} };
  const a = previews.show('first', preview);
  const b = previews.show('second', preview);
  const newer = previews.show('first', { ...preview, rev: 2 });
  a();
  assert.equal(previews.get('first')?.rev, 2);
  b();
  assert.equal(previews.get('second'), undefined);
  newer();
  assert.equal(previews.get('first'), undefined);
});

test('untyped RPC inputs cannot bypass the model or automatic-check flags', async () => {
  const { raw, config, store, streams } = fixture();
  await store.save(selection);
  for (const data of [null, {}, { ...request, model: 42 }, { ...request, automatic: 'false' }]) {
    assert.deepEqual(await raw('save', data), { ok: true, value: { error: 'saveFailed' } });
    assert.deepEqual(await raw('check', data), { ok: true, value: { error: 'failed' } });
  }
  assert.equal(config.model, selection.model);
  assert.equal(config.automatic, false);
  assert.equal(streams.length, 0);
});

test('typing pause defaults to 3 seconds, rounds old half seconds up and caps old long pauses', () => {
  assert.equal(Config({}).delayMs.get(), 3000);
  for (const [delayMs, expected] of [[500, 1000], [1500, 2000], [2500, 3000], [3500, 4000], [4500, 5000],
    [11000, 10000], [13000, 10000], [15000, 10000]]) {
    const config = Config({ ...enabled, delayMs });
    assert.equal(config.delayMs.get(), expected);
    assert.equal(config.automatic.get(), true);
  }
});

test('every whole-second pause from 1 to 10 persists without replacing the selected model', async () => {
  const { store, config, requests } = fixture();
  await store.save(enabled);
  const model = store.get().selection;
  for (let delayMs = 1000; delayMs <= 10000; delayMs += 1000) {
    assert.equal(Config({ delayMs }).delayMs.get(), delayMs);
    await store.save({ ...enabled, delayMs });
    assert.equal(config.delayMs, delayMs);
    assert.equal(store.get().delayMs, delayMs);
    await store.refresh();
    assert.equal(store.get().selection, model);
    assert.equal(store.get().delayMs, delayMs);
  }
  await store.save({ ...selection, delayMs: 10000 });
  await store.refresh();
  assert.equal(store.get().selection?.automatic, false);
  assert.equal(store.get().delayMs, 10000);
  assert.ok(!requests.includes('check'));
});

test('out-of-range or off-step delays cannot overwrite the saved pause', async () => {
  const { store, raw, config } = fixture();
  await store.save({ ...enabled, delayMs: 3000 });
  for (const delayMs of [undefined, null, '3000', 0, 500, 999, 1500, 2999, 3500, 5001, 10001, 11000, 15000, NaN, Infinity]) {
    assert.deepEqual(await raw('save', { ...enabled, delayMs }), { ok: true, value: { error: 'saveFailed' } });
  }
  assert.equal(config.delayMs, 3000);
});

test('legacy manual requests never run, even with automatic checking enabled', async () => {
  const { raw, store, streams } = fixture();
  for (const option of [selection, enabled]) {
    await store.save(option);
    assert.deepEqual(await raw('check', { ...selection, text: sample }), { ok: true, value: { error: 'failed' } });
  }
  assert.equal(streams.length, 0);
});

test('no defaults, no implicit selection, and no check payload before configuration', async () => {
  const defaults = Config({});
  assert.equal(defaults.provider.get(), '');
  assert.equal(defaults.model.get(), '');
  assert.equal(defaults.automatic.get(), false);
  const { store, invoke, checkError, requests, streams } = fixture();
  await store.refresh();
  assert.equal(store.get().selection, null);
  assert.equal(store.get().models.length, 1);
  for (const choice of [null, selection, enabled]) {
    assert.equal((await store.check(choice, sample, signal)).error, 'configure');
  }
  assert.deepEqual(requests, ['settings']);
  assert.equal(await checkError(request), 'configure');
  assert.equal((await invoke('save', selection, 'guest')).ok, false);
  await assert.rejects(store.save({ ...selection, model: 'vision-only' }));
  await assert.rejects(store.save({ ...selection, model: '' }));
  assert.equal(streams.length, 0);
});

test('refreshing on open finds new models without blocking edits or checking a draft', async () => {
  const { store, models, requests, config } = fixture();
  await store.refresh();
  await store.save(enabled);
  const selected = store.get().selection;
  models.push({ id: 'new', name: 'New', inputModalities: ['text'] });
  const opening = store.refresh({ background: true });
  assert.ok(!store.get().loading);
  await opening;
  assert.equal(store.get().models.length, 2);
  assert.equal(store.get().selection, selected);
  const reopening = store.refresh({ background: true });
  store.update({ delayMs: 9000 });
  await Promise.all([reopening, store.pendingSave()]);
  assert.equal(store.get().delayMs, 9000);
  assert.equal(config.delayMs, 9000);
  assert.ok(!requests.includes('check'));
});

test('rapid changes apply immediately and only the latest pending settings are written', async () => {
  const { store, config, requests } = fixture();
  await store.refresh();
  store.update({ model: store.get().models[0] });
  assert.equal(store.get().selection?.model, 'proofreader');
  assert.equal(store.get().selection?.automatic, false);
  await Promise.resolve(); // Let the first RPC start before changing the other controls.
  assert.deepEqual(requests, ['settings', 'save']);
  store.update({ automatic: true });
  for (const delayMs of [4000, 5000, 6000]) {
    store.update({ delayMs });
    assert.equal(store.get().delayMs, delayMs);
  }
  assert.equal(store.get().selection?.automatic, true);
  assert.equal(store.get().saving, true);
  const unsubscribe = store.subscribe(() => {});
  unsubscribe(); // The popup closes before the write completes.
  await store.pendingSave();
  assert.deepEqual(requests, ['settings', 'save', 'save']);
  assert.equal(config.automatic, true);
  assert.equal(config.delayMs, 6000);
  assert.equal(config.model, 'proofreader');
  assert.ok(!store.get().saving);
  store.update({ automatic: false });
  assert.equal(store.get().selection?.automatic, false);
  await store.pendingSave();
  assert.equal(config.automatic, false);
  assert.equal(config.delayMs, 6000);
});

test('a failed autosave restores the last confirmed change and pauses checking', async () => {
  const { store, config, requests } = fixture();
  await store.refresh();
  await store.save(enabled);
  store.update({ delayMs: 7000 });
  await Promise.resolve();
  store.update({ model: { provider: 'test', model: 'vision-only' } });
  await assert.rejects(store.pendingSave()!);
  assert.equal(config.delayMs, 7000);
  assert.equal(store.get().delayMs, 7000);
  assert.equal(store.get().selection?.model, 'proofreader');
  assert.equal(store.get().saveFailed, true);
  await store.refresh({ background: true });
  assert.equal(store.get().saveFailed, true);
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'configure');
  assert.ok(!requests.includes('check'));
  store.update({ delayMs: 4000 });
  await store.pendingSave();
  assert.ok(!store.get().saveFailed);
  assert.equal(config.delayMs, 4000);
});

test('Codex reuses a private grammar ID across drafts but never across plugin activations', async () => {
  const provider = 'openai-codex';
  const { store, streams, llm } = fixture('[]', provider);
  await store.save({ ...enabled, provider });
  await store.check(store.get().selection, sample, signal, sample.length);
  const id = streams[0].sessionId;
  assert.ok(id);
  llm.prepareCall = async config => ({ config, stream: llm.stream });
  const next = 'A different draft.';
  await store.check(store.get().selection, next, signal, next.length);
  assert.equal(streams[1].sessionId, id);
  assert.deepEqual(streams[1].messages, [{ role: 'user', content: [
    { type: 'text', text: JSON.stringify({ draft: next }) },
  ] }]);
  assert.ok(!streams[1].system.includes(id));
  const other = fixture('[]', provider);
  await other.store.save({ ...enabled, provider });
  await other.store.check(other.store.get().selection, next, signal, next.length);
  assert.ok(other.streams[0].sessionId);
  assert.notEqual(other.streams[0].sessionId, id);
});

test('only the chosen model receives the draft and the reporting schema, with no chat history', async () => {
  const { store, config, streams, requests, invoke, checkError } = fixture();
  await store.refresh();
  await store.save(selection);
  assert.equal(config.unrelated, 'preserved');
  const saved = store.get().selection;
  await store.refresh();
  assert.equal(store.get().selection, saved);
  assert.equal((await store.check(saved, sample, signal)).error, 'configure');
  assert.ok(!requests.includes('check'));
  assert.equal(await checkError(request), 'configure');
  await store.save(enabled);
  assert.equal((await invoke('check', request, 'guest')).ok, false);
  const result = await store.check(store.get().selection, sample, signal);
  assert.equal(result.edits?.length, 2);
  assert.equal(streams.length, 1);
  const [options] = streams;
  assert.equal(options.provider, 'test');
  assert.ok(!('sessionId' in options));
  assert.equal(options.model, 'proofreader');
  assert.deepEqual(options.tools?.map(tool => tool.name), ['report_grammar_result']);
  assert.deepEqual(options.tools?.[0].parameters.required, ['edits', 'rewrites']);
  assert.equal(options.tools?.[0].parameters.additionalProperties, false);
  assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ draft: sample }) }] }]);
});

const reportName = 'report_grammar_result';
const cleanReport = '{"edits":[],"rewrites":[]}';
const finish: Chunk = { type: 'finish', reason: { kind: 'tool-calls' } };
function report(args: string, name = reportName, index = 1): Chunk {
  return { type: 'block-end', index, block: { type: 'tool-call', id: 'call', name, arguments: args } };
}
function scripted(...chunks: Chunk[]): Pick<Llm, 'stream'> {
  return { async *stream() { yield* chunks; } };
}

test('every prompt example resolves to the quoted draft spans and the intended rewrite', async () => {
  const examples = [...system.matchAll(/^Input: (.+)\nReport: (.+)$/gm)];
  assert.ok(examples.length > 0);
  assert.equal(examples.length, system.match(/^Input:/gm)?.length);
  for (const [, input, args] of examples) {
    const { draft }: { draft: string } = JSON.parse(input);
    const expected = JSON.parse(args);
    assert.deepEqual(JSON.parse(input), { draft });
    const result = await checkText(scripted(report(args), finish), selection, draft, signal);
    assert.ok(result.edits, draft);
    const matches = [];
    for (const { original, replacement, reason, explanation, left = '', right = '' } of expected.edits) {
      const quote = left + original + right;
      assert.ok(draft.includes(quote), draft);
      assert.ok(explanation && reason, draft);
      for (let at = draft.indexOf(quote); at >= 0; at = draft.indexOf(quote, at + 1)) {
        const start = at + left.length;
        matches.push({ original, replacement, reason, explanation, start, end: start + original.length });
      }
    }
    assert.deepEqual(result.edits, matches.sort((a, b) => a.start - b.start), draft);
    const rewrites = [];
    for (const { original, replacement, feedback } of expected.rewrites) {
      assert.ok(original && draft.includes(original), draft);
      for (let start = draft.indexOf(original); start >= 0; start = draft.indexOf(original, start + 1)) {
        rewrites.push({ original, replacement, start, end: start + original.length, ...(feedback.length ? { feedback } : {}) });
      }
    }
    assert.deepEqual(result.rewrites ?? [], rewrites.sort((a, b) => a.start - b.start), draft);
  }
});

test('one check explains the marked words and groups only the selected sentence’s feedback', async () => {
  const text = 'She are ready. Obviously, he do not agree due to the fact that it costs more.';
  const rewrite = 'He does not agree because it costs more.';
  const edits = [
    { original: 'are', replacement: 'is', reason: 'Agreement', explanation: '“She” takes “is”.' },
    { original: 'do', replacement: 'does', reason: 'Agreement', explanation: '“He” takes “does”.' },
  ];
  const feedback = [
    { category: 'delivery', explanation: '“Obviously” may sound dismissive.' },
    { category: 'clarity', explanation: '“Because” states the reason more directly.' },
  ];
  const { store, llm, streams } = fixture();
  llm.stream = async function* (options) {
    streams.push(options);
    yield report(JSON.stringify({ edits, rewrites: [{ original: text.slice(15), replacement: rewrite, feedback }] }));
    yield finish;
  };
  await store.save(enabled);
  const result = await store.check(store.get().selection, text, signal, text.length);
  assert.ok(result.edits && result.rewrites);
  assert.equal(result.edits[0].explanation, edits[0].explanation);
  assert.deepEqual(rewriteFeedback(result.rewrites[0], result.edits), [
    { category: 'grammar', notes: [edits[1].explanation] },
    { category: 'clarity', notes: [feedback[1].explanation] },
    { category: 'delivery', notes: [feedback[0].explanation] },
  ]);
  const next = afterEdit({ text, edits: result.edits, rewrites: result.rewrites }, result.rewrites[0], 2);
  assert.equal(next.text, 'She are ready. ' + rewrite);
  assert.deepEqual(next.edits, [result.edits[0]]);
  assert.deepEqual(next.rewrites, []);
  assert.equal(streams.length, 1);
});

test('JSON fallback explains a style-only rewrite without creating grammar marks', async () => {
  const text = '我们目前正在检查。';
  const explanation = '“正在”已经表示当前的动作，可以省去“目前”。';
  const feedback = [{ category: 'clarity', explanation }];
  const { store } = fixture(JSON.stringify({ edits: [], rewrites: [{ original: text, replacement: '我们正在检查。', feedback }] }));
  await store.save(enabled);
  const result = await store.check(store.get().selection, text, signal, 0);
  assert.ok(result.edits && result.rewrites);
  assert.deepEqual(result.edits, []);
  assert.deepEqual(rewriteFeedback(result.rewrites[0], result.edits), [{ category: 'clarity', notes: [explanation] }]);
  assert.equal(iconStatus(false, {}, { edits: result.edits, message: 'clean' }).state, 'passed');
});

test('bad commentary never creates a mark or suppresses a valid edit or rewrite', async () => {
  const rewrite = "He doesn't know how to fix this issue.";
  const check = async (explanation: unknown, feedback: unknown) => {
    const edits = [{ ...changes[0], explanation }, changes[1]];
    const args = JSON.stringify({ edits, rewrites: [{ original: sample, replacement: rewrite, feedback }] });
    const result = await checkText(scripted(report(args), finish), selection, sample, signal, 0);
    assert.ok(result.edits && result.rewrites);
    assert.equal(result.rewrites[0].replacement, rewrite);
    assert.deepEqual(result.edits, parseEdits(sample, output));
    return rewriteFeedback(result.rewrites[0], result.edits);
  };
  for (const note of [42, {}, null, ' ', 'a'.repeat(221), 'bad\nline', 'bad\ufffc', 'bad\u202e', 'bad\ud800']) {
    assert.deepEqual(await check(note, [{ category: 'clarity', explanation: note }]), []);
  }
  const valid = { category: 'delivery', explanation: 'This wording may sound abrupt.' };
  for (const feedback of [null, 'wrong', [null], [valid, valid, valid], [{ ...valid, category: 'grammar' }], [{ ...valid, start: 1 }]]) {
    assert.deepEqual(await check(null, feedback), []);
  }
  for (const duplicate of [{ ...valid, explanation: 'Another note.' }, { ...valid, category: 'clarity' }]) {
    assert.deepEqual(await check(null, [valid, duplicate]), [{ category: 'delivery', notes: [valid.explanation] }]);
  }
});

test('feedback is discarded without a safe and changed rewrite, while word explanations survive', async () => {
  const edits = [{ ...changes[0], explanation: 'Use “doesn’t” with “he”.' }];
  const feedback = [{ category: 'clarity', explanation: 'Shorter wording.' }];
  for (const rewrite of [null, sample, 'Two. Sentences.', 'Masked\ufffc']) {
    const llm = scripted(report(JSON.stringify({ edits, rewrite, feedback })), finish);
    assert.deepEqual(await checkText(llm, selection, sample, signal, 0), { edits: parseEdits(sample, JSON.stringify(edits)) });
  }
});

test('last grammar usage uses the prepared model window and final counters, not chat or a second request', async () => {
  const { llm, store, streams } = fixture();
  const counters = { inputTokens: 30, cacheReadTokens: 60, cacheWriteTokens: 10, outputTokens: 25 };
  const raw = { ...counters, totalTokens: 125, reasoningTokens: 11, extra: 'not part of the response' };
  llm.prepareCall = async config => ({
    config: { ...config, reasoningEffort: 'low' }, context: { contextWindow: 1000 },
    async *stream(options) {
      streams.push(options);
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } };
      yield report(cleanReport);
      yield { type: 'usage', usage: raw };
      yield finish;
    },
  });
  await store.save(enabled);
  const result = await store.check(store.get().selection, sample, signal);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].model, selection.model);
  assert.equal(streams[0].reasoningEffort, 'low');
  assert.deepEqual(result.usage, { ...counters, contextWindow: 1000, contextUsed: 125 });
  const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 2 });
  assert.deepEqual(Object.fromEntries(usageRows(result.usage!)), {
    cacheHit: percent.format(0.6), uncachedInput: (30).toLocaleString(), cachedInput: (60).toLocaleString(),
    cacheWrite: (10).toLocaleString(), output: (25).toLocaleString(),
    contextUsed: `${(125).toLocaleString()} / ${(1000).toLocaleString()} (${percent.format(0.125)})`,
  });
});

test('text responses distinguish unknown usage from zero, and omit unavailable context capacity', async () => {
  const text: Chunk = { type: 'text-delta', index: 0, text: '[]' };
  const stop: Chunk = { type: 'finish', reason: { kind: 'stop' } };
  const check = (...chunks: Chunk[]) => checkText(scripted(text, ...chunks, stop), selection, sample, signal);
  assert.deepEqual(await check(), { edits: [] });
  assert.deepEqual(await check({ type: 'usage', usage: { inputTokens: -2, outputTokens: 2 } }), { edits: [] });
  const missing = await check({ type: 'usage', usage: { inputTokens: 35, outputTokens: 5 } });
  const rows = Object.fromEntries(usageRows(missing.usage!));
  assert.equal(rows.contextUsed, (40).toLocaleString());
  assert.equal(rows.cacheHit, '—');
  assert.equal(rows.cachedInput, '—');
  assert.ok(!('cacheWrite' in rows));
  const zero = await check({ type: 'usage', usage: { inputTokens: 35, outputTokens: 5, cacheReadTokens: 0 } });
  const zeroRows = Object.fromEntries(usageRows(zero.usage!));
  assert.equal(zeroRows.cachedInput, (0).toLocaleString());
  assert.equal(zeroRows.cacheHit, new Intl.NumberFormat(undefined, { style: 'percent' }).format(0));
  const empty = await check({ type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } });
  assert.equal(Object.fromEntries(usageRows(empty.usage!)).cacheHit, '—');
});

test('reported usage survives invalid output but not cancellation or a route change during preparation', async () => {
  const usage = { inputTokens: 25, cacheReadTokens: 75, outputTokens: 12 };
  const broken = scripted(report('{'), { type: 'usage', usage }, finish);
  assert.deepEqual(await checkText(broken, selection, sample, signal), {
    error: 'invalid', usage: { ...usage, contextUsed: 112 },
  });
  const { llm, store, config, streams, checkError } = fixture();
  await store.save(enabled);
  const controller = new AbortController();
  llm.prepareCall = async () => { controller.abort(); return llm; };
  assert.equal(await checkError(request, controller.signal), 'failed');
  llm.prepareCall = async () => { config.model = 'changed'; return llm; };
  assert.equal(await checkError(request), 'configure');
  assert.equal(streams.length, 0);
});

test('one report supplies both edits and rewrite even with previews hidden; the complete block wins', async () => {
  const { llm, store, streams } = fixture();
  const rewrite = "He doesn't know how to fix this issue.";
  llm.stream = async function* (options) {
    streams.push(options);
    yield { type: 'text-delta', index: 0, text: '[]' };
    yield { type: 'block-start', index: 1, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: 1, id: 'call', name: reportName, argumentsDelta: '{"edits":[' };
    yield report(JSON.stringify({ edits: changes, rewrites: [{ original: sample, replacement: rewrite }] }));
    yield finish;
  };
  await store.save(enabled);
  const result = await store.check(store.get().selection, sample, signal, sample.length);
  assert.equal(streams.length, 1);
  assert.deepEqual(streams[0].tools?.[0].parameters.required, ['edits', 'rewrites']);
  assert.ok(result.edits);
  assert.deepEqual(result.edits, parseEdits(sample, output));
  assert.equal(result.rewrites?.[0].replacement, rewrite);
});

test('tool deltas preserve exact repeated-word context and a null rewrite', async () => {
  const text = "I don't. He don't.";
  const args = JSON.stringify({ edits: [{ ...changes[0], left: 'He ', right: '.', reason: 'Verb problem' }], rewrite: null });
  const llm = scripted(
    { type: 'tool-call-delta', index: 0, id: 'one', name: reportName, argumentsDelta: args.slice(0, 8) },
    { type: 'tool-call-delta', index: 0, id: 'one', argumentsDelta: args.slice(8) }, finish);
  const result = await checkText(llm, selection, text, signal, text.length);
  assert.equal(result.edits?.[0].start, text.lastIndexOf("don't"));
  assert.ok(!('rewrites' in result));
});

test('an untargeted rewrite is never applied and does not erase valid word corrections', async () => {
  const llm = scripted(report(JSON.stringify({ edits: changes, rewrite: 'Not a target.' })), finish);
  assert.deepEqual(await checkText(llm, selection, sample, signal), { edits: parseEdits(sample, output) });
});

test('tool calls cannot bypass local validation or fall back to accompanying text on an invalid call', async () => {
  const valid = report(cleanReport);
  const text: Chunk = { type: 'text-delta', index: 0, text: '[]' };
  for (const chunks of [
    [text, finish], [text, report(cleanReport, 'other'), finish], [valid, report(cleanReport, reportName, 2), finish],
    [valid, valid, finish], [text, report('{'), finish], [report(output), finish], [report('{"edits":[],"rewrite":null,"extra":1}'), finish],
    [report('{"edits":[{"original":"fixing","replacement":"fix","start":0}],"rewrite":null}'), finish],
    [report('{"edits":[{"original":"fixing","replacement":"\\ufffc"}],"rewrite":null}'), finish],
    [report('{"edits":[]}'), finish], [report('{"edits":[],"rewrite":false}'), finish], [report('x'.repeat(65537)), finish],
  ]) assert.deepEqual(await checkText(scripted(...chunks), selection, sample, signal), { error: 'invalid' });
  for (const kind of ['error', 'aborted', 'max-tokens']) {
    const llm = scripted(valid, { type: 'finish', reason: { kind } });
    assert.deepEqual(await checkText(llm, selection, sample, signal), { error: 'failed' });
  }
  assert.deepEqual(await checkText(scripted(valid), selection, sample, signal), { error: 'failed' });
});

test('explicit tool rejection switches just that route to JSON on the next check, without resending the draft', async () => {
  const { llm, store, streams, models } = fixture();
  llm.stream = async function* (options) {
    streams.push(options);
    if (streams.length === 1) {
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: 'BAD_REQUEST', status: 400, message: 'This model does not support tools.' } } };
    } else {
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ edits: changes }) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  };
  await store.save(enabled);
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'failed');
  assert.equal(streams.length, 1);
  assert.equal((await store.check(store.get().selection, sample + ' ', signal)).edits?.length, 2);
  assert.ok(!('tools' in streams[1]));
  assert.equal(streams[1].system, streams[0].system);
  assert.equal(streams[1].messages[0].content[0].text, JSON.stringify({ draft: sample + ' ' }));
  models.push({ id: 'other', name: 'Other', inputModalities: ['text'] });
  await store.save({ ...enabled, model: 'other' });
  await store.check(store.get().selection, sample, signal);
  assert.equal(streams[2].tools?.[0].name, reportName);
});

test('transient errors do not disable reporting, and cancellation discards a pending tool result', async () => {
  const { llm, store, streams } = fixture();
  const controller = new AbortController();
  llm.stream = async function* (options) {
    streams.push(options);
    if (streams.length === 1) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'TIMEOUT', message: 'Timeout' } } };
      return;
    }
    yield report(cleanReport);
    if (streams.length === 2) controller.abort();
    yield finish;
  };
  await store.save(enabled);
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'failed');
  assert.equal((await store.check(store.get().selection, sample, controller.signal)).error, 'failed');
  assert.deepEqual(await store.check(store.get().selection, sample, signal), { edits: [] });
  assert.equal(streams.length, 3);
  assert.ok(streams.every(s => s.tools?.[0].name === reportName));
});

test('checking during a save cannot send a draft to the previous model', async () => {
  const { store, requests } = fixture();
  await store.refresh();
  await store.save(enabled);
  const previous = store.get().selection;
  const saving = store.save(selection);
  assert.equal(store.get().saving, true);
  const automatic = store.check(previous, sample, signal);
  await saving;
  assert.equal((await automatic).error, 'configure');
  assert.equal((await store.check(previous, sample, signal)).error, 'configure');
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'configure');
  assert.ok(!requests.includes('check'));
  assert.ok(!store.get().saving);
  await store.save(enabled);
  await assert.rejects(store.save({ ...selection, model: 'vision-only' }));
  assert.ok(!store.get().saving);
  assert.equal((await store.check(store.get().selection, sample, signal)).error, 'configure');
  await store.refresh();
  assert.equal((await store.check(store.get().selection, sample, signal)).edits?.length, 2);
});

test('automatic requests require opt-in and stop on stale settings or model removal', async () => {
  const { store, config, models, streams, checkError } = fixture();
  await store.refresh();
  await store.save(enabled);
  const saved = store.get().selection;
  assert.equal((await store.check(saved, sample, signal)).edits?.length, 2);
  config.automatic = false;
  assert.equal((await store.check(saved, sample, signal)).error, 'configure');
  config.automatic = true;
  config.model = 'another';
  assert.equal(await checkError(request), 'configure');
  config.model = 'proofreader';
  models.length = 0;
  assert.equal(await checkError(request), 'configure');
  await store.refresh();
  assert.equal(store.get().selection, null);
  assert.equal(store.get().unavailable, true);
  assert.equal(streams.length, 1);
});

test('catalog race, cancellation, invalid input and plugin disposal cannot start a stream', async () => {
  const { store, config, llm, models, checkError, streams, dispose } = fixture();
  await store.save(enabled);
  assert.equal(await checkError(request, AbortSignal.abort()), 'failed');
  assert.equal(await checkError({ ...request, text: 'x'.repeat(12001) }), 'failed');
  llm.listModels = async () => { config.automatic = false; return models; };
  assert.equal(await checkError(request), 'configure');
  config.automatic = true;
  llm.listModels = async () => { config.model = 'changed'; return models; };
  assert.equal(await checkError(request), 'configure');
  llm.listModels = async () => models;
  config.model = selection.model;
  dispose.forEach(fn => fn());
  assert.equal(await checkError(request), 'failed');
  assert.equal(streams.length, 0);
});

test('aborted, truncated and malformed streams never become successful checks', async () => {
  for (const [text, reason, error] of [['[]', 'aborted', 'failed'], ['[]', 'length', 'failed'],
    ['oops', 'stop', 'invalid'], ['x'.repeat(65537), 'stop', 'invalid']]) {
    const llm: Pick<Llm, 'stream'> = { async *stream() {
      yield { type: 'text-delta', index: 0, text };
      yield { type: 'finish', reason: { kind: reason } };
    } };
    assert.deepEqual(await checkText(llm, selection, sample, signal), { error });
  }
});

test('English and Chinese labels match', () => {
  assert.deepEqual(Object.keys(labels.en).sort(), Object.keys(labels.zh).sort());
});
