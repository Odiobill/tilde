import crypto from 'node:crypto';
import type {
  Draft,
  DraftDiscardParams,
  DraftGetResult,
  DraftSaveParams,
  Revision,
} from '@tilde/protocol';

export const TUI_DRAFT_DEBOUNCE_MS = 500;

export interface TuiDraftConflict {
  conversationId: string;
  localText: string;
  saved: Draft;
}

export interface TuiDraftControllerDeps {
  debounceMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
  isConnected(): boolean;
  supportsDrafts(): boolean;
  isPersistenceEnabled?(): boolean;
  getDraft(conversationId: string): Promise<DraftGetResult>;
  saveDraft(params: DraftSaveParams): Promise<Draft>;
  discardDraft(params: DraftDiscardParams): Promise<{ ok: true }>;
  lookupSubmission(
    conversationId: string,
    requestId: string,
  ): Promise<{ state: 'accepted' | 'unknown' | 'absent'; submissionId?: string }>;
  onChange?(): void;
  onConflict?(conflict: TuiDraftConflict): void;
}

interface Entry {
  text: string;
  serverRevision?: Revision;
  contextRevision?: Revision;
  dirty: boolean;
  pendingSync: boolean;
  saving: boolean;
  saveSeq: number;
  timer?: ReturnType<typeof setTimeout>;
  pendingSend?: {
    requestId: string;
    text: string;
    submittedSeq: number;
    draftRevision?: Revision;
    state: 'sending' | 'unknown';
  };
  conflict?: TuiDraftConflict;
}

export interface TuiDraftController {
  createProvisionalKey(): string;
  isProvisional(chatKey: string): boolean;
  getText(chatKey: string): string;
  setText(chatKey: string, text: string, displayedContextRevision?: Revision): void;
  getBoundContextRevision(chatKey: string): Revision | undefined;
  rebindContextRevision(chatKey: string, nextRevision: Revision): void;
  isPendingSync(chatKey: string): boolean;
  hasDirtyDrafts(): boolean;
  getConflict(chatKey: string): TuiDraftConflict | undefined;
  loadConversation(conversationId: string, contextRevision?: Revision): Promise<void>;
  flush(chatKey: string): Promise<void>;
  flushAll(): Promise<void>;
  promoteProvisional(
    provisionalKey: string,
    conversationId: string,
    contextRevision?: Revision,
  ): void;
  hasUncertainSend(chatKey: string): boolean;
  acknowledgeUncertainty(chatKey: string): void;
  prepareSend(
    chatKey: string,
    text: string,
  ): { requestId: string; draftRevision?: Revision };
  completeSend(chatKey: string, requestId: string): void;
  markSendUncertain(chatKey: string, requestId: string): void;
  failSend(chatKey: string, requestId: string): void;
  reconcilePendingSend(conversationId: string): Promise<{
    state: 'accepted' | 'unknown' | 'absent' | 'none';
    submissionId?: string;
  }>;
  discard(chatKey: string): Promise<void>;
  resolveDraft(
    conversationId: string,
    choice: 'mine' | 'saved' | 'copy',
    saved: Draft,
  ): void;
  clearAll(): void;
}

function isRevisionConflict(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'REVISION_CONFLICT'
  );
}

