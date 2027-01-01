"use strict";
(() => {
  // icon.svg
  var icon_default = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="36" height="36" viewBox="0 0 36 36" fill="none" stroke-linecap="round" stroke-linejoin="round">%0A  <path d="M11.5 21 17.6 7.5h.8L24.5 21M14 16.5h8" stroke="%235185D9" stroke-width="3"/>%0A  <path d="M8 26q2.5-3 5 0t5 0 5 0 5 0" stroke="%23DB6268" stroke-width="2.4"/>%0A</svg>%0A';

  // src/client/editor.ts
  function composer(ctx, sessionId) {
    const scope = ctx.get("sessions").scope(sessionId);
    const conversation = scope.get("conversation") ?? ctx.get("conversation");
    return conversation.input.for(scope);
  }
  function project(blocks) {
    let text = "", flat = "";
    const spans = [];
    blocks.forEach((block, i) => {
      if (block.type !== "paragraph") throw Error("unsupported block");
      if (i) text += "\n";
      for (const node of block.children) {
        switch (node.type) {
          case "quote":
          case "command-chip":
          case "reference-chip":
            text += "\uFFFC";
            break;
          case "linebreak":
            text += "\n";
            break;
          case "composer-text-ref":
            if (typeof node.text !== "string") throw Error("invalid reference");
            text += "\uFFFC".repeat(node.text.length);
            flat += node.text;
            break;
          case "text":
            if (typeof node.text !== "string") throw Error("invalid text");
            spans.push({ start: text.length, end: text.length + node.text.length, flat: flat.length });
            text += node.text;
            flat += node.text;
            break;
          default:
            throw Error("unsupported leaf");
        }
      }
    });
    return { text, flat, spans };
  }
  function snapshot(editor) {
    return project(editor.getEditorState().toJSON().root.children);
  }
  var editEvents = ["beforeinput", "input", "paste", "cut", "compositionend", "keydown"];
  function isEditGesture(event) {
    if (!event.isTrusted) return false;
    if (event.type === "keydown") return !event.isComposing && (event.key === "Backspace" || event.key === "Delete");
    return editEvents.some((type) => type === event.type);
  }
  function draftIssue(text) {
    if (!text.replaceAll("\uFFFC", "").trim()) return "empty";
    if (text.length > 12e3) return "long";
    return null;
  }
  function wordAt(lines, x, y) {
    for (const [index, rects] of lines.entries()) {
      const fragment = Array.from(rects).findIndex((r2) => r2.right > r2.left && r2.left <= x && x <= r2.right && r2.top <= y && y <= r2.bottom + 3);
      if (fragment >= 0) return { index, fragment };
    }
    return null;
  }
  function rangesFor(root, projection, edits) {
    const doc = root.ownerDocument;
    const win = doc.defaultView;
    if (!win) throw Error("missing window");
    const walker = doc.createTreeWalker(root, win.NodeFilter.SHOW_TEXT);
    const nodes = [];
    let flat = "";
    for (let node; node = walker.nextNode(); ) {
      if (!(node instanceof win.Text) || !node.parentElement?.isContentEditable || !node.length) continue;
      nodes.push({ node, start: flat.length, end: flat.length + node.length });
      flat += node.data;
    }
    if (flat !== projection.flat) throw Error("render mismatch");
    return edits.map(({ start, end, original }) => {
      if (projection.text.slice(start, end) !== original || /[\n\ufffc]/.test(original)) throw Error("stale");
      const span = projection.spans.find((s) => s.start <= start && start < s.end);
      if (!span) throw Error("missing span");
      const from = span.flat + start - span.start, to = from + original.length;
      const first = nodes.find((n) => n.end > from), last = nodes.find((n) => n.end >= to);
      if (!first || !last) throw Error("missing range");
      const range = doc.createRange();
      range.setStart(first.node, from - first.start);
      range.setEnd(last.node, to - last.start);
      if (range.toString() !== original) throw Error("range mismatch");
      return range;
    });
  }
  function suggestionContext(text, { start, end }) {
    const words = new Intl.Segmenter(void 0, { granularity: "word" });
    function excerpt(side, before) {
      const parts = Array.from(words.segment(side));
      if (before) parts.reverse();
      let count = 0, result = "";
      for (const { segment, isWordLike } of parts) {
        if (isWordLike) count++;
        if (count > 2 || result.length + segment.length > 22) {
          if (!result.trim()) return before ? "\u2026" + result : result + "\u2026";
          return before ? "\u2026" + result.trimStart() : result.trimEnd() + "\u2026";
        }
        result = before ? segment + result : result + segment;
      }
      return result;
    }
    const boundary = /[\r\n\u2028\u2029\ufffc]/u;
    return {
      before: excerpt(text.slice(Math.max(0, start - 64), start).split(boundary).at(-1), true),
      after: excerpt(text.slice(end, end + 64).split(boundary)[0], false)
    };
  }
  function remaining(report, { start, end }, delta) {
    const rewrites = report.rewrites ?? [];
    const selected = report.selected ?? 0;
    const before = rewrites.slice(0, selected).filter((r2) => r2.end <= start || r2.start >= end).length;
    const pending = rewrites.filter((r2) => r2.end <= start || r2.start >= end).map((r2) => r2.start < end || !delta ? r2 : { ...r2, start: r2.start + delta, end: r2.end + delta });
    return { rewrites: pending, selected: Math.max(0, Math.min(before, pending.length - 1)) };
  }
  function dismissSuggestion(report, edit) {
    return { ...report, ...remaining(report, edit, 0), edits: report.edits.filter((e) => e !== edit) };
  }
  function afterEdit(report, edit, rev) {
    const { start, end, replacement } = edit;
    const delta = replacement.length - (end - start);
    const text = report.text.slice(0, start) + replacement + report.text.slice(end);
    const edits = report.edits.filter((e) => e.end <= start || e.start >= end).map((e) => e.start < end ? e : { ...e, start: e.start + delta, end: e.end + delta });
    return { ...report, text, rev, edits, ...remaining(report, edit, delta) };
  }
  function applySuggestions(report, changes, actions, readText) {
    let next = report;
    let changed = false;
    try {
      const reversed = changes.toReversed();
      let limit = report.text.length;
      for (const { start, end, original } of reversed) {
        if (start < 0 || end <= start || end > limit || report.text.slice(start, end) !== original || /[\n\ufffc]/.test(original)) {
          return { error: "stale" };
        }
        limit = start;
      }
      for (const edit of reversed) {
        if (readText() !== next.text || !actions.insertText(edit.replacement, { start: edit.start, end: edit.end, draftRev: next.rev })) {
          return { error: changed ? "partial" : "stale" };
        }
        changed = true;
        next = afterEdit(next, edit, actions.captureInsertion().draftRev);
        if (readText() !== next.text) return { error: "partial" };
      }
      return { next };
    } catch {
      return { error: changed ? "partial" : "editor" };
    }
  }

  // src/client/locale.ts
  var labels = {
    en: {
      suggestions: "Grammar suggestion",
      review: "Review corrections",
      next: "Next",
      settings: "Grammar settings",
      tokenUsage: "Token usage \xB7 Last check",
      noCheck: "Usage appears after a grammar check.",
      noUsage: "No usage reported.",
      cacheHit: "Cache hit rate",
      uncachedInput: "Uncached input",
      cachedInput: "Cached input",
      cacheWrite: "Cache write",
      output: "Output",
      contextUsed: "Context used",
      checking: "Checking grammar\u2026",
      issues: "Grammar issues found. Select an underlined word to review.",
      model: "Grammar model (required)",
      choose: "Select a model\u2026",
      effort: "Thinking effort",
      modelDefault: "Model default",
      effortUnavailable: "Unavailable",
      effortRecovery: "Choose Model default or another available thinking effort.",
      effortOff: "Off",
      effortMinimal: "Minimal",
      effortLow: "Low",
      effortMedium: "Medium",
      effortHigh: "High",
      effortXHigh: "Extra high",
      effortMax: "Maximum",
      automatic: "Check automatically",
      delay: "Typing pause",
      seconds: "s",
      rewrites: "Show rewrites",
      applyRewrite: "Apply rewrite",
      occurrence: "Occurrence",
      previous: "Previous",
      rewrite: "Rewrite",
      acceptAll: "Accept all",
      acceptRewrites: "Accept all remaining rewrites",
      partial: "Editing stopped. Some changes may already be applied. Check the draft before continuing.",
      whyRewrite: "Why this rewrite?",
      grammar: "Grammar",
      clarity: "Clarity",
      delivery: "Delivery",
      missing: "Your saved model is unavailable. Choose another model.",
      noModels: "No text models available. Configure a provider in DSH, then reopen this popup.",
      loading: "Loading models\u2026",
      loadFailed: "Could not load models. Reopen settings to retry.",
      readOnly: "Grammar settings are read-only.",
      saveFailed: "Could not save changes. Checking is paused. Try changing the setting again.",
      long: "Check a shorter draft (up to 12,000 characters).",
      failed: "Check failed. Verify your model and provider or try again.",
      invalid: "The model returned no usable result. Try again or choose another model.",
      editor: "Cannot read this draft safely. Try again in the plain message composer.",
      stale: "The draft changed. Check it again.",
      clean: "No grammar issues found.",
      done: "No suggestions left.",
      accepted: "All suggestions accepted.",
      accept: "Accept",
      remove: "Delete marked text",
      dismiss: "Dismiss"
    },
    zh: {
      suggestions: "\u4FEE\u6539\u5EFA\u8BAE",
      review: "\u67E5\u770B\u4FEE\u6539\u5EFA\u8BAE",
      next: "\u4E0B\u4E00\u6761",
      settings: "\u8BED\u6CD5\u8BBE\u7F6E",
      tokenUsage: "Token \u7528\u91CF \xB7 \u4E0A\u6B21\u68C0\u67E5",
      noCheck: "\u68C0\u67E5\u8BED\u6CD5\u540E\u663E\u793A\u7528\u91CF\u3002",
      noUsage: "\u672C\u6B21\u672A\u8FD4\u56DE\u7528\u91CF\u3002",
      cacheHit: "\u7F13\u5B58\u547D\u4E2D\u7387",
      uncachedInput: "\u672A\u7F13\u5B58\u8F93\u5165",
      cachedInput: "\u7F13\u5B58\u8F93\u5165",
      cacheWrite: "\u7F13\u5B58\u5199\u5165",
      output: "\u8F93\u51FA",
      contextUsed: "\u4E0A\u4E0B\u6587\u5DF2\u7528",
      checking: "\u6B63\u5728\u68C0\u67E5\u8BED\u6CD5\u2026",
      issues: "\u53D1\u73B0\u8BED\u6CD5\u95EE\u9898\uFF0C\u70B9\u51FB\u5E26\u4E0B\u5212\u7EBF\u7684\u6587\u5B57\u67E5\u770B\u5EFA\u8BAE\u3002",
      model: "\u8BED\u6CD5\u68C0\u67E5\u6A21\u578B\uFF08\u5FC5\u9009\uFF09",
      choose: "\u9009\u62E9\u6A21\u578B\u2026",
      effort: "\u601D\u8003\u5F3A\u5EA6",
      modelDefault: "\u6A21\u578B\u9ED8\u8BA4",
      effortUnavailable: "\u4E0D\u53EF\u7528",
      effortRecovery: "\u8BF7\u9009\u62E9\u201C\u6A21\u578B\u9ED8\u8BA4\u201D\u6216\u5176\u4ED6\u53EF\u7528\u7684\u601D\u8003\u5F3A\u5EA6\u3002",
      effortOff: "\u5173\u95ED",
      effortMinimal: "\u6781\u4F4E",
      effortLow: "\u4F4E",
      effortMedium: "\u4E2D",
      effortHigh: "\u9AD8",
      effortXHigh: "\u6781\u9AD8",
      effortMax: "\u6700\u9AD8",
      automatic: "\u81EA\u52A8\u68C0\u67E5",
      delay: "\u505C\u6B62\u8F93\u5165\u540E\u7B49\u5F85",
      seconds: "\u79D2",
      missing: "\u5DF2\u4FDD\u5B58\u7684\u6A21\u578B\u4E0D\u53EF\u7528\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u3002",
      rewrites: "\u663E\u793A\u6539\u5199\u5EFA\u8BAE",
      applyRewrite: "\u5E94\u7528\u6539\u5199",
      occurrence: "\u51FA\u73B0\u4F4D\u7F6E",
      previous: "\u4E0A\u4E00\u6761",
      rewrite: "\u6539\u5199\u5EFA\u8BAE",
      acceptAll: "\u5168\u90E8\u63A5\u53D7",
      acceptRewrites: "\u63A5\u53D7\u6240\u6709\u5269\u4F59\u6539\u5199\u5EFA\u8BAE",
      partial: "\u4FEE\u6539\u5DF2\u505C\u6B62\uFF0C\u90E8\u5206\u66F4\u6539\u53EF\u80FD\u5DF2\u751F\u6548\u3002\u8BF7\u5148\u68C0\u67E5\u8349\u7A3F\u3002",
      whyRewrite: "\u4E3A\u4EC0\u4E48\u8FD9\u6837\u6539\uFF1F",
      grammar: "\u8BED\u6CD5",
      clarity: "\u6E05\u6670\u5EA6",
      delivery: "\u8BED\u6C14",
      noModels: "\u6CA1\u6709\u53EF\u7528\u7684\u6587\u672C\u6A21\u578B\u3002\u8BF7\u5148\u5728 DSH \u4E2D\u914D\u7F6E\u670D\u52A1\u5546\uFF0C\u518D\u91CD\u65B0\u6253\u5F00\u6B64\u5F39\u7A97\u3002",
      loading: "\u6B63\u5728\u52A0\u8F7D\u6A21\u578B\u2026",
      loadFailed: "\u65E0\u6CD5\u52A0\u8F7D\u6A21\u578B\uFF0C\u8BF7\u91CD\u65B0\u6253\u5F00\u8BBE\u7F6E\u4EE5\u91CD\u8BD5\u3002",
      readOnly: "\u8BED\u6CD5\u8BBE\u7F6E\u4E3A\u53EA\u8BFB\u3002",
      saveFailed: "\u65E0\u6CD5\u4FDD\u5B58\u66F4\u6539\uFF0C\u5DF2\u6682\u505C\u68C0\u67E5\u3002\u8BF7\u518D\u6B21\u5C1D\u8BD5\u66F4\u6539\u8BBE\u7F6E\u3002",
      long: "\u8BF7\u7F29\u77ED\u8349\u7A3F\uFF08\u6700\u591A 12,000 \u4E2A\u5B57\u7B26\uFF09\u3002",
      failed: "\u68C0\u67E5\u5931\u8D25\u3002\u8BF7\u786E\u8BA4\u6A21\u578B\u53CA\u670D\u52A1\u5546\u8BBE\u7F6E\uFF0C\u6216\u91CD\u8BD5\u3002",
      invalid: "\u6A21\u578B\u8FD4\u56DE\u7684\u7ED3\u679C\u4E0D\u53EF\u7528\uFF0C\u8BF7\u91CD\u8BD5\u6216\u66F4\u6362\u6A21\u578B\u3002",
      editor: "\u65E0\u6CD5\u5B89\u5168\u8BFB\u53D6\u6B64\u8349\u7A3F\uFF0C\u8BF7\u5728\u666E\u901A\u6D88\u606F\u8F93\u5165\u6846\u4E2D\u91CD\u8BD5\u3002",
      stale: "\u8349\u7A3F\u5DF2\u66F4\u6539\uFF0C\u8BF7\u91CD\u65B0\u68C0\u67E5\u3002",
      clean: "\u672A\u53D1\u73B0\u8BED\u6CD5\u95EE\u9898\u3002",
      done: "\u6CA1\u6709\u5F85\u5904\u7406\u7684\u5EFA\u8BAE\u3002",
      accepted: "\u5DF2\u63A5\u53D7\u6240\u6709\u5EFA\u8BAE\u3002",
      accept: "\u63A5\u53D7",
      remove: "\u5220\u9664\u6807\u8BB0\u7684\u6587\u672C",
      dismiss: "\u5FFD\u7565"
    }
  };
  var effortLabels = /* @__PURE__ */ new Map([
    ["off", "effortOff"],
    ["none", "effortOff"],
    ["minimal", "effortMinimal"],
    ["low", "effortLow"],
    ["medium", "effortMedium"],
    ["high", "effortHigh"],
    ["xhigh", "effortXHigh"],
    ["max", "effortMax"]
  ]);
  function effortLabel(t, effort) {
    const key = effortLabels.get(effort.id);
    return key ? t(key) : effort.name || effort.id;
  }

  // src/protocol.ts
  var delayMs = { min: 1e3, max: 1e4, step: 1e3, default: 3e3 };
  function validDelay(value) {
    return typeof value === "number" && value >= delayMs.min && value <= delayMs.max && (value - delayMs.min) % delayMs.step === 0;
  }

  // src/client/rewrite.ts
  function rewriteFeedback(rewrite, edits) {
    const groups = [];
    const grammar = /* @__PURE__ */ new Set();
    for (const edit of edits) {
      if (edit.start >= rewrite.start && edit.end <= rewrite.end && edit.explanation) grammar.add(edit.explanation);
    }
    if (grammar.size) groups.push({ category: "grammar", notes: [...grammar] });
    for (const category of ["clarity", "delivery"]) {
      const note = rewrite.feedback?.find((item) => item.category === category)?.explanation;
      if (note && !grammar.has(note)) groups.push({ category, notes: [note] });
    }
    return groups;
  }
  function rewriteOccurrence(text, { original, start }) {
    if (text.indexOf(original) === text.lastIndexOf(original)) return;
    const sentences = new Intl.Segmenter(void 0, { granularity: "sentence" });
    let count = 0, selected = 0;
    for (const { segment, index } of sentences.segment(text)) {
      if (segment.trim() !== original) continue;
      count++;
      if (index + segment.indexOf(original) === start) selected = count;
    }
    if (selected && count > 1) return `${selected}/${count}`;
  }
  function navigate(index, count, direction) {
    return (index + (direction === "next" ? 1 : -1) + count) % count;
  }
  function rewritePreviews() {
    const previews = /* @__PURE__ */ new Map();
    const listeners = /* @__PURE__ */ new Set();
    const notify = () => listeners.forEach((fn) => fn());
    return {
      subscribe(fn) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      get: (session) => previews.get(session),
      show(session, preview) {
        previews.set(session, preview);
        notify();
        return () => {
          if (previews.get(session) === preview) {
            previews.delete(session);
            notify();
          }
        };
      }
    };
  }
  function rewriteParts({ original, replacement }) {
    const segmenter = new Intl.Segmenter(void 0, { granularity: "word" });
    const split = (text) => Array.from(segmenter.segment(text), (part) => part.segment);
    const a = split(original), b = split(replacement);
    const lengths = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i2 = 1; i2 <= a.length; i2++) {
      for (let j2 = 1; j2 <= b.length; j2++) {
        lengths[i2][j2] = a[i2 - 1] === b[j2 - 1] ? lengths[i2 - 1][j2 - 1] + 1 : Math.max(lengths[i2 - 1][j2], lengths[i2][j2 - 1]);
      }
    }
    const changed = b.map((token) => !!token.trim());
    let i = a.length, j = b.length;
    while (i && j) {
      if (a[i - 1] === b[j - 1]) {
        changed[--j] = false;
        i--;
      } else if (lengths[i - 1][j] >= lengths[i][j - 1]) i--;
      else j--;
    }
    return b.map((text, index) => ({ text, changed: changed[index] }));
  }

  // src/client/usage.ts
  var percent = new Intl.NumberFormat(void 0, { style: "percent", maximumFractionDigits: 2 });
  function share(part, total) {
    const value = percent.format(part / total);
    if (part > 0 && value === percent.format(0)) return `<${percent.format(1e-4)}`;
    if (part < total && value === percent.format(1)) return `>${percent.format(0.9999)}`;
    return value;
  }
  function usageRows(usage) {
    const { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, contextUsed, contextWindow } = usage;
    const prompt = inputTokens + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
    const rows = [
      ["cacheHit", cacheReadTokens !== void 0 && prompt > 0 ? share(cacheReadTokens, prompt) : "\u2014"],
      ["uncachedInput", inputTokens.toLocaleString()],
      ["cachedInput", cacheReadTokens?.toLocaleString() ?? "\u2014"]
    ];
    if (cacheWriteTokens) rows.push(["cacheWrite", cacheWriteTokens.toLocaleString()]);
    rows.push(
      ["output", outputTokens.toLocaleString()],
      ["contextUsed", contextWindow ? `${contextUsed.toLocaleString()} / ${contextWindow.toLocaleString()} (${share(contextUsed, contextWindow)})` : contextUsed.toLocaleString()]
    );
    return rows;
  }

  // node_modules/clsx/dist/clsx.mjs
  function r(e) {
    var t, f, n = "";
    if ("string" == typeof e || "number" == typeof e) n += e;
    else if ("object" == typeof e) if (Array.isArray(e)) {
      var o = e.length;
      for (t = 0; t < o; t++) e[t] && (f = r(e[t])) && (n && (n += " "), n += f);
    } else for (f in e) e[f] && (n && (n += " "), n += f);
    return n;
  }
  function clsx() {
    for (var e, t, f = 0, n = "", o = arguments.length; f < o; f++) (e = arguments[f]) && (t = r(e)) && (n && (n += " "), n += t);
    return n;
  }
  var clsx_default = clsx;

  // src/client/primitives.generated.tsx
  var primitiveCss = "\n.dg-ui-button {\n  box-sizing: border-box;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  gap: 4px;\n  border: none;\n  border-radius: 12px;\n  cursor: pointer;\n  font-size: 14px;\n  line-height: 22px;\n  color: var(--dsw-alias-label-primary);\n  background: transparent;\n  padding: 0 14px;\n}\n\n.dg-ui-button:disabled {\n  cursor: not-allowed;\n  opacity: 0.4;\n}\n\n.dg-ui-md {\n  height: 36px;\n}\n\n\n.dg-ui-sm {\n  height: 28px;\n  font-size: 12px;\n  line-height: 18px;\n  padding: 0 10px;\n  border-radius: 8px;\n}\n\n.dg-ui-primary {\n  background: var(--dsw-alias-button-primary-fill);\n  color: var(--dsw-alias-label-primary-foreground);\n}\n\n@media (hover: hover) {\n  .dg-ui-primary:hover:not(:disabled) {\n    background: var(--dsw-alias-button-primary-hover);\n  }\n\n  .dg-ui-ghost:hover:not(:disabled) {\n    background: var(--dsw-alias-interactive-bg-hover);\n  }\n}\n\n.dg-ui-ghost:active:not(:disabled) {\n  background: var(--dsw-alias-interactive-bg-active);\n}\n\n\n.dg-ui-outline {\n  border: 0.5px solid transparent;\n  background: transparent;\n  box-shadow: inset 0 0 0 0.5px var(--dsw-alias-border-l3);\n}\n\n@media (hover: hover) {\n  .dg-ui-outline:hover:not(:disabled) {\n    background: var(--dsw-alias-interactive-bg-hover);\n  }\n}\n\n.dg-ui-toolbar {\n  background: var(--dsw-alias-button-tool-bar-fill);\n}\n\n@media (hover: hover) {\n  .dg-ui-toolbar:hover:not(:disabled) {\n    background: var(--dsw-alias-button-tool-bar-hover);\n  }\n}\n\n.dg-ui-icon {\n  display: inline-flex;\n  width: 16px;\n  height: 16px;\n  align-items: center;\n  justify-content: center;\n}\n\n.dg-ui-switch {\n  box-sizing: border-box;\n  position: relative;\n  flex: 0 0 auto;\n  width: 36px;\n  height: 20px;\n  padding: 2px;\n  border: 0;\n  border-radius: 999px;\n  corner-shape: round;\n  background: var(--dsw-alias-border-l3);\n  cursor: pointer;\n}\n\n.dg-ui-switch[aria-checked='true'] {\n  background: var(--dsw-alias-brand-primary);\n}\n\n.dg-ui-switch:disabled {\n  cursor: default;\n  opacity: 0.5;\n}\n\n.dg-ui-switch:focus-visible {\n  outline: 2px solid var(--dsw-alias-state-business-primary);\n  outline-offset: 2px;\n}\n\n.dg-ui-thumb {\n  display: block;\n  width: 16px;\n  height: 16px;\n  border-radius: 50%;\n  corner-shape: round;\n  background: var(--dsw-alias-label-primary-foreground);\n  transition: transform 120ms ease;\n}\n\n.dg-ui-switch[aria-checked='false'] .dg-ui-thumb {\n  background: var(--dsw-alias-switch-thumb);\n}\n\n.dg-ui-switch[aria-checked='true'] .dg-ui-thumb {\n  transform: translateX(16px);\n}\n.dg-ui-surface,\n.dg-ui-backing {\n  border-radius: 16px;\n}\n\n.dg-ui-compact {\n  border-radius: 12px;\n}\n\n:where(.dg-ui-surface) {\n  position: relative;\n}\n\n.dg-ui-surface {\n\n  isolation: isolate;\n}\n\n\n.dg-ui-material {\n  position: absolute;\n  inset: 0;\n  z-index: -1;\n  border-radius: inherit;\n  corner-shape: inherit;\n  background: var(--dg-menu-fill);\n  backdrop-filter: blur(40px) saturate(150%);\n  pointer-events: none;\n}";
  var css = {
    "button": "dg-ui-button",
    "md": "dg-ui-md",
    "sm": "dg-ui-sm",
    "primary": "dg-ui-primary",
    "ghost": "dg-ui-ghost",
    "outline": "dg-ui-outline",
    "toolbar": "dg-ui-toolbar",
    "icon": "dg-ui-icon",
    "switch": "dg-ui-switch",
    "thumb": "dg-ui-thumb",
    "surface": "dg-ui-surface",
    "backing": "dg-ui-backing",
    "compact": "dg-ui-compact",
    "material": "dg-ui-material"
  };
  function createPrimitives(React) {
    const { forwardRef } = React;
    const Button = forwardRef(function Button2({
      variant = "ghost",
      size = "md",
      icon,
      className,
      children,
      ...rest
    }, ref) {
      return /* @__PURE__ */ React.createElement("button", { ref, type: "button", className: clsx_default(css.button, css[variant], css[size], className), ...rest }, icon != null && /* @__PURE__ */ React.createElement("span", { className: css.icon }, icon), children);
    });
    function Switch({ checked, onChange, label, disabled = false, title, className, autoFocus, describedBy }) {
      return /* @__PURE__ */ React.createElement(
        "button",
        {
          type: "button",
          role: "switch",
          "aria-checked": checked,
          "aria-label": label,
          "aria-describedby": describedBy,
          title,
          disabled,
          autoFocus,
          className: clsx_default(css.switch, className),
          onClick: () => {
            onChange(!checked);
          }
        },
        /* @__PURE__ */ React.createElement("span", { className: css.thumb })
      );
    }
    const MenuSurface = forwardRef(function MenuSurface2({
      compact = false,
      phase,
      className,
      style,
      children,
      ...props
    }, ref) {
      return /* @__PURE__ */ React.createElement(
        "div",
        {
          ...props,
          ref,
          "data-menu-material": "translucent",
          "data-menu-phase": phase,
          className: clsx_default(css.surface, compact && css.compact, className),
          style
        },
        /* @__PURE__ */ React.createElement("div", { "aria-hidden": "true", className: css.material }),
        children
      );
    });
    return { Button, Switch, MenuSurface };
  }

  // src/client/popup.ts
  var css2 = primitiveCss + `
.dg-tools{display:flex;flex-shrink:0}
.dg-card select{
  box-sizing:border-box;font:inherit;cursor:pointer;color:inherit;background:transparent;
  border:none;border-radius:12px;padding:0 8px;min-height:34px;min-width:0;text-align:start
}
.dg-tools .dg-ui-button{position:relative;padding:4px;min-width:28px;color:var(--dsw-alias-label-secondary)}
.dg-tools .dg-ui-button[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover)}
.dg-tools .dg-ui-button[aria-busy=true]::before{
  content:'';position:absolute;inset:2px;border-radius:50%;pointer-events:none;
  color:var(--dsw-alias-state-business-primary);
  border:2px solid color-mix(in srgb,currentColor 22%,transparent);border-top-color:currentColor
}
@keyframes dg-check-spin{to{transform:rotate(1turn)}}
@media (prefers-reduced-motion:no-preference){
  .dg-tools .dg-ui-button[aria-busy=true]::before{animation:dg-check-spin .9s linear infinite}
}
.dg-tools .dg-badge{
  position:absolute;top:0;right:0;pointer-events:none;border-radius:50%;
  color:var(--dsw-alias-label-primary-foreground);box-shadow:0 0 0 1px var(--dsw-alias-bg-layer-2)
}
.dg-tools .dg-badge-passed{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 68%,var(--dsw-alias-label-primary))}
.dg-tools .dg-badge-error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 86%,var(--dsw-alias-label-primary))}

/* Match the input card: its percentage cap resolves inside the padded row. */
.dg-rewrite-row{
  display:flex;justify-content:center;box-sizing:border-box;width:100%;min-width:0;
  padding-inline:var(--dsh-composer-side-clearance)
}
.dg-rewrite-card{
  box-sizing:border-box;width:100%;max-width:var(--dsh-composer-card-max-width);min-width:0;
  border-radius:14px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;
  background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 5%,var(--dsw-alias-bg-layer-2));
  box-shadow:inset 0 0 0 1px var(--dsw-alias-border-l2)
}
.dg-rewrite.dg-ui-button{
  display:block;width:100%;height:auto;padding:10px 16px 6px;border-radius:14px 14px 0 0;
  font:inherit;font-size:18px;line-height:28px;text-align:start;white-space:pre-wrap;overflow-wrap:anywhere
}
.dg-rewrite .dg-sentence{display:block;max-height:min(3lh,16dvh);overflow:auto;overscroll-behavior:contain}
.dg-rewrite:focus-visible .dg-sentence{max-height:min(336px,30dvh)}
.dg-rewrite strong{font-weight:600;color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 78%,var(--dsw-alias-label-primary))}
.dg-rewrite-card :focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}
@media (hover:hover){
  .dg-rewrite:hover .dg-sentence{max-height:min(336px,30dvh)}
  .dg-rewrite.dg-ui-button:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,var(--dsw-alias-bg-layer-2))}
}
.dg-rewrite.dg-ui-button:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}
.dg-rewrite-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:4px;padding:2px 10px 8px}
.dg-rewrite-nav,.dg-rewrite-decisions{display:flex;align-items:center;gap:4px;flex-wrap:wrap}
.dg-rewrite-decisions{justify-content:flex-end}
.dg-rewrite-nav{margin-inline-end:auto;color:var(--dsw-alias-label-secondary);font-size:14px;line-height:20px;font-variant-numeric:tabular-nums}
.dg-occurrence{margin-inline:6px}
.dg-rewrite-status{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.dg-feedback{max-height:min(180px,22dvh);overflow:auto;overscroll-behavior:contain;margin:0 16px 6px;
  padding-block:6px;border-top:1px solid var(--dsw-alias-border-l1);font-size:16px;line-height:24px;user-select:text}
.dg-feedback-group+.dg-feedback-group,.dg-feedback-group div+div{margin-top:4px}
.dg-feedback-label{font:inherit;margin-inline-end:8px}
.dg-feedback-label::before{content:'';display:inline-block;border-radius:50%;width:7px;height:7px;vertical-align:2px;
  margin-inline-end:6px;background:var(--dsw-alias-brand-primary)}
.dg-feedback-grammar .dg-feedback-label::before{background:var(--dsw-alias-state-error-primary)}
.dg-feedback-delivery .dg-feedback-label::before{background:color-mix(in hsl,var(--dsw-alias-brand-primary) 58%,var(--dsw-alias-state-error-primary))}

/* Model selector root menu: 4px inset, 34px rows, a hairline and two soft shadows. */
.dg-card{
  position:fixed;z-index:1100;box-sizing:border-box;width:min(240px,calc(100vw - 24px));
  max-height:min(360px,calc(100dvh - 96px));overflow:hidden;display:flex;flex-direction:column;
  border:0;--dg-menu-fill:var(--dsw-alias-bg-layer-2);
  font:inherit;font-size:13px;line-height:20px;font-weight:400;overflow-wrap:anywhere;
  color:var(--dsw-alias-label-primary);
  --dg-edge:var(--dsw-alias-border-l1);
  box-shadow:0 0 0 .5px var(--dg-edge),
    0 3px 8px color-mix(in srgb,var(--dsw-alias-bg-presentation-stage) 4%,transparent),
    0 0 20px color-mix(in srgb,var(--dsw-alias-bg-presentation-stage) 5%,transparent)
}
@media (max-height:300px){.dg-card{max-height:calc(100dvh - 24px)}}
body[data-ds-dark-theme] .dg-card{--dg-edge:var(--dsw-alias-border-l3);color-scheme:dark}
@supports (backdrop-filter:blur(1px)){
  .dg-card{--dg-menu-fill:color-mix(in srgb,var(--dsw-alias-bg-layer-2) 44%,var(--dsw-alias-menu-group-header-fill) 28%)}
  body[data-ds-dark-theme] .dg-card{--dg-menu-fill:color-mix(in srgb,var(--dsw-alias-menu-group-header-fill) 68%,transparent)}
}
.dg-scroll{padding:4px;min-height:0;overflow:hidden auto;overscroll-behavior:contain}
.dg-settings-popup .dg-scroll:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-3px;border-radius:inherit}
.dg-card.dg-suggestions-popup{
  width:max-content;max-width:min(480px,calc(100vw - 24px));
  border-radius:16px;font-size:16px;line-height:24px;
  --dg-menu-fill:var(--dsw-alias-bg-layer-2);
  --dg-teal:color-mix(in hsl,var(--dsw-alias-state-success-primary) 63%,var(--dsw-alias-state-business-primary));
  --dg-accept:color-mix(in srgb,var(--dg-teal) 54%,var(--dsw-alias-label-primary))
}
body[data-ds-dark-theme] .dg-card.dg-suggestions-popup{
  --dg-menu-fill:var(--dsw-alias-bg-layer-2);--dg-accept:color-mix(in srgb,var(--dg-teal) 85%,var(--dsw-alias-label-primary))
}
.dg-suggestions-popup .dg-scroll{padding:16px}
.dg-card .dg-issue{display:flex;align-items:center;gap:10px;font-weight:650;margin-bottom:10px}
.dg-issue svg{flex:none;color:var(--dsw-alias-state-error-primary)}
.dg-card .dg-preview{font-size:18px;line-height:28px;white-space:pre-wrap;overflow-wrap:anywhere}
.dg-card .dg-explanation{margin-top:8px;color:var(--dsw-alias-label-secondary)}
.dg-preview del,.dg-preview ins{background:color-mix(in srgb,currentColor 10%,transparent);box-decoration-break:clone}
.dg-preview del{color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 77%,var(--dsw-alias-label-primary));text-decoration:line-through}
.dg-preview ins{color:color-mix(in srgb,var(--dsw-alias-state-business-primary) 78%,var(--dsw-alias-label-primary));font-weight:600;text-decoration:none}
.dg-card .dg-decisions{display:flex;align-items:center;gap:4px;flex-wrap:wrap;margin-top:16px}
.dg-decisions .dg-ui-button{font:inherit;height:32px;padding:0 12px;border-radius:7px}
.dg-decisions .dg-ui-primary{background:var(--dg-accept);font-weight:500}
@media (hover:hover){.dg-decisions .dg-ui-primary:hover:not(:disabled){background:color-mix(in srgb,var(--dg-accept) 85%,var(--dsw-alias-label-primary))}}
.dg-decisions .dg-ui-primary:active:not(:disabled){background:color-mix(in srgb,var(--dg-accept) 72%,var(--dsw-alias-label-primary))}
.dg-card .dg-row{display:flex;align-items:center;justify-content:space-between;gap:6px;min-height:34px;flex-wrap:wrap}
.dg-card.dg-settings-popup{width:min(312px,calc(100vw - 24px));max-height:min(510px,calc(100dvh - 24px))}
.dg-card .dg-settings{display:grid;grid-template-columns:minmax(0,1fr);gap:8px;padding:8px}
.dg-card .dg-usage{border-top:1px solid var(--dg-edge);padding-top:8px;color:var(--dsw-alias-label-secondary)}
.dg-card .dg-usage-title{font-weight:500;color:var(--dsw-alias-label-primary);margin-bottom:4px}
.dg-card .dg-usage dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 8px;margin:0}
.dg-card .dg-usage dd{margin:0;text-align:end;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}
.dg-card .dg-row.dg-auto{flex-wrap:nowrap;gap:10px;cursor:pointer}
.dg-card .dg-delay{display:grid;gap:2px}
.dg-card .dg-delay-label{display:flex;justify-content:space-between;gap:8px}
.dg-card .dg-delay-value{font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.dg-card .dg-delay input{width:100%;min-width:0;height:22px;margin:0;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}
.dg-card .dg-delay input:disabled{cursor:default}
.dg-card .dg-error{color:var(--dsw-alias-state-error-primary)}
.dg-card select{display:block;width:100%;margin-top:4px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;text-overflow:ellipsis}
.dg-card option{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.dg-card progress{width:100%;height:4px;accent-color:var(--dsw-alias-state-business-primary)}
.dg-card label{min-width:0}
.dg-card select:disabled{cursor:default;color:var(--dsw-alias-label-dimmed)}
@media (hover:hover){
  .dg-card select:not(:disabled):hover{background:var(--dsw-alias-interactive-bg-hover)}
}
.dg-tools :focus-visible,.dg-card :is(.dg-ui-button,select,input):focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:1px}
`;
  function components(React) {
    const { createElement: h, useLayoutEffect, useRef, useState } = React;
    const { Button, MenuSurface, Switch } = createPrimitives(React);
    function button(label, action, content = label, extra = {}) {
      return h(Button, {
        size: "sm",
        title: label,
        "aria-label": label,
        onClick: action,
        onMouseDown: (e) => e.preventDefault(),
        ...extra
      }, content);
    }
    function Popup({ tools, anchor, close, t, kind, keyboard, children }) {
      const title = t(kind);
      const ref = useRef(null);
      const [pos, move] = useState(null);
      useLayoutEffect(() => {
        const el = ref.current;
        if (!el) return;
        const doc = el.ownerDocument, win = doc.defaultView;
        if (!win) return;
        const place = () => {
          const { width, height } = el.getBoundingClientRect();
          const { clientWidth: w, clientHeight: v } = doc.documentElement;
          const target = anchor();
          if (!target?.width || target.bottom <= 0 || target.top >= v) {
            close();
            return;
          }
          const left = Math.max(8, Math.min(w - width - 8, kind === "settings" ? target.right - width : target.left + target.width / 2 - width / 2));
          const top = Math.max(8, Math.min(v - height - 8, target.top >= height + 16 ? target.top - height - 8 : target.bottom + 8));
          move((old) => old?.left === left && old.top === top ? old : { left, top });
        };
        const outside = (e) => {
          if (e.target instanceof win.Node && !el.contains(e.target) && !tools.current?.contains(e.target)) close();
        };
        place();
        const frame = win.requestAnimationFrame(place);
        const observer = new win.ResizeObserver(place);
        observer.observe(el);
        win.addEventListener("scroll", place, true);
        win.addEventListener("resize", place);
        doc.addEventListener("pointerdown", outside, true);
        return () => {
          win.cancelAnimationFrame(frame);
          observer.disconnect();
          win.removeEventListener("scroll", place, true);
          win.removeEventListener("resize", place);
          doc.removeEventListener("pointerdown", outside, true);
        };
      }, [anchor, close, tools, kind]);
      const visible = !!pos;
      useLayoutEffect(() => {
        if (keyboard && visible) ref.current?.focus({ preventScroll: true });
      }, [keyboard, title, visible]);
      return h(MenuSurface, {
        className: `dg-card dg-${kind}-popup`,
        role: "dialog",
        tabIndex: -1,
        ref,
        "aria-label": title,
        style: pos ?? { visibility: "hidden" }
      }, h("div", {
        className: "dg-scroll",
        tabIndex: kind === "settings" ? 0 : void 0
      }, children));
    }
    function SuggestionPopup({ text, edit, next, accept, dismiss, ...props }) {
      const { t } = props;
      const { before, after } = suggestionContext(text, edit);
      const title = edit.reason && edit.reason.length <= 48 ? edit.reason : t("suggestions");
      return h(
        Popup,
        { ...props, kind: "suggestions" },
        h(
          "div",
          { className: "dg-issue", title: edit.reason || void 0 },
          h(
            "svg",
            {
              width: 20,
              height: 20,
              viewBox: "0 0 24 24",
              fill: "none",
              stroke: "currentColor",
              strokeWidth: 1.8,
              strokeLinecap: "round",
              strokeLinejoin: "round",
              "aria-hidden": true
            },
            h("path", { d: "M10 20H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v6M8 15l3.5-9 3.5 9M9 12h5M14 19l2.5 2.5 5-5" })
          ),
          h("bdi", null, title)
        ),
        h(
          "div",
          { className: "dg-preview", dir: "auto" },
          before,
          h("del", null, edit.original),
          edit.replacement && " ",
          edit.replacement && h("ins", null, edit.replacement),
          after
        ),
        edit.explanation && h("div", { className: "dg-explanation", dir: "auto" }, edit.explanation),
        h(
          "div",
          { className: "dg-decisions" },
          next,
          button(t("dismiss"), dismiss),
          button(t("accept"), accept, void 0, {
            variant: "primary",
            "aria-label": `${t("accept")}: ${edit.original} \u2192 ${edit.replacement || t("remove")}`
          })
        )
      );
    }
    function RewriteBanner({ edit, groups, occurrence, selected, count, decide, t }) {
      const parts = React.useMemo(() => rewriteParts(edit), [edit]);
      const preview = useRef(null), refocus = useRef(false);
      const apply = (event) => {
        refocus.current = event.detail === 0 && count > 1;
        decide("accept");
      };
      useLayoutEffect(() => {
        if (refocus.current) preview.current?.focus({ preventScroll: true });
        refocus.current = false;
      }, [edit]);
      const target = occurrence && `${t("occurrence")} ${occurrence}`;
      const label = (action) => target ? `${action} \u2014 ${target}` : action;
      const multiple = count > 1;
      const progress = `${selected + 1}/${count}`;
      return h(
        "div",
        { className: "dg-rewrite-row" },
        h(
          "div",
          { className: "dg-rewrite-card" },
          h(
            "span",
            { className: "dg-rewrite-status", role: "status", "aria-atomic": true },
            `${t("rewrite")} ${progress}: ${edit.replacement}`
          ),
          button(
            `${label(t("applyRewrite"))}: ${edit.replacement}`,
            apply,
            h(
              "span",
              { key: edit.start, className: "dg-sentence", dir: "auto" },
              parts.map(({ text, changed }, i) => changed ? h("strong", { key: i }, text) : text)
            ),
            { ref: preview, className: "dg-rewrite", title: label(t("applyRewrite")) }
          ),
          groups.length > 0 && h(
            "div",
            {
              key: edit.start,
              className: "dg-feedback",
              tabIndex: 0,
              role: "region",
              "aria-label": t("whyRewrite")
            },
            groups.map(({ category, notes }) => h(
              "div",
              { key: category, className: `dg-feedback-group dg-feedback-${category}` },
              h("span", { className: "dg-feedback-label" }, t(category)),
              h("bdi", null, notes[0]),
              notes.slice(1).map((note) => h("div", { key: note, dir: "auto" }, note))
            ))
          ),
          h(
            "div",
            { className: "dg-rewrite-actions" },
            (multiple || target) && h(
              "div",
              { className: "dg-rewrite-nav" },
              multiple && button(t("previous"), () => decide("previous")),
              multiple && h("span", null, progress),
              multiple && button(t("next"), () => decide("next")),
              target && h("span", { className: "dg-occurrence" }, target)
            ),
            h(
              "div",
              { className: "dg-rewrite-decisions" },
              multiple && button(`${t("acceptRewrites")} (${count})`, () => decide("all"), t("acceptAll")),
              button(t("dismiss"), () => decide("dismiss")),
              button(label(t("accept")), apply, t("accept"), { variant: "primary" })
            )
          )
        )
      );
    }
    function SettingsPopup({ tools, trigger, close, keyboard, review, ...settings }) {
      return h(
        Popup,
        { tools, close, keyboard, t: settings.t, kind: "settings", anchor: () => trigger.current?.getBoundingClientRect() },
        h("div", { className: "dg-settings" }, review, h(Settings, settings))
      );
    }
    function Settings({ t, store, state, usage }) {
      const { selection, models, unavailable, delayMs: pause } = state;
      const disabled = state.loading || state.canSave === false;
      const key = (m) => m ? JSON.stringify([m.provider, m.model]) : "";
      const selected = models.find((m) => key(m) === key(selection));
      const modelLabel = (m) => `${m.name || m.model} \xB7 ${m.provider}${m.name && m.name !== m.model ? ` (${m.model})` : ""}`;
      const automatic = selection?.automatic ?? false;
      const duration = `${pause / 1e3} ${t("seconds")}`;
      const effort = selection?.reasoningEffort ?? "";
      const efforts = state.reasoning?.efforts ?? [];
      const missingEffort = !!effort && !efforts.some((e) => e.id === effort);
      const defaultEffort = efforts.find((e) => e.id === state.reasoning?.defaultEffort);
      const defaultLabel = defaultEffort ? `${t("modelDefault")} (${effortLabel(t, defaultEffort)})` : t("modelDefault");
      return h(
        React.Fragment,
        null,
        state.loading && h("progress", { "aria-label": t("loading") }),
        state.error ? h("div", { role: "alert" }, t("loadFailed")) : !models.length && !state.loading ? h("div", null, t("noModels")) : h(
          React.Fragment,
          null,
          h(
            "label",
            { className: "dg-row dg-auto" },
            t("automatic"),
            h(Switch, {
              checked: automatic,
              label: t("automatic"),
              disabled: disabled || !selected,
              onChange: (next) => store.update({ automatic: next })
            })
          ),
          h(
            "label",
            { className: "dg-row dg-auto" },
            t("rewrites"),
            h(Switch, {
              checked: selection?.rewrites ?? true,
              label: t("rewrites"),
              disabled: !automatic || disabled || !selected,
              onChange: (next) => store.update({ rewrites: next })
            })
          ),
          h(
            "label",
            { className: "dg-delay" },
            h(
              "span",
              { className: "dg-delay-label" },
              t("delay"),
              h("span", { className: "dg-delay-value", "aria-hidden": true }, duration)
            ),
            h("input", {
              type: "range",
              min: delayMs.min / 1e3,
              max: delayMs.max / 1e3,
              step: delayMs.step / 1e3,
              value: pause / 1e3,
              "aria-valuetext": duration,
              disabled: !automatic || disabled || !selected,
              onChange: (e) => store.update({ delayMs: e.currentTarget.valueAsNumber * 1e3 })
            })
          ),
          unavailable && h("div", { className: "dg-error" }, t("missing")),
          h("label", null, t("model"), h(
            "select",
            {
              required: true,
              title: selected && modelLabel(selected),
              disabled,
              value: key(selected),
              onChange: (e) => {
                const model = models.find((m) => key(m) === e.currentTarget.value);
                if (model) store.update({ model });
              }
            },
            h("option", { value: "", disabled: true }, t("choose")),
            models.map((m) => h("option", { key: key(m), value: key(m) }, modelLabel(m)))
          )),
          selected && (efforts.length > 0 || !!effort) && h(
            "label",
            null,
            t("effort"),
            h(
              "select",
              {
                value: effort,
                disabled,
                onChange: (e) => store.update({ reasoningEffort: e.currentTarget.value })
              },
              h("option", { value: "" }, defaultLabel),
              missingEffort && h("option", { value: effort, disabled: true }, `${t("effortUnavailable")} (${effort})`),
              efforts.map((e) => h("option", { key: e.id, value: e.id }, effortLabel(t, e)))
            )
          ),
          missingEffort && h("div", { role: "alert", className: "dg-error" }, t("effortRecovery"))
        ),
        (state.saveFailed || state.canSave === false) && h(
          "div",
          { role: "alert", className: "dg-error" },
          t(state.saveFailed ? "saveFailed" : "readOnly")
        ),
        selected && h(
          "section",
          { className: "dg-usage", "aria-live": "polite" },
          h("div", { className: "dg-usage-title" }, t("tokenUsage")),
          usage ? h("dl", null, usageRows(usage).map(([label, value]) => h(
            React.Fragment,
            { key: label },
            h("dt", null, t(label)),
            h("dd", null, value)
          ))) : t(usage === null ? "noUsage" : "noCheck")
        )
      );
    }
    return { button, SuggestionPopup, SettingsPopup, RewriteBanner };
  }

  // src/client/settings.ts
  function checkKey(selection) {
    return selection?.automatic ? JSON.stringify([selection.provider, selection.model, selection.reasoningEffort]) : null;
  }
  var sameModel = (a, b) => a?.provider === b.provider && a.model === b.model;
  function settingsStore(ctx) {
    const lifetime = new AbortController();
    ctx.effect(() => () => lifetime.abort());
    let state = { loading: true, models: [], selection: null, delayMs: delayMs.default };
    let generation = 0;
    let queued;
    let writing;
    const listeners = /* @__PURE__ */ new Set();
    function publish(value) {
      const a = state.selection, b = value.selection;
      const unchanged = a && b && sameModel(a, b) && a.reasoningEffort === b.reasoningEffort && a.automatic === b.automatic && a.rewrites === b.rewrites;
      state = {
        ...value,
        selection: unchanged ? a : b,
        delayMs: validDelay(value.delayMs) ? value.delayMs : delayMs.default
      };
      listeners.forEach((fn) => fn());
    }
    async function call(method, data, signal = lifetime.signal) {
      signal.throwIfAborted();
      const response = await ctx.connection.rpc.call("/dsh-grammarly", method, data, signal);
      if (!response.ok || !response.value) throw Error("rpc");
      return response.value;
    }
    async function refresh({ background = false } = {}) {
      if (state.saving) return;
      const id = ++generation;
      const cached = background && state.models.length > 0;
      if (!cached) publish({ ...state, loading: true, error: false });
      try {
        const value = await call("settings", {});
        if ("error" in value || !Array.isArray(value.models)) throw Error("catalog");
        if (id === generation) publish({ ...value, saveFailed: background && state.saveFailed });
      } catch {
        if (id === generation && !cached) publish({ models: [], selection: null, error: true, delayMs: state.delayMs });
      }
    }
    async function persist(confirmed) {
      while (queued) {
        const input = queued;
        queued = void 0;
        try {
          const value = await call("save", input);
          if ("error" in value || !value.selection) throw Error("save");
          confirmed = { models: state.models, canSave: true, selection: value.selection, delayMs: value.delayMs, reasoning: value.reasoning };
        } catch (error) {
          if (queued) continue;
          writing = void 0;
          publish({ ...confirmed, loading: false, saveFailed: true });
          throw error;
        }
      }
      writing = void 0;
      publish(confirmed);
    }
    function save(input) {
      generation++;
      const previous = state;
      queued = input;
      const pending = writing ??= Promise.resolve().then(() => persist(previous));
      const { provider, model, automatic, rewrites, delayMs: delayMs2, reasoningEffort } = input;
      const reasoning = sameModel(state.selection, input) ? state.reasoning : void 0;
      publish({
        ...state,
        selection: { provider, model, automatic, rewrites, reasoningEffort },
        reasoning,
        delayMs: delayMs2,
        unavailable: false,
        loading: false,
        saving: true,
        saveFailed: false
      });
      return pending;
    }
    function update(change) {
      const target = change.model ?? state.selection;
      if (!target || state.loading || state.canSave === false) return;
      const retained = state.selection && sameModel(state.selection, target) ? state.selection.reasoningEffort : "";
      void save({
        provider: target.provider,
        model: target.model,
        reasoningEffort: change.reasoningEffort ?? retained,
        automatic: change.automatic ?? state.selection?.automatic ?? false,
        rewrites: change.rewrites ?? state.selection?.rewrites ?? true,
        delayMs: change.delayMs ?? state.delayMs
      }).catch(() => {
      });
    }
    async function check(selection, text, signal, caret) {
      if (state.saving || state.saveFailed || !selection?.automatic || !selection.provider || !selection.model || selection !== state.selection) {
        return { error: "configure" };
      }
      const { provider, model, reasoningEffort } = selection;
      return call("check", { provider, model, reasoningEffort, text, automatic: true, caret }, signal);
    }
    return {
      check,
      refresh,
      save,
      update,
      get: () => state,
      pendingSave: () => writing,
      subscribe(fn) {
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      }
    };
  }

  // src/client/status.ts
  function reviewResult(next, applied) {
    const dismissed = !applied || next.dismissed;
    if (next.edits.length || next.rewrites?.length) return { ...next, dismissed };
    return { message: dismissed ? "done" : "accepted" };
  }
  function iconStatus(busy, config, report) {
    if (busy) return { state: "running", message: "checking" };
    if (config.saveFailed) return { state: "error", message: "saveFailed" };
    if (config.error) return { state: "error", message: "loadFailed" };
    if (config.unavailable) return { state: "error", message: "missing" };
    if (!report) return { state: "idle" };
    if (report.message === "done") return { state: "idle", message: "done" };
    if (report.edits?.length) return { state: "error", message: "issues" };
    if (!report.message) return { state: "idle" };
    const passed = report.message === "clean" || report.message === "accepted";
    return { state: passed ? "passed" : "error", message: report.message };
  }

  // src/client/index.ts
  window.__ModuleLoader__.load({
    id: "dsh-grammarly",
    factory(require2) {
      const React = require2("react");
      const { createElement: h, useState, useRef, useLayoutEffect } = React;
      const { SuggestionPopup, SettingsPopup, RewriteBanner, button } = components(React);
      const ns = "dshGrammarly";
      let counter = 0;
      return {
        inject: ["slots", "locale", "connection"],
        apply(ctx) {
          ctx.effect(() => ctx.locale.register(ns, labels));
          const store = settingsStore(ctx);
          const previews = rewritePreviews();
          const mounted = /* @__PURE__ */ new Map();
          const docks = /* @__PURE__ */ new Set();
          const inspector = ctx.get("cordisInspect");
          if (inspector) ctx.effect(() => inspector.register({
            manifest: { id: "GrammarProbe", description: "Read-only grammar integration status", methods: [{
              name: "capabilities",
              description: "Check setup and integration without reading draft content.",
              inputSchema: { type: "object", properties: {}, additionalProperties: false },
              outputSchema: { description: "Capability flags only." }
            }] },
            async query(_method, _input, { sessionId }) {
              const state = store.get();
              const root = composer(ctx, sessionId)?.editor.getRootElement();
              return {
                controlMounted: mounted.has(sessionId),
                editor: !!root?.isConnected,
                rewriteDockMounted: docks.has(sessionId),
                supportsRewrites: typeof state.selection?.rewrites === "boolean",
                rewritesEnabled: !!state.selection?.rewrites,
                supportsRewriteFeedback: true,
                supportsMultipleRewrites: true,
                effortSettingLoaded: typeof state.selection?.reasoningEffort === "string",
                supportsThinkingEffort: !!state.reasoning?.efforts.length,
                highlights: !!root?.ownerDocument.defaultView?.CSS?.highlights,
                loading: !!state.loading,
                settingsLoaded: !state.loading && !state.error,
                modelsAvailable: !!state.models.length,
                supportsSaveStatus: typeof state.canSave === "boolean",
                canSave: !!state.canSave,
                configured: !!state.selection,
                automatic: !!state.selection?.automatic
              };
            }
          }));
          function Grammar({ sessionId, inputActions, useInput, useDocumentPortal, t }) {
            const Portal = useDocumentPortal();
            const rev = useInput((input) => input.draftRev);
            const plain = useInput((input) => input.phase === "plain");
            const config = React.useSyncExternalStore(store.subscribe, store.get);
            const model = config.selection;
            const route = checkKey(model);
            const [name] = useState(() => `dsh-grammar-${++counter}`);
            const [open, setOpen] = useState(null);
            const [report, setReport] = useState(null);
            const [lastCheck, setLastCheck] = useState(null);
            const [busy, setBusy] = useState(false);
            const tools = useRef(null), ranges = useRef([]), keyboard = useRef(false);
            const settingsButton = useRef(null);
            const typed = useRef(false), pending = useRef(null), timer = useRef(void 0);
            const current = report && report.rev === rev && plain && report.route === route ? report : null;
            const hit = open === "settings" ? null : open;
            const active = hit?.index ?? -1;
            const edit = current?.edits?.[active];
            const getEditor = () => composer(ctx, sessionId).editor;
            const close = () => {
              setOpen(null);
              if (keyboard.current) settingsButton.current?.focus({ preventScroll: true });
              keyboard.current = false;
            };
            function notify(message2) {
              setReport({ rev, route, message: message2 });
            }
            async function checkAutomatically() {
              const { selection, saving, saveFailed } = store.get();
              if (!selection?.automatic || checkKey(selection) !== route || saving || saveFailed) return;
              const controller = new AbortController();
              pending.current = controller;
              const { signal } = controller;
              let started = false;
              try {
                const editor = getEditor();
                const span = inputActions.captureInsertion();
                if (!plain || editor.isComposing() || !editor.getRootElement()?.isConnected || span.draftRev !== rev) return;
                const { text } = snapshot(editor);
                const issue = draftIssue(text);
                if (issue) {
                  if (issue !== "empty") notify(issue);
                  return;
                }
                setBusy(true);
                setReport(null);
                started = true;
                const value = await store.check(selection, text, signal, span.end);
                if (signal.aborted || inputActions.captureInsertion().draftRev !== rev) return;
                if (value.error !== "configure") setLastCheck({ provider: selection.provider, model: selection.model, usage: value.usage });
                if (value.error === "configure") {
                  notify("failed");
                  void store.refresh();
                } else if (value.error) notify(value.error);
                else if (!value.edits.length && !value.rewrites?.length) notify("clean");
                else setReport({
                  text,
                  rev,
                  route,
                  edits: value.edits,
                  rewrites: value.rewrites ?? [],
                  selected: 0,
                  message: value.edits.length ? void 0 : "clean"
                });
              } catch {
                if (!signal.aborted) notify(started ? "failed" : "editor");
              } finally {
                if (pending.current === controller) {
                  pending.current = null;
                  setBusy(false);
                }
              }
            }
            useLayoutEffect(() => {
              if (!store.get().loading && !store.get().selection && store.get().error) void store.refresh();
              mounted.set(sessionId, name);
              return () => {
                if (mounted.get(sessionId) === name) mounted.delete(sessionId);
              };
            }, [sessionId, name]);
            useLayoutEffect(() => {
              let reset;
              function gesture(e) {
                if (!isEditGesture(e)) return;
                typed.current = true;
                clearTimeout(reset);
                reset = window.setTimeout(() => {
                  typed.current = false;
                }, 0);
              }
              try {
                const detach = getEditor().registerRootListener((root, previous) => {
                  for (const event of editEvents) {
                    previous?.removeEventListener(event, gesture, true);
                    root?.addEventListener(event, gesture, true);
                  }
                });
                return () => {
                  detach();
                  clearTimeout(reset);
                  typed.current = false;
                };
              } catch {
                notify("editor");
              }
            }, [route]);
            useLayoutEffect(() => {
              const changed = typed.current;
              typed.current = false;
              setBusy(false);
              if (!current) setReport(null);
              if (changed || hit) {
                keyboard.current = false;
                setOpen(null);
              }
              if (changed && !current && plain && route) {
                const id = window.setTimeout(async () => {
                  const saving = store.pendingSave();
                  if (saving) {
                    try {
                      await saving;
                    } catch {
                      return;
                    }
                    if (timer.current !== id || checkKey(store.get().selection) !== route || store.get().delayMs !== config.delayMs) return;
                  }
                  const doc = tools.current?.ownerDocument;
                  if (!doc?.hasFocus() || doc.hidden) return;
                  try {
                    if (getEditor().getRootElement()?.contains(doc.activeElement)) void checkAutomatically();
                  } catch {
                    notify("editor");
                  }
                }, config.delayMs);
                timer.current = id;
              }
              return () => {
                clearTimeout(timer.current);
                timer.current = void 0;
                pending.current?.abort();
                pending.current = null;
              };
            }, [rev, plain, route, config.delayMs]);
            useLayoutEffect(() => {
              ranges.current = [];
              if (!current?.edits?.length) return;
              let root = null, registry;
              const clear = () => {
                registry?.delete(name);
                root?.removeEventListener("click", clicked);
                ranges.current = [];
              };
              function clicked(e) {
                if (!root?.ownerDocument.getSelection()?.isCollapsed) return;
                const word = wordAt(ranges.current.map((range) => range.getClientRects()), e.clientX, e.clientY);
                if (word) {
                  keyboard.current = false;
                  setOpen(word);
                }
              }
              try {
                const editor = getEditor(), projection = snapshot(editor);
                if (projection.text !== current.text) return;
                root = editor.getRootElement();
                const win = root?.ownerDocument.defaultView;
                if (!root || !win) return;
                registry = win.CSS.highlights;
                ranges.current = rangesFor(root, projection, current.edits);
                registry.set(name, new win.Highlight(...ranges.current));
                root.addEventListener("click", clicked);
                return clear;
              } catch {
                clear();
              }
            }, [current]);
            useLayoutEffect(() => {
              const range = ranges.current[active];
              const win = range?.startContainer.ownerDocument?.defaultView;
              if (!win) return;
              win.CSS.highlights.set(`${name}-active`, new win.Highlight(range));
              const scrolled = (event) => {
                if (event.target instanceof win.Element && event.target.contains(range.startContainer)) setOpen(null);
              };
              win.addEventListener("scroll", scrolled, true);
              return () => {
                win.removeEventListener("scroll", scrolled, true);
                win.CSS.highlights.delete(`${name}-active`);
              };
            }, [current, active]);
            function resolve(edit2, action) {
              if (!current?.edits) return;
              close();
              if (action === "dismiss") {
                const next2 = dismissSuggestion(current, edit2);
                setReport(next2.edits.length < current.edits.length ? { ...reviewResult(next2, false), rev, route } : next2);
                return;
              }
              const result = applySuggestions(current, action === "all" ? current.rewrites : [edit2], inputActions, () => {
                const editor = getEditor();
                return editor.isComposing() ? void 0 : snapshot(editor).text;
              });
              if (result.error) {
                notify(result.error);
                if (mounted.has(sessionId)) composer(ctx, sessionId).notify("error", t(result.error));
                return;
              }
              const { next } = result;
              if (!next.edits.length && !next.dismissed) next.message = "clean";
              setReport({ ...reviewResult(next, true), rev: next.rev, route });
            }
            useLayoutEffect(() => {
              if (!current?.edits || !model?.rewrites || config.saveFailed) return;
              const { rewrites, selected } = current;
              const rewrite = rewrites[selected];
              if (!rewrite) return;
              return previews.show(sessionId, {
                rev,
                edit: rewrite,
                selected,
                count: rewrites.length,
                groups: rewriteFeedback(rewrite, current.edits),
                occurrence: rewriteOccurrence(current.text, rewrite),
                decide(action) {
                  if (action === "previous" || action === "next") {
                    setReport({ ...current, selected: navigate(selected, rewrites.length, action) });
                  } else resolve(rewrite, action);
                }
              });
            }, [sessionId, current, model, rev, config.saveFailed]);
            function toggleSettings(e) {
              if (open === "settings") {
                close();
                return;
              }
              keyboard.current = e.detail === 0;
              clearTimeout(timer.current);
              timer.current = void 0;
              setOpen("settings");
              if (!config.loading) void store.refresh({ background: true });
            }
            const { state, message } = iconStatus(busy, config, current);
            const icon = h(
              React.Fragment,
              null,
              h("img", { src: icon_default, alt: "", width: 20, height: 20, draggable: false }),
              (state === "passed" || state === "error") && h("svg", {
                className: `dg-badge dg-badge-${state}`,
                width: 12,
                height: 12,
                viewBox: "0 0 12 12",
                "aria-hidden": true
              }, h("path", {
                d: state === "passed" ? "M2.9 6.1 5 8.2 9.2 3.8" : "M6 2.7v3.8M6 9v.1",
                fill: "none",
                stroke: "currentColor",
                strokeWidth: 1.8,
                strokeLinecap: "round",
                strokeLinejoin: "round"
              }))
            );
            const settingsLabel = message ? `${t("settings")} \u2014 ${t(message)}` : t("settings");
            const usage = lastCheck && lastCheck.provider === model?.provider && lastCheck.model === model.model ? lastCheck.usage ?? null : void 0;
            const count = current?.edits?.length ?? 0;
            function review(index) {
              keyboard.current = true;
              setOpen({ index });
            }
            const popup = open === "settings" ? h(SettingsPopup, {
              tools,
              trigger: settingsButton,
              close,
              t,
              keyboard: keyboard.current,
              state: config,
              store,
              usage,
              review: count > 0 && button(`${t("review")} (${count})`, () => review(0))
            }) : hit && edit && current?.edits && h(SuggestionPopup, {
              key: active,
              tools,
              close,
              t,
              keyboard: keyboard.current,
              anchor: () => hit.fragment === void 0 ? settingsButton.current?.getBoundingClientRect() : ranges.current[hit.index]?.getClientRects()[hit.fragment],
              next: hit.fragment === void 0 && count > 1 && button(`${t("next")} (${active + 1}/${count})`, () => review((active + 1) % count)),
              text: current.text,
              edit,
              accept: () => resolve(edit, "accept"),
              dismiss: () => resolve(edit, "dismiss")
            });
            return h(
              React.Fragment,
              null,
              h("style", null, css2 + `::highlight(${name}){text-decoration:underline wavy var(--dsw-alias-state-error-primary)}
              ::highlight(${name}-active){background-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,transparent);text-decoration:underline wavy var(--dsw-alias-state-error-primary)}`),
              h(
                "div",
                { className: "dg-tools", ref: tools },
                button(settingsLabel, toggleSettings, icon, {
                  ref: settingsButton,
                  "aria-haspopup": "dialog",
                  "aria-expanded": open === "settings" || !!hit && hit.fragment === void 0,
                  "aria-busy": state === "running"
                })
              ),
              popup && h(Portal, { onKeyDownCapture: (e) => {
                if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
                const target = e.target;
                if (target?.tagName === "SELECT" && (!CSS.supports("selector(:open)") || target.matches(":open"))) return;
                e.preventDefault();
                e.stopPropagation();
                close();
              } }, popup)
            );
          }
          function RewriteDock({ sessionId, useInput, t }) {
            useLayoutEffect(() => {
              docks.add(sessionId);
              return () => {
                docks.delete(sessionId);
              };
            }, [sessionId]);
            const preview = React.useSyncExternalStore(previews.subscribe, () => previews.get(sessionId));
            const rev = useInput((input) => input.phase === "plain" ? input.draftRev : null);
            if (!preview || preview.rev !== rev) return null;
            return h(RewriteBanner, { ...preview, key: sessionId, t, decide: (action) => {
              if (previews.get(sessionId) === preview) preview.decide(action);
            } });
          }
          const dock = "conversation.input.dock";
          ctx.slots.inject(dock, () => ctx.slots.register({ name: dock, id: "dsh-grammarly.rewrite", order: 30, locale: ns }, RewriteDock));
          const slot = "conversation.input.right";
          ctx.slots.inject(slot, () => ctx.slots.register(
            { name: slot, id: "dsh-grammarly", order: 30, locale: ns },
            (props) => h(Grammar, { ...props, key: props.sessionId })
          ));
          void store.refresh();
        }
      };
    }
  });
})();
/*! MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE. */
/*! MIT License

Copyright (c) Luke Edwards <luke.edwards05@gmail.com> (lukeed.com)

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE. */
