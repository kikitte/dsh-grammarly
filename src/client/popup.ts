import type { ButtonHTMLAttributes, ChangeEvent, MouseEventHandler, ReactNode, RefAttributes, RefObject } from 'react';
import { effortLabel, type Translate } from './locale.ts';
import { delayMs, type CheckUsage, type Edit, type Model, type ModelId } from '../protocol.ts';
import { suggestionContext } from './editor.ts';
import { rewriteParts, type Preview } from './rewrite.ts';
import { usageRows } from './usage.ts';
import type { SettingsState, SettingsStore } from './settings.ts';
import { createPrimitives, primitiveCss } from './primitives.generated.tsx';

interface PopupProps {
  tools: RefObject<HTMLDivElement | null>;
  anchor(): DOMRect | undefined;
  close(): void;
  t: Translate;
  keyboard: boolean;
  children?: ReactNode;
}
interface SettingsProps {
  t: Translate;
  store: SettingsStore;
  state: SettingsState;
  usage?: CheckUsage | null;
}

export const css = primitiveCss + `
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

export function components(React: typeof import('react')) {
  const { createElement: h, useLayoutEffect, useRef, useState } = React;
  const { Button, MenuSurface, Switch } = createPrimitives(React);
  function button(label: string, action: MouseEventHandler<HTMLButtonElement>, content: ReactNode = label,
      extra: ButtonHTMLAttributes<HTMLButtonElement> & RefAttributes<HTMLButtonElement> & { variant?: 'primary' } = {}) {
    return h(Button, { size: 'sm', title: label, 'aria-label': label, onClick: action,
      onMouseDown: e => e.preventDefault(), ...extra }, content);
  }

  function Popup({ tools, anchor, close, t, kind, keyboard, children }: PopupProps & { kind: 'suggestions' | 'settings' }) {
    const title = t(kind);
    const ref = useRef<HTMLDivElement>(null);
    const [pos, move] = useState<{ left: number; top: number } | null>(null);
    useLayoutEffect(() => {
      const el = ref.current;
      if (!el) return;
      const doc = el.ownerDocument, win = doc.defaultView;
      if (!win) return;
      const place = () => {
        const { width, height } = el.getBoundingClientRect();
        const { clientWidth: w, clientHeight: v } = doc.documentElement;
        const target = anchor();
        if (!target?.width || target.bottom <= 0 || target.top >= v) { close(); return; }
        const left = Math.max(8, Math.min(w - width - 8, kind === 'settings' ? target.right - width : target.left + target.width / 2 - width / 2));
        const top = Math.max(8, Math.min(v - height - 8, target.top >= height + 16 ? target.top - height - 8 : target.bottom + 8));
        move(old => old?.left === left && old.top === top ? old : { left, top });
      };
      const outside = (e: PointerEvent) => {
        if (e.target instanceof win.Node && !el.contains(e.target) && !tools.current?.contains(e.target)) close();
      };
      place();
      const frame = win.requestAnimationFrame(place);
      const observer = new win.ResizeObserver(place);
      observer.observe(el);
      win.addEventListener('scroll', place, true);
      win.addEventListener('resize', place);
      doc.addEventListener('pointerdown', outside, true);
      return () => {
        win.cancelAnimationFrame(frame);
        observer.disconnect();
        win.removeEventListener('scroll', place, true);
        win.removeEventListener('resize', place);
        doc.removeEventListener('pointerdown', outside, true);
      };
    }, [anchor, close, tools, kind]);
    const visible = !!pos;
    useLayoutEffect(() => { if (keyboard && visible) ref.current?.focus({ preventScroll: true }); }, [keyboard, title, visible]);
    return h(MenuSurface, { className: `dg-card dg-${kind}-popup`, role: 'dialog', tabIndex: -1, ref, 'aria-label': title,
      style: pos ?? { visibility: 'hidden' } }, h('div', { className: 'dg-scroll',
        tabIndex: kind === 'settings' ? 0 : undefined }, children));
  }

  function SuggestionPopup({ text, edit, next, accept, dismiss, ...props }: PopupProps & {
    text: string; edit: Edit; next: ReactNode; accept(): void; dismiss(): void;
  }) {
    const { t } = props;
    const { before, after } = suggestionContext(text, edit);
    const title = edit.reason && edit.reason.length <= 48 ? edit.reason : t('suggestions');
    return h(Popup, { ...props, kind: 'suggestions' },
      h('div', { className: 'dg-issue', title: edit.reason || undefined },
        h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
          strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
          h('path', { d: 'M10 20H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4v6M8 15l3.5-9 3.5 9M9 12h5M14 19l2.5 2.5 5-5' })),
        h('bdi', null, title)),
      h('div', { className: 'dg-preview', dir: 'auto' }, before,
        h('del', null, edit.original), edit.replacement && ' ', edit.replacement && h('ins', null, edit.replacement), after),
      edit.explanation && h('div', { className: 'dg-explanation', dir: 'auto' }, edit.explanation),
      h('div', { className: 'dg-decisions' },
        next,
        button(t('dismiss'), dismiss),
        button(t('accept'), accept, undefined, { variant: 'primary',
          'aria-label': `${t('accept')}: ${edit.original} → ${edit.replacement || t('remove')}` })));
  }

  function RewriteBanner({ edit, groups, occurrence, selected, count, decide, t }: Preview & { t: Translate }) {
    const parts = React.useMemo(() => rewriteParts(edit), [edit]);
    const preview = useRef<HTMLButtonElement>(null), refocus = useRef(false);
    const apply: MouseEventHandler<HTMLButtonElement> = event => {
      refocus.current = event.detail === 0 && count > 1;
      decide('accept');
    };
    useLayoutEffect(() => {
      if (refocus.current) preview.current?.focus({ preventScroll: true });
      refocus.current = false;
    }, [edit]);
    const target = occurrence && `${t('occurrence')} ${occurrence}`;
    const label = (action: string) => target ? `${action} — ${target}` : action;
    const multiple = count > 1;
    const progress = `${selected + 1}/${count}`;
    return h('div', { className: 'dg-rewrite-row' },
      h('div', { className: 'dg-rewrite-card' },
        h('span', { className: 'dg-rewrite-status', role: 'status', 'aria-atomic': true },
          `${t('rewrite')} ${progress}: ${edit.replacement}`),
        button(`${label(t('applyRewrite'))}: ${edit.replacement}`, apply,
          h('span', { key: edit.start, className: 'dg-sentence', dir: 'auto' },
            parts.map(({ text, changed }, i) => changed ? h('strong', { key: i }, text) : text)),
          { ref: preview, className: 'dg-rewrite', title: label(t('applyRewrite')) }),
        groups.length > 0 && h('div', { key: edit.start, className: 'dg-feedback', tabIndex: 0,
          role: 'region', 'aria-label': t('whyRewrite') },
          groups.map(({ category, notes }) => h('div', { key: category, className: `dg-feedback-group dg-feedback-${category}` },
            h('span', { className: 'dg-feedback-label' }, t(category)), h('bdi', null, notes[0]),
            notes.slice(1).map(note => h('div', { key: note, dir: 'auto' }, note))))),
        h('div', { className: 'dg-rewrite-actions' },
          (multiple || target) && h('div', { className: 'dg-rewrite-nav' },
            multiple && button(t('previous'), () => decide('previous')),
            multiple && h('span', null, progress),
            multiple && button(t('next'), () => decide('next')),
            target && h('span', { className: 'dg-occurrence' }, target)),
          h('div', { className: 'dg-rewrite-decisions' },
            multiple && button(`${t('acceptRewrites')} (${count})`, () => decide('all'), t('acceptAll')),
            button(t('dismiss'), () => decide('dismiss')),
            button(label(t('accept')), apply, t('accept'), { variant: 'primary' })))));
  }

  function SettingsPopup({ tools, trigger, close, keyboard, review, ...settings }: Omit<PopupProps, 'anchor' | 'children'> & SettingsProps & {
    trigger: RefObject<HTMLButtonElement | null>;
    review: ReactNode;
  }) {
    return h(Popup, { tools, close, keyboard, t: settings.t, kind: 'settings', anchor: () => trigger.current?.getBoundingClientRect() },
      h('div', { className: 'dg-settings' }, review, h(Settings, settings)));
  }

  function Settings({ t, store, state, usage }: SettingsProps) {
    const { selection, models, unavailable, delayMs: pause } = state;
    const disabled = state.loading || state.canSave === false;
    const key = (m?: ModelId | null) => m ? JSON.stringify([m.provider, m.model]) : '';
    const selected = models.find(m => key(m) === key(selection));
    // Keep the model visible even when a long provider name is truncated.
    const modelLabel = (m: Model) => `${m.name || m.model} · ${m.provider}${m.name && m.name !== m.model ? ` (${m.model})` : ''}`;
    const automatic = selection?.automatic ?? false;
    const duration = `${pause / 1000} ${t('seconds')}`;
    const effort = selection?.reasoningEffort ?? '';
    const efforts = state.reasoning?.efforts ?? [];
    const missingEffort = !!effort && !efforts.some(e => e.id === effort);
    const defaultEffort = efforts.find(e => e.id === state.reasoning?.defaultEffort);
    const defaultLabel = defaultEffort ? `${t('modelDefault')} (${effortLabel(t, defaultEffort)})` : t('modelDefault');
    return h(React.Fragment, null,
      state.loading && h('progress', { 'aria-label': t('loading') }),
      state.error ? h('div', { role: 'alert' }, t('loadFailed')) :
        !models.length && !state.loading ? h('div', null, t('noModels')) :
        h(React.Fragment, null,
          h('label', { className: 'dg-row dg-auto' }, t('automatic'),
            h(Switch, { checked: automatic, label: t('automatic'), disabled: disabled || !selected,
              onChange: next => store.update({ automatic: next }) })),
          h('label', { className: 'dg-row dg-auto' }, t('rewrites'),
            h(Switch, { checked: selection?.rewrites ?? true, label: t('rewrites'), disabled: !automatic || disabled || !selected,
              onChange: next => store.update({ rewrites: next }) })),
          h('label', { className: 'dg-delay' },
            h('span', { className: 'dg-delay-label' }, t('delay'),
              h('span', { className: 'dg-delay-value', 'aria-hidden': true }, duration)),
            h('input', { type: 'range', min: delayMs.min / 1000, max: delayMs.max / 1000, step: delayMs.step / 1000,
              value: pause / 1000, 'aria-valuetext': duration, disabled: !automatic || disabled || !selected,
              onChange: (e: ChangeEvent<HTMLInputElement>) => store.update({ delayMs: e.currentTarget.valueAsNumber * 1000 }) })),
          unavailable && h('div', { className: 'dg-error' }, t('missing')),
          h('label', null, t('model'), h('select', { required: true, title: selected && modelLabel(selected), disabled,
            value: key(selected), onChange: (e: ChangeEvent<HTMLSelectElement>) => {
              const model = models.find(m => key(m) === e.currentTarget.value);
              if (model) store.update({ model });
            } },
            h('option', { value: '', disabled: true }, t('choose')),
            models.map(m => h('option', { key: key(m), value: key(m) }, modelLabel(m))))),
          selected && (efforts.length > 0 || !!effort) && h('label', null, t('effort'),
            h('select', { value: effort, disabled,
              onChange: (e: ChangeEvent<HTMLSelectElement>) => store.update({ reasoningEffort: e.currentTarget.value }) },
              h('option', { value: '' }, defaultLabel),
              missingEffort && h('option', { value: effort, disabled: true }, `${t('effortUnavailable')} (${effort})`),
              efforts.map(e => h('option', { key: e.id, value: e.id }, effortLabel(t, e))))),
          missingEffort && h('div', { role: 'alert', className: 'dg-error' }, t('effortRecovery'))),
      (state.saveFailed || state.canSave === false) && h('div', { role: 'alert', className: 'dg-error' },
        t(state.saveFailed ? 'saveFailed' : 'readOnly')),
      selected && h('section', { className: 'dg-usage', 'aria-live': 'polite' },
        h('div', { className: 'dg-usage-title' }, t('tokenUsage')),
        usage ? h('dl', null, usageRows(usage).map(([label, value]) => h(React.Fragment, { key: label },
          h('dt', null, t(label)), h('dd', null, value))))
          : t(usage === null ? 'noUsage' : 'noCheck')));
  }
  return { button, SuggestionPopup, SettingsPopup, RewriteBanner };
}