export function createTuiDraftController(deps: TuiDraftControllerDeps): TuiDraftController {
  const debounceMs = deps.debounceMs ?? TUI_DRAFT_DEBOUNCE_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
  const entries = new Map<string, Entry>();
  let provCounter = 0;
  let sessionEpoch = 0;

  const isProvisional = (key: string): boolean => key.startsWith('provisional:');
  const persistenceAllowed = (): boolean =>
    deps.supportsDrafts() && (deps.isPersistenceEnabled ? deps.isPersistenceEnabled() : true);

  const getOrCreate = (key: string): Entry => {
    let e = entries.get(key);
    if (!e) {
      e = { text: '', dirty: false, pendingSync: false, saving: false, saveSeq: 0 };
      entries.set(key, e);
    }
    return e;
  };

  const cancelTimer = (entry: Entry): void => {
    if (entry.timer !== undefined) {
      clearTimer(entry.timer);
      entry.timer = undefined;
    }
  };

  const flush = async (chatKey: string): Promise<void> => {
    if (isProvisional(chatKey)) return;
    const entry = entries.get(chatKey);
    if (!entry) return;
    cancelTimer(entry);
    if (!entry.dirty || entry.conflict || !persistenceAllowed()) return;
    if (!deps.isConnected()) {
      entry.pendingSync = true;
      deps.onChange?.();
      return;
    }
    if (entry.saving) return;

    const seq = ++entry.saveSeq;
    const epoch = sessionEpoch;
    const textToSave = entry.text;
    const expectedRevision = entry.serverRevision ?? `draft:${chatKey}:0`;
    const contextRevision = entry.contextRevision ?? `ctx:${chatKey}:0`;
    entry.saving = true;

    try {
      if (
        textToSave.length === 0 &&
        entry.serverRevision &&
        !entry.serverRevision.includes(':tombstone:') &&
        entry.serverRevision !== `draft:${chatKey}:0`
      ) {
        await deps.discardDraft({ conversationId: chatKey, expectedRevision });
        const latest = await deps.getDraft(chatKey).catch(() => undefined);
        if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
        entry.saving = false;
        if (latest) {
          entry.serverRevision = latest.revision;
        }
        if (entry.saveSeq === seq && entry.text === textToSave) {
          entry.dirty = false;
          entry.pendingSync = false;
        } else if (entry.text !== textToSave) {
          scheduleSave(chatKey, entry);
        }
        deps.onChange?.();
        return;
      }

      const saved = await deps.saveDraft({
        conversationId: chatKey,
        expectedRevision,
        text: textToSave,
        contextRevision,
      });
      if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
      entry.saving = false;
      entry.serverRevision = saved.revision;
      entry.contextRevision = saved.contextRevision;
      if (entry.text === textToSave && entry.saveSeq === seq) {
        entry.dirty = false;
        entry.pendingSync = false;
      } else {
        entry.dirty = true;
        scheduleSave(chatKey, entry);
      }
      deps.onChange?.();
    } catch (err) {
      if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
      entry.saving = false;
      if (isRevisionConflict(err)) {
        const latest = await deps.getDraft(chatKey).catch(() => undefined);
        if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
        if (latest?.draft) {
          entry.serverRevision = latest.revision;
          entry.conflict = {
            conversationId: chatKey,
            localText: entry.text,
            saved: latest.draft,
          };
          deps.onConflict?.(entry.conflict);
        } else if (latest) {
          entry.serverRevision = latest.revision;
          if (entry.dirty && entry.text.length > 0 && persistenceAllowed()) {
            entry.pendingSync = false;
            scheduleSave(chatKey, entry);
          } else {
            entry.pendingSync = true;
          }
        }
        deps.onChange?.();
        return;
      }
      entry.pendingSync = true;
      deps.onChange?.();
    }
  };

  const scheduleSave = (chatKey: string, entry: Entry): void => {
    if (isProvisional(chatKey) || !persistenceAllowed()) return;
    cancelTimer(entry);
    entry.timer = setTimer(() => {
      entry.timer = undefined;
      void flush(chatKey);
    }, debounceMs);
  };

  return {
    createProvisionalKey(): string {
      provCounter += 1;
      const key = `provisional:${provCounter}`;
      getOrCreate(key);
      return key;
    },

    isProvisional,

    getText(chatKey: string): string {
      return entries.get(chatKey)?.text ?? '';
    },

    setText(chatKey: string, text: string, displayedContextRevision?: Revision): void {
      const entry = getOrCreate(chatKey);
      if (entry.text === text) return;
      const wasEmpty = entry.text.length === 0;
      if (wasEmpty && text.length > 0 && displayedContextRevision) {
        entry.contextRevision = displayedContextRevision;
      } else if (text.length === 0 && displayedContextRevision) {
        entry.contextRevision = displayedContextRevision;
      }
      entry.text = text;
      entry.dirty = true;
      entry.saveSeq += 1;
      if (!isProvisional(chatKey) && persistenceAllowed()) {
        if (!deps.isConnected()) {
          entry.pendingSync = true;
        }
        scheduleSave(chatKey, entry);
      }
      deps.onChange?.();
    },

    getBoundContextRevision(chatKey: string): Revision | undefined {
      return entries.get(chatKey)?.contextRevision;
    },

    rebindContextRevision(chatKey: string, nextRevision: Revision): void {
      const entry = getOrCreate(chatKey);
      entry.contextRevision = nextRevision;
      deps.onChange?.();
    },

    isPendingSync(chatKey: string): boolean {
      return Boolean(entries.get(chatKey)?.pendingSync);
    },

    hasDirtyDrafts(): boolean {
      for (const [key, entry] of entries.entries()) {
        if (!isProvisional(key) && entry.dirty && persistenceAllowed()) {
          return true;
        }
      }
      return false;
    },

    getConflict(chatKey: string): TuiDraftConflict | undefined {
      return entries.get(chatKey)?.conflict;
    },

    async loadConversation(conversationId: string, contextRevision?: Revision): Promise<void> {
      const epoch = sessionEpoch;
      const entry = getOrCreate(conversationId);
      // Never silently rebind a non-empty draft to a newer contextRevision.
      if (contextRevision && (entry.text.length === 0 || !entry.contextRevision)) {
        entry.contextRevision = contextRevision;
      }
      if (!deps.supportsDrafts() || !deps.isConnected()) return;
      try {
        const res = await deps.getDraft(conversationId);
        if (epoch !== sessionEpoch || !entries.has(conversationId)) return;
        const hadLocal = entry.dirty && entry.text.length > 0;
        if (hadLocal && res.draft && res.draft.text !== entry.text && res.revision !== entry.serverRevision) {
          entry.serverRevision = res.revision;
          entry.conflict = {
            conversationId,
            localText: entry.text,
            saved: res.draft,
          };
          deps.onConflict?.(entry.conflict);
          deps.onChange?.();
          return;
        }
        entry.serverRevision = res.revision;
        if (!entry.dirty && !entry.pendingSend) {
          entry.text = res.draft?.text ?? '';
          if (res.draft?.contextRevision) {
            entry.contextRevision = res.draft.contextRevision;
          }
          entry.pendingSync = false;
        }
        deps.onChange?.();
      } catch {
        // Keep local draft on transient fetch error.
      }
    },

    flush,

    async flushAll(): Promise<void> {
      await Promise.all([...entries.keys()].map((k) => flush(k)));
    },

    promoteProvisional(provisionalKey: string, conversationId: string, contextRevision?: Revision): void {
      const prov = entries.get(provisionalKey);
      if (!prov) return;
      cancelTimer(prov);
      entries.delete(provisionalKey);
      const target = getOrCreate(conversationId);
      target.text = prov.text;
      target.dirty = prov.dirty;
      target.pendingSync = prov.pendingSync;
      target.pendingSend = prov.pendingSend;
      if (contextRevision) {
        target.contextRevision = contextRevision;
      }
      deps.onChange?.();
    },

    hasUncertainSend(chatKey: string): boolean {
      return entries.get(chatKey)?.pendingSend?.state === 'unknown';
    },

    acknowledgeUncertainty(chatKey: string): void {
      const entry = entries.get(chatKey);
      if (entry?.pendingSend?.state !== 'unknown') return;
      entry.pendingSend = undefined;
      deps.onChange?.();
    },

    prepareSend(chatKey: string, text: string): { requestId: string; draftRevision?: Revision } {
      const entry = getOrCreate(chatKey);
      cancelTimer(entry);
      if (entry.pendingSend?.state === 'unknown') {
        throw new Error('Previous send outcome is unknown. Inspect the conversation first.');
      }
      if (entry.pendingSend && entry.pendingSend.text !== text) {
        throw new Error('Wait for the previous send to finish.');
      }
      if (entry.pendingSend) {
        return {
          requestId: entry.pendingSend.requestId,
          ...(entry.pendingSend.draftRevision !== undefined
            ? { draftRevision: entry.pendingSend.draftRevision }
            : {}),
        };
      }
      const requestId = `tui-${crypto.randomUUID()}`;
      const draftRevision =
        !isProvisional(chatKey) &&
        entry.serverRevision &&
        !entry.serverRevision.includes(':tombstone:') &&
        entry.serverRevision !== `draft:${chatKey}:0` &&
        !entry.dirty
          ? entry.serverRevision
          : undefined;
      entry.pendingSend = {
        requestId,
        text,
        submittedSeq: entry.saveSeq,
        ...(draftRevision !== undefined ? { draftRevision } : {}),
        state: 'sending',
      };
      return {
        requestId,
        ...(draftRevision !== undefined ? { draftRevision } : {}),
      };
    },

    completeSend(chatKey: string, requestId: string): void {
      const entry = entries.get(chatKey);
      if (!entry) return;
      const pending = entry.pendingSend;
      if (pending && pending.requestId === requestId) {
        entry.pendingSend = undefined;
        if (entry.saveSeq === pending.submittedSeq || entry.text === pending.text) {
          cancelTimer(entry);
          entry.text = '';
          entry.dirty = false;
          entry.pendingSync = false;
        }
        if (
          pending.draftRevision !== undefined &&
          !isProvisional(chatKey) &&
          deps.supportsDrafts() &&
          deps.isConnected()
        ) {
          const epoch = sessionEpoch;
          void deps
            .getDraft(chatKey)
            .then((latest) => {
              if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
              const current = entries.get(chatKey);
              if (current && !latest.draft) {
                current.serverRevision = latest.revision;
              }
            })
            .catch(() => undefined);
        }
      }
      deps.onChange?.();
    },

    markSendUncertain(chatKey: string, requestId: string): void {
      const entry = entries.get(chatKey);
      if (!entry || entry.pendingSend?.requestId !== requestId) return;
      entry.pendingSend = { ...entry.pendingSend, state: 'unknown' };
      deps.onChange?.();
    },

    failSend(chatKey: string, requestId: string): void {
      const entry = entries.get(chatKey);
      if (!entry) return;
      if (entry.pendingSend?.requestId === requestId) {
        entry.pendingSend = undefined;
      }
      deps.onChange?.();
    },

    async reconcilePendingSend(conversationId: string): Promise<{
      state: 'accepted' | 'unknown' | 'absent' | 'none';
      submissionId?: string;
    }> {
      const epoch = sessionEpoch;
      const entry = entries.get(conversationId);
      const pending = entry?.pendingSend;
      if (!entry || !pending) {
        return { state: 'none' };
      }
      try {
        const res = await deps.lookupSubmission(conversationId, pending.requestId);
        if (entry.pendingSend !== pending) return { state: 'none' };
        if (epoch !== sessionEpoch || !entries.has(conversationId)) return { state: 'none' };
        if (res.state === 'accepted') {
          this.completeSend(conversationId, pending.requestId);
          return { state: 'accepted', submissionId: res.submissionId };
        }
        if (res.state === 'unknown') {
          entry.pendingSend = { ...pending, state: 'unknown' };
          deps.onChange?.();
          return { state: 'unknown' };
        }
        entry.pendingSend = undefined;
        deps.onChange?.();
        return { state: 'absent' };
      } catch {
        if (epoch !== sessionEpoch || entry.pendingSend !== pending) return { state: 'none' };
        entry.pendingSend = { ...pending, state: 'unknown' };
        deps.onChange?.();
        return { state: 'unknown' };
      }
    },

    async discard(chatKey: string): Promise<void> {
      const epoch = sessionEpoch;
      const entry = entries.get(chatKey);
      if (!entry) return;
      cancelTimer(entry);
      entry.text = '';
      entry.dirty = false;
      entry.pendingSync = false;
      entry.conflict = undefined;
      if (!isProvisional(chatKey) && deps.supportsDrafts() && deps.isConnected() && entry.serverRevision) {
        try {
          await deps.discardDraft({
            conversationId: chatKey,
            expectedRevision: entry.serverRevision,
          });
          if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
          const latest = await deps.getDraft(chatKey).catch(() => undefined);
          if (epoch !== sessionEpoch || !entries.has(chatKey)) return;
          if (latest) {
            entry.serverRevision = latest.revision;
          }
        } catch {
          if (epoch !== sessionEpoch) return;
        }
      }
      if (epoch === sessionEpoch) {
        deps.onChange?.();
      }
    },

    resolveDraft(conversationId: string, choice: 'mine' | 'saved' | 'copy', saved: Draft): void {
      const entry = getOrCreate(conversationId);
      const localText = entry.conflict?.localText ?? entry.text;
      entry.conflict = undefined;
      entry.serverRevision = saved.revision;
      if (choice === 'saved') {
        cancelTimer(entry);
        entry.text = saved.text;
        entry.contextRevision = saved.contextRevision;
        entry.dirty = false;
        entry.pendingSync = false;
      } else if (choice === 'mine') {
        entry.text = localText;
        if (!entry.contextRevision) {
          entry.contextRevision = saved.contextRevision;
        }
        entry.dirty = true;
        void flush(conversationId);
      } else {
        entry.text = `${localText}\n\n---\n${saved.text}`;
        if (!entry.contextRevision) {
          entry.contextRevision = saved.contextRevision;
        }
        entry.dirty = true;
        scheduleSave(conversationId, entry);
      }
      deps.onChange?.();
    },

    clearAll(): void {
      sessionEpoch += 1;
      for (const entry of entries.values()) {
        cancelTimer(entry);
      }
      entries.clear();
      deps.onChange?.();
    },
  };
}
