# dsh-grammarly

Check grammar, spelling, and punctuation as you type in the DeepSeek Harness (DSH) Web composer. Review individual corrections and sentence rewrites across the whole draft. The plugin uses a text model you choose in DSH, not the Grammarly service.

**Checking is off by default.** Once enabled, it sends your draft to the selected provider after a typing pause, even if you never send the message. The plugin never falls back to the chat model, changes your text without approval, or blocks **Send**.

## Install from source

This plugin targets **DSH Web 0.3.0-rc.1**. You need owner access to the DSH profile and a configured text model. Word underlines require a browser with the CSS Custom Highlight API.

With Node.js 24 and npm, run these commands from the repository root:

```sh
npm ci
npm run build
npm test
```

Then ask the DSH agent to install the local bundle using the absolute path to the repository. For example, replace the path in this request:

> Install and enable the local DSH plugin bundle at `/absolute/path/to/dsh-grammarly` in my current profile.

Installation affects all sessions in that profile. If the bundle is already linked to this directory, rebuild and reload the existing plugin instead of installing a second copy.

## Set up your first check

1. Click the **blue A** beside **Send** to open **Grammar settings**.
2. Select a **Grammar model** below the typing pause slider. If the list is empty, configure a text model in DSH and reopen the popup to refresh the list.
3. If the model supports **Thinking effort**, choose a level or leave **Model default** selected. This affects grammar checks only. Switching models resets the choice to the new model’s default.
4. Turn on **Check automatically**. Set **Typing pause** to 1–10 seconds in one-second steps (default: 3 seconds). **Show rewrites** is on by default. Switch it off to hide sentence previews without hiding word corrections.
5. Close settings with **Escape** or click outside. Type `He don't know how to fixing this issue.` and pause with the composer focused. You might see **don't → doesn't** and **fixing → fix**.

Settings save automatically across sessions in the current profile. Opening settings, restoring a draft, or pressing **Send** does not start a check. There is no manual check button. To pause checks without losing your preferences, turn off **Check automatically**.

## Review suggestions

- **Word corrections:** Click a red underline to compare the wording in context and see why the model suggests a correction. **Accept** applies it. **Dismiss** skips it for this check. If the same error appears in identical paragraphs, you can review each copy separately. Closing the popup keeps the suggestion available.
- **Keyboard review:** Open **Grammar settings → Review corrections**. Use **Next** to cycle through issues without changing the draft, or **Escape** to return to the blue A. This also works without browser support for underlines.
- **Sentence rewrites:** A preview above the composer highlights changed words in blue. Explanations appear directly below the rewrite. **Grammar** covers corrections in this sentence. **Clarity** explains wording changes, and **Delivery** describes how the tone might come across. These last two are suggestions, not errors.
- **Browse rewrites:** Use **Previous** and **Next** to move through the remaining suggestions in reading order. The counter shows your position, not the total number of sentences in the draft. If a sentence repeats, **Occurrence 2/3** identifies the second of three copies. Moving the cursor does not change the preview.
- **Apply or skip a rewrite:** Click the preview text or **Accept** to replace just that sentence and clear the corrections it covers. **Dismiss** skips the rewrite but keeps its word corrections. Accepting or dismissing a word correction removes that sentence’s old rewrite, not the others.
- **Accept all:** When multiple rewrites remain, apply them all, including ones you haven't viewed. This does not apply skipped rewrites or separate word corrections outside those sentences. Each sentence is a separate undo step. If the composer refuses a change, the plugin stops and warns you.
- **Undo or keep typing:** Use the composer’s normal undo shortcut to revert an accepted edit. Editing the draft yourself clears the old results and starts a new typing pause.

### Grammar icon

Hover over the blue A for details. Clicking it always opens settings.

| State | Indicator | Meaning |
| --- | --- | --- |
| Idle | Blue A | No current result, including while you type or after you dismiss the last issue. |
| Running | Blue ring | The selected model is checking the draft. |
| Passed | Green check | No grammar issues were found, or you accepted all corrections, individually or through a rewrite. |
| Error | Red exclamation mark | Corrections remain, the check failed, or settings need attention. The tooltip explains which. |

Accepting all corrections turns the icon green immediately, without another model request. An optional rewrite alone is not a grammar error. A rewrite that leaves other flagged words keeps the icon red. Dismissing an issue does not count as accepting it.

### Token usage

Open **Grammar settings** after a check to see the last grammar request for this composer and selected model. These figures are kept in memory and exclude chat usage. Opening settings does not run another check.

