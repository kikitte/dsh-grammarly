import type { Label } from './locale.ts';
import type { SettingsState } from './settings.ts';

type IconStatus = { state: 'idle' | 'running' | 'passed' | 'error'; message?: Label };

// Keep dismissals across partial accepts so a final click cannot turn a
// partially dismissed set of corrections into an all-accepted result.
export function reviewResult<T extends { edits: readonly unknown[]; rewrites?: readonly unknown[]; dismissed?: boolean }>(
    next: T, applied: boolean) {
  const dismissed = !applied || next.dismissed;
  if (next.edits.length || next.rewrites?.length) return { ...next, dismissed };
  return { message: dismissed ? 'done' as const : 'accepted' as const };
}

// Derive the indicator from the current revision, never from a previous check.
export function iconStatus(busy: boolean, config: Pick<SettingsState, 'saveFailed' | 'error' | 'unavailable'>,
    report: { edits?: readonly unknown[]; message?: Label } | null): IconStatus {
  if (busy) return { state: 'running', message: 'checking' };
  if (config.saveFailed) return { state: 'error', message: 'saveFailed' };
  if (config.error) return { state: 'error', message: 'loadFailed' };
  if (config.unavailable) return { state: 'error', message: 'missing' };
  if (!report) return { state: 'idle' };
  if (report.message === 'done') return { state: 'idle', message: 'done' };
  if (report.edits?.length) return { state: 'error', message: 'issues' };
  if (!report.message) return { state: 'idle' };
  const passed = report.message === 'clean' || report.message === 'accepted';
  return { state: passed ? 'passed' : 'error', message: report.message };
}
