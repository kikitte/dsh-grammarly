import type { MouseEvent as ButtonEvent } from 'react';
import iconUrl from '../../icon.svg';
import { afterEdit, composer, draftIssue, editEvents, isEditGesture, rangesFor, snapshot, wordAt, type WordHit } from './editor.ts';
import { labels, type Label } from './locale.ts';
import { components, css } from './popup.ts';
import { rewriteFeedback, rewritePreviews } from './rewrite.ts';
import { checkKey, settingsStore } from './settings.ts';
import { iconStatus, reviewResult } from './status.ts';
import type { CheckUsage, Edit, ModelId, Replacement, Rewrite } from '../protocol.ts';
import type { ComposerProps } from './web.ts';

interface ReportBase { rev: number; route: string | null }
interface Suggestions extends ReportBase { text: string; edits: Edit[]; rewrite?: Rewrite; message?: 'clean'; dismissed?: boolean }
type Report = Suggestions | (ReportBase & { message: Label; edits?: never });
type ReviewHit = WordHit | { index: number; fragment?: undefined };

window.__ModuleLoader__.load({
  id: 'dsh-grammarly',
  factory(require) {
    const React = require('react');
    const { createElement: h, useState, useRef, useLayoutEffect } = React;
    const { SuggestionPopup, SettingsPopup, RewriteBanner, button } = components(React);
    const ns = 'dshGrammarly';
    let counter = 0;
    return {
      inject: ['slots', 'locale', 'connection'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(ns, labels));
        const store = settingsStore(ctx);
        const previews = rewritePreviews();
        const mounted = new Map<string, string>();
        const docks = new Set<string>();
        const inspector = ctx.get('cordisInspect');
        if (inspector) ctx.effect(() => inspector.register({
          manifest: { id: 'GrammarProbe', description: 'Read-only grammar integration status', methods: [{
            name: 'capabilities', description: 'Check setup and integration without reading draft content.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            outputSchema: { description: 'Capability flags only.' },
          }] },
          async query(_method, _input, { sessionId }) {
            const state = store.get();
            const root = composer(ctx, sessionId)?.editor.getRootElement();
            return { controlMounted: mounted.has(sessionId), editor: !!root?.isConnected,
              rewriteDockMounted: docks.has(sessionId), supportsRewrites: typeof state.selection?.rewrites === 'boolean',
              rewritesEnabled: !!state.selection?.rewrites, supportsRewriteFeedback: true,
              effortSettingLoaded: typeof state.selection?.reasoningEffort === 'string',
              supportsThinkingEffort: !!state.reasoning?.efforts.length,
              highlights: !!root?.ownerDocument.defaultView?.CSS?.highlights,
              loading: !!state.loading, settingsLoaded: !state.loading && !state.error, modelsAvailable: !!state.models.length,
              supportsSaveStatus: typeof state.canSave === 'boolean', canSave: !!state.canSave,
              configured: !!state.selection, automatic: !!state.selection?.automatic };
          },
        }));

        function Grammar({ sessionId, inputActions, useInput, useDocumentPortal, t }: ComposerProps) {
          const Portal = useDocumentPortal();
          const rev = useInput(input => input.draftRev);
          const plain = useInput(input => input.phase === 'plain');
          const config = React.useSyncExternalStore(store.subscribe, store.get);
          const model = config.selection;
          const route = checkKey(model);
          const [name] = useState(() => `dsh-grammar-${++counter}`);
          const [open, setOpen] = useState<ReviewHit | 'settings' | null>(null);
          const [report, setReport] = useState<Report | null>(null);
          const [lastCheck, setLastCheck] = useState<(ModelId & { usage?: CheckUsage }) | null>(null);
          const [busy, setBusy] = useState(false);
          const tools = useRef<HTMLDivElement>(null), ranges = useRef<Range[]>([]), keyboard = useRef(false);
          const settingsButton = useRef<HTMLButtonElement>(null);
          const typed = useRef(false), pending = useRef<AbortController | null>(null), timer = useRef<number | undefined>(undefined);
          const current = report && report.rev === rev && plain && report.route === route ? report : null;
          const hit = open === 'settings' ? null : open;
          const active = hit?.index ?? -1;
          const edit = current?.edits?.[active];
          const getEditor = () => composer(ctx, sessionId).editor;
          const close = () => {
            setOpen(null);
            if (keyboard.current) settingsButton.current?.focus({ preventScroll: true });
            keyboard.current = false;
          };
          function notify(message: Label) {
            setReport({ rev, route, message });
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
              if (issue) { if (issue !== 'empty') notify(issue); return; }
              setBusy(true);
              setReport(null);
              started = true;
              const value = await store.check(selection, text, signal, span.end);
              if (signal.aborted || inputActions.captureInsertion().draftRev !== rev) return;
              if (value.error !== 'configure') setLastCheck({ provider: selection.provider, model: selection.model, usage: value.usage });
              if (value.error === 'configure') {
                notify('failed');
                void store.refresh();
              } else if (value.error) notify(value.error);
              else if (!value.edits.length && !value.rewrite) notify('clean');
              else setReport({ text, rev, route, edits: value.edits, rewrite: value.rewrite,
                message: value.edits.length ? undefined : 'clean' });
            } catch {
              if (!signal.aborted) notify(started ? 'failed' : 'editor');
            } finally {
              if (pending.current === controller) { pending.current = null; setBusy(false); }
            }
          }

          useLayoutEffect(() => {
            if (!store.get().loading && !store.get().selection && store.get().error) void store.refresh();
            mounted.set(sessionId, name);
            return () => { if (mounted.get(sessionId) === name) mounted.delete(sessionId); };
          }, [sessionId, name]);

          // Require an actual editing gesture as well as a revision change:
          // restoring a saved draft may also increment draftRev after mount.
          useLayoutEffect(() => {
            let reset: number | undefined;
            function gesture(e: Event) {
              if (!isEditGesture(e)) return;
              typed.current = true;
              clearTimeout(reset);
              reset = window.setTimeout(() => { typed.current = false; }, 0);
            }
            try {
              const detach = getEditor().registerRootListener((root, previous) => {
                for (const event of editEvents) {
                  previous?.removeEventListener(event, gesture, true);
                  root?.addEventListener(event, gesture, true);
                }
              });
              return () => { detach(); clearTimeout(reset); typed.current = false; };
            } catch { notify('editor'); }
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
                // A short typing pause may finish before the settings write.
                // Wait only for that edit, never start a check just for saving.
                const saving = store.pendingSave();
                if (saving) {
                  try { await saving; } catch { return; }
                  if (timer.current !== id || checkKey(store.get().selection) !== route || store.get().delayMs !== config.delayMs) return;
                }
                const doc = tools.current?.ownerDocument;
                if (!doc?.hasFocus() || doc.hidden) return;
                try {
                  if (getEditor().getRootElement()?.contains(doc.activeElement)) void checkAutomatically();
                } catch { notify('editor'); }
              }, config.delayMs);
              timer.current = id;
            }
            return () => {
              clearTimeout(timer.current);
              timer.current = undefined;
              pending.current?.abort();
              pending.current = null;
            };
          }, [rev, plain, route, config.delayMs]);

          useLayoutEffect(() => {
            ranges.current = [];
            if (!current?.edits?.length) return;
            let root: HTMLElement | null = null, registry: HighlightRegistry | undefined;
            const clear = () => {
              registry?.delete(name);
              root?.removeEventListener('click', clicked);
              ranges.current = [];
            };
            function clicked(e: MouseEvent) {
              if (!root?.ownerDocument.getSelection()?.isCollapsed) return;
              const word = wordAt(ranges.current.map(range => range.getClientRects()), e.clientX, e.clientY);
              if (word) { keyboard.current = false; setOpen(word); }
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
              root.addEventListener('click', clicked);
              return clear;
            } catch { clear(); }
          }, [current]);

          // Keep the base ranges mounted while the popup measures the clicked word.
          useLayoutEffect(() => {
            const range = ranges.current[active];
            const win = range?.startContainer.ownerDocument?.defaultView;
            if (!win) return;
            win.CSS.highlights.set(`${name}-active`, new win.Highlight(range));
            // A scrollable draft can clip the word even while its rectangle
            // remains inside the window. Don't leave a detached correction.
            const scrolled = (event: Event) => {
              if (event.target instanceof win.Element && event.target.contains(range.startContainer)) setOpen(null);
            };
            win.addEventListener('scroll', scrolled, true);
            return () => {
              win.removeEventListener('scroll', scrolled, true);
              win.CSS.highlights.delete(`${name}-active`);
            };
          }, [current, active]);

          function resolve(edit: Replacement, apply: boolean) {
            if (!current?.edits) return;
            close();
            let next: Suggestions;
            if (!apply) {
              const rewrite = current.rewrite;
              // Declining a sentence rewrite doesn't decline its individual corrections.
              if (edit === rewrite) { setReport({ ...current, rewrite: undefined }); return; }
              next = { ...current, edits: current.edits.filter(e => e !== edit),
                rewrite: rewrite && edit.start < rewrite.end && edit.end > rewrite.start ? undefined : rewrite };
            } else {
              try {
                const editor = getEditor();
                if (editor.isComposing() || snapshot(editor).text !== current.text ||
                    current.text.slice(edit.start, edit.end) !== edit.original ||
                    !inputActions.insertText(edit.replacement, { start: edit.start, end: edit.end, draftRev: rev })) {
                  notify('stale');
                  composer(ctx, sessionId).notify('error', t('stale'));
                  return;
                }
                next = afterEdit(current, edit, inputActions.captureInsertion().draftRev);
                if (snapshot(editor).text !== next.text) { setReport(null); return; }
              } catch {
                notify('editor');
                if (mounted.has(sessionId)) composer(ctx, sessionId).notify('error', t('editor'));
                return;
              }
            }
            setReport({ ...reviewResult(next, apply), rev: next.rev, route });
          }

          useLayoutEffect(() => {
            if (!current?.edits || !current.rewrite || !model?.rewrites || config.saveFailed) return;
            const rewrite = current.rewrite;
            return previews.show(sessionId, { rev, edit: rewrite, groups: rewriteFeedback(rewrite, current.edits),
              decide: apply => resolve(rewrite, apply) });
          }, [sessionId, current, model, rev, config.saveFailed]);

          function toggleSettings(e: ButtonEvent<HTMLButtonElement>) {
            if (open === 'settings') { close(); return; }
            keyboard.current = e.detail === 0;
            clearTimeout(timer.current);
            timer.current = undefined;
            setOpen('settings');
            if (!config.loading) void store.refresh({ background: true });
          }
          const { state, message } = iconStatus(busy, config, current);
          const icon = h(React.Fragment, null,
            h('img', { src: iconUrl, alt: '', width: 20, height: 20, draggable: false }),
            (state === 'passed' || state === 'error') && h('svg', {
              className: `dg-badge dg-badge-${state}`, width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': true,
            }, h('path', { d: state === 'passed' ? 'M2.9 6.1 5 8.2 9.2 3.8' : 'M6 2.7v3.8M6 9v.1',
              fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' })));
          const settingsLabel = message ? `${t('settings')} — ${t(message)}` : t('settings');
          const usage = lastCheck && lastCheck.provider === model?.provider && lastCheck.model === model.model
            ? lastCheck.usage ?? null : undefined;
          // Reviews opened from settings stay anchored to the A, even if the
          // word is offscreen or the browser doesn't support highlights.
          const count = current?.edits?.length ?? 0;
          function review(index: number) {
            keyboard.current = true;
            setOpen({ index });
          }
          const popup = open === 'settings'
            ? h(SettingsPopup, { tools, trigger: settingsButton, close, t, keyboard: keyboard.current, state: config, store, usage,
                review: count > 0 && button(`${t('review')} (${count})`, () => review(0)) })
            : hit && edit && current?.edits && h(SuggestionPopup, { key: active, tools, close, t, keyboard: keyboard.current,
                anchor: () => hit.fragment === undefined ? settingsButton.current?.getBoundingClientRect()
                  : ranges.current[hit.index]?.getClientRects()[hit.fragment],
                next: hit.fragment === undefined && count > 1 && button(`${t('next')} (${active + 1}/${count})`, () => review((active + 1) % count)),
                text: current.text, edit, accept: () => resolve(edit, true), dismiss: () => resolve(edit, false) });

          return h(React.Fragment, null,
            h('style', null, css + `::highlight(${name}){text-decoration:underline wavy var(--dsw-alias-state-error-primary)}
              ::highlight(${name}-active){background-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 18%,transparent);text-decoration:underline wavy var(--dsw-alias-state-error-primary)}`),
            h('div', { className: 'dg-tools', ref: tools },
              button(settingsLabel, toggleSettings, icon, {
                ref: settingsButton, 'aria-haspopup': 'dialog', 'aria-expanded': open === 'settings' || (!!hit && hit.fragment === undefined), 'aria-busy': state === 'running' })),
            popup && h(Portal, { onKeyDownCapture: e => {
              if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
              // Let the native picker consume Escape first, not the closed select.
              const target = e.target as Element | null;
              if (target?.tagName === 'SELECT' && (!CSS.supports('selector(:open)') || target.matches(':open'))) return;
              e.preventDefault(); e.stopPropagation(); close();
            } }, popup));
        }
        function RewriteDock({ sessionId, useInput, t }: ComposerProps) {
          useLayoutEffect(() => {
            docks.add(sessionId);
            return () => { docks.delete(sessionId); };
          }, [sessionId]);
          const preview = React.useSyncExternalStore(previews.subscribe, () => previews.get(sessionId));
          const rev = useInput(input => input.phase === 'plain' ? input.draftRev : null);
          if (!preview || preview.rev !== rev) return null;
          return h(RewriteBanner, { key: JSON.stringify([sessionId, rev]), edit: preview.edit, groups: preview.groups, t, decide: apply => {
            if (previews.get(sessionId) === preview) preview.decide(apply);
          } });
        }
        const dock = 'conversation.input.dock';
        ctx.slots.inject(dock, () => ctx.slots.register({ name: dock, id: 'dsh-grammarly.rewrite', order: 30, locale: ns }, RewriteDock));
        const slot = 'conversation.input.right';
        ctx.slots.inject(slot, () => ctx.slots.register({ name: slot, id: 'dsh-grammarly', order: 30, locale: ns },
          props => h(Grammar, { ...props, key: props.sessionId })));
        void store.refresh();
      },
    };
  },
});