- **Cache hit rate** is cached input divided by all input tokens. Uncached input, cached input, and output are shown separately. Cache writes appear when nonzero and count toward input, not hits.
- **Context used** includes the prompt and output. When the model provides its context limit, the panel shows tokens used, capacity, and the percentage used. Each check is independent; it does not accumulate chat history.
- A dash means a metric is unavailable or the percentage has no denominator. A reported zero is shown as zero.

## Privacy and limits

- Each check requests corrections, useful sentence rewrites, and brief explanations across all paragraphs in **one request**, even when **Show rewrites** is off. Hiding, browsing, accepting, and dismissing previews do not make additional requests.
- Ordinary typed or pasted text can include code, URLs, and sensitive information. Provider charges and data policies may apply.
- The request excludes chat history and attachments. The plugin masks DSH quote blocks, command and reference chips, and recognized text references with placeholders. Listing models does not send draft text.
- Empty or reference-only drafts are skipped. Drafts are limited to 12,000 UTF-16 code units and 20 word-level corrections per check. The plugin matches quoted text locally and skips ambiguous or overlapping edits.
- Up to 20 rewrites are shown per check. Each must match a complete prose sentence of at most 600 UTF-16 code units. The plugin skips masked references, fenced code, and sentences containing backticks or HTTP(S) URLs. A replacement must be one sentence of at most 800 UTF-16 code units.

## Troubleshooting

- **Nothing happens:** Confirm that a model is selected and automatic checking is on. Edit a plain message and keep the composer focused for the full typing pause.
- **Red icon without underlines:** Hover for the error. If the saved model is unavailable, choose another. If a settings change failed to save, checking pauses until you successfully save a change.
- **The provider rejects tools:** If the plugin detects an explicit rejection, that check fails rather than resending your draft. Subsequent checks for that provider and model request JSON text until the plugin reloads. Edit the draft to try again.

## Development

Each check uses the same system instructions and, where supported, the same `report_grammar_result` tool schema. The user message contains only `{"draft":"…"}`. The cursor position is not sent to the model. This keeps the shared prefix stable for providers that cache prompts, without retaining conversation history. Cache hits depend on the provider.

For `openai-codex`, grammar checks share a random, grammar-only session ID so Codex can reuse the prompt cache across drafts. The ID lives in memory until the host plugin reloads. It is independent of your chat session and is not sent to other providers. The first check may show no cache hit.

The model reports an `edits` array with per-correction explanations and a `rewrites` array with each sentence’s exact `original`, `replacement`, and style `feedback`. The host resolves each quoted sentence locally. The client reuses only the corresponding correction explanations for each grammar section. The plugin reads the arguments as data; it does not execute a tool or send a follow-up message. It also accepts JSON text from models that ignore the tool. DSH 0.3.0-rc.1 exposes tool schemas but no provider-side strict-mode switch through this API, so the host validates results locally. Missing or unusable explanations do not prevent applying a valid correction.

| Source | Responsibility |
| --- | --- |
| `src/index.ts`, `src/protocol.ts`, `src/host.ts` | Owner-only settings and check requests, model selection, and shared types. |
| `src/grammar.ts`, `src/report.ts` | Sentence selection, model prompts, tool schema, streamed response parsing, and validation. |
| `src/client/index.ts`, `src/client/editor.ts`, `src/client/rewrite.ts` | Composer integration, draft revisions, highlights, edits, and sentence previews. |
| `src/client/popup.ts`, `src/client/settings.ts`, `src/client/status.ts`, `src/client/usage.ts`, `src/client/locale.ts` | Popups, autosave, icon states, token usage, and English and Chinese interface text. |
| `test/grammar.test.ts` | Offline tests using Node’s test runner and an in-memory model catalog. No credentials or live drafts required. |

Edit the TypeScript sources, not the generated `index.js`, `client.js`, or `src/client/primitives.generated.tsx`. The build adapts `Button`, `Switch`, and the Web portion of `MenuSurface` from the pinned MIT-licensed `@deepseek-ai/dsh-client-ui-primitives` package. The Web bundle uses DSH’s React instance. When upgrading DSH, review both `scripts/sync-ui.ts` and the version-specific editor access in `src/client/editor.ts`.

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Type-check the plugin and tests without writing files. |
| `npm run sync:ui` | Regenerate the scoped UI components from the pinned package. |
| `npm run build` | Refresh the UI components, type-check, and bundle the host and Web client with esbuild. |
| `npm test` | Verify the generated UI is current, then run the offline tests. |
| `npm pack --dry-run` | Rebuild and preview the runtime package contents. |
