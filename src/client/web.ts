import type { ComponentType, PropsWithChildren } from 'react';
import type { Label, Translate } from './locale.ts';
import type { Transport } from '../protocol.ts';

// Version-specific subset of the Web loader, composer and editor surfaces.
export interface Leaf { type: string; text?: string }
export interface Paragraph { type: string; children: Leaf[] }
export interface Editor {
  getEditorState(): { toJSON(): { root: { children: Paragraph[] } } };
  getRootElement(): HTMLElement | null;
  registerRootListener(callback: (root: HTMLElement | null, previous: HTMLElement | null) => void): () => void;
  isComposing(): boolean;
}
interface Conversation { input: { for(scope: SessionScope): { editor: Editor; notify(level: 'error', text: string): void } } }
interface SessionScope { get(key: 'conversation'): Conversation | undefined }

export interface ComposerProps {
  sessionId: string;
  inputActions: {
    captureInsertion(): { draftRev: number; start: number; end: number };
    insertText(text: string, range: { start: number; end: number; draftRev: number }): boolean;
  };
  useInput<T>(select: (input: { draftRev: number; phase: string }) => T): T;
  useDocumentPortal(): ComponentType<PropsWithChildren<{ onKeyDownCapture(event: KeyboardEvent): void }>>;
  t: Translate;
}

interface Inspector {
  register(provider: {
    manifest: { id: string; description: string; methods: { name: string; description: string;
      inputSchema: object; outputSchema: object }[] };
    query(method: string, input: unknown, context: { sessionId: string }): Promise<Record<string, boolean>>;
  }): () => void;
}
export interface WebContext extends Transport {
  get(key: 'sessions'): { scope(sessionId: string): SessionScope };
  get(key: 'conversation'): Conversation;
  get(key: 'cordisInspect'): Inspector | undefined;
  locale: { register(ns: string, labels: Record<string, Record<Label, string>>): () => void };
  slots: {
    inject(name: string, setup: () => void): void;
    register(options: { name: string; id: string; order: number; locale: string }, render: ComponentType<ComposerProps>): void;
  };
}
declare global {
  interface Window {
    __ModuleLoader__: {
      load(definition: { id: string; factory(require: (id: 'react') => typeof import('react')): {
        inject: string[]; apply(ctx: WebContext): void;
      } }): void;
    };
  }
}
