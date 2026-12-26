import type {
  Draft,
  DraftDiscardParams,
  DraftGetResult,
  DraftSaveParams,
  Revision,
} from '@tilde/protocol';

export const DRAFT_SAVE_DEBOUNCE_MS = 500;

export interface PendingDraftSend {
  requestId: string;
  text: string;
  submittedSeq: number;
  draftRevision?: Revision;
  state: 'sending' | 'unknown';
}

export interface DraftConflictInfo {
  conversationId: string;
  localText: string;
  saved: Draft;
}

export interface WebDraftControllerDeps {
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
  onConflict?(conflict: DraftConflictInfo): void;
}

interface ChatDraftEntry {
  text: string;
  serverRevision?: Revision;
  contextRevision?: Revision;
  dirty: boolean;
  pendingSync: boolean;
  saving: boolean;
  saveSeq: number;
  timer?: ReturnType<typeof setTimeout>;
  pendingSend?: PendingDraftSend;
  conflict?: DraftConflictInfo;
}

export interface WebDraftController {
  createProvisionalKey(): string;
  isProvisional(chatKey: string): boolean;
  getText(chatKey: string): string;
  setText(chatKey: string, text: string, displayedContextRevision?: Revision): void;
  getRevision(chatKey: string): Revision | undefined;
  getBoundContextRevision(chatKey: string): Revision | undefined;
  rebindContextRevision(chatKey: string, nextRevision: Revision): void;
  hasDirtyDrafts(): boolean;
  isPendingSync(chatKey: string): boolean;
  hasUncertainSend(chatKey: string): boolean;
  getConflict(chatKey: string): DraftConflictInfo | undefined;
  loadConversation(conversationId: string, contextRevision?: Revision): Promise<void>;
  flush(chatKey: string): Promise<void>;
  flushAll(): Promise<void>;
  promoteProvisional(
    provisionalKey: string,
    conversationId: string,
    contextRevision?: Revision,
  ): void;
  acknowledgeUncertainty(chatKey: string): void;
  prepareSend(
    chatKey: string,
    text: string,
  ): { requestId: string; draftRevision?: Revision };
  completeSend(chatKey: string, requestId: string): void;
  failSend(chatKey: string, requestId: string, uncertain?: boolean): void;
  reconcilePendingSend(conversationId: string): Promise<{
    state: 'accepted' | 'unknown' | 'absent' | 'none';
    submissionId?: string;
  }>;
  discard(chatKey: string): Promise<void>;
  resolveConflict(
    conversationId: string,
    choice: 'mine' | 'saved' | 'copy',
    saved: Draft,
  ): void;
  clearAll(): void;
}

function generateRequestId(): string {
  const c = globalThis.crypto as { randomUUID?: () => string } | undefined;
  if (c && typeof c.randomUUID === 'function') {
    return `req-${c.randomUUID()}`;
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isRevisionConflictError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'REVISION_CONFLICT'
  );
}

export function createWebDraftController(deps: WebDraftControllerDeps): WebDraftController {
  const debounceMs = deps.debounceMs ?? DRAFT_SAVE_DEBOUNCE_MS;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((id) => clearTimeout(id));
  const entries = new Map<string, ChatDraftEntry>();
  let provisionalCounter = 0;
  let sessionEpoch = 0;

  const isProvisional = (chatKey: string): boolean => chatKey.startsWith('provisional:');

  const persistenceAllowed = (): boolean =>
    deps.supportsDrafts() && (deps.isPersistenceEnabled ? deps.isPersistenceEnabled() : true);

  const getOrCreate = (chatKey: string): ChatDraftEntry => {
    let entry = entries.get(chatKey);
    if (!entry) {
      entry = {
        text: '',
        dirty: false,
        pendingSync: false,
        saving: false,
        saveSeq: 0,
      };
      entries.set(chatKey, entry);
    }
    return entry;
  };

  const cancelEntryTimer = (entry: ChatDraftEntry): void => {
    if (entry.timer !== undefined) {
      clearTimer(entry.timer);
      entry.timer = undefined;
    }
  };

  const notify = (): void => {
    deps.onChange?.();
  };

  const flush = async (chatKey: string): Promise<void> => {
    if (isProvisional(chatKey)) {
      return;
    }
    const entry = entries.get(chatKey);
    if (!entry) {
      return;
    }
    cancelEntryTimer(entry);
    if (!entry.dirty || entry.conflict) {
      return;
    }
    if (!persistenceAllowed()) {
      return;
    }
    if (!deps.isConnected()) {
      entry.pendingSync = true;
      notify();
      return;
    }
    if (entry.saving) {
      return;
    }

    const seq = ++entry.saveSeq;
    const epoch = sessionEpoch;
    const textToSave = entry.text;
    const expectedRevision = entry.serverRevision ?? `draft:${chatKey}:0`;
    const contextRevision = entry.contextRevision ?? `ctx:${chatKey}:0`;
    entry.saving = true;

    try {
      if (textToSave.length === 0 && entry.serverRevision && !entry.serverRevision.includes(':tombstone:') && entry.serverRevision !== `draft:${chatKey}:0`) {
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
        notify();
        return;
      }

      const saved = await deps.saveDraft({
        conversationId: chatKey,
        expectedRevision,
        text: textToSave,
        contextRevision,
      });
      if (epoch !== sessionEpoch || !entries.has(chatKey)) {
        return;
      }
      entry.saving = false;
      entry.serverRevision = saved.revision;
      entry.contextRevision = saved.contextRevision;

      if (entry.text === textToSave && entry.saveSeq === seq) {
        entry.dirty = false;
        entry.pendingSync = false;
      } else {
        // Newer typing arrived while save was in-flight: never overwrite local text; schedule follow-up!
        entry.dirty = true;
        scheduleSave(chatKey, entry);
      }
      notify();
    } catch (err) {
      if (epoch !== sessionEpoch || !entries.has(chatKey)) {
        return;
      }
      entry.saving = false;
      if (isRevisionConflictError(err)) {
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
          // Server was discarded/tombstoned while we edited locally; update revision and reschedule save!
          entry.serverRevision = latest.revision;
          if (entry.dirty && entry.text.length > 0 && persistenceAllowed()) {
            entry.pendingSync = false;
            scheduleSave(chatKey, entry);
          } else {
            entry.pendingSync = true;
          }
        }
        notify();
        return;
      }
      entry.pendingSync = true;
      notify();
    }
  };

  const scheduleSave = (chatKey: string, entry: ChatDraftEntry): void => {
    if (isProvisional(chatKey) || !persistenceAllowed()) {
      return;
    }
    cancelEntryTimer(entry);
    entry.timer = setTimer(() => {
      entry.timer = undefined;
      void flush(chatKey);
    }, debounceMs);
  };

  return {
    createProvisionalKey(): string {
      provisionalCounter += 1;
      const key = `provisional:${provisionalCounter}`;
      getOrCreate(key);
      return key;
    },

    isProvisional,

    getText(chatKey: string): string {
      return entries.get(chatKey)?.text ?? '';
    },

    setText(chatKey: string, text: string, displayedContextRevision?: Revision): void {
      const entry = getOrCreate(chatKey);
      if (entry.text === text) {
        return;
      }
      const wasEmpty = entry.text.length === 0;
      if (wasEmpty && text.length > 0 && displayedContextRevision) {
        // Bind draft to the displayed context revision at first edit.
        entry.contextRevision = displayedContextRevision;
      } else if (text.length === 0 && displayedContextRevision) {
        entry.contextRevision = displayedContextRevision;
      }
      entry.text = text;
      entry.dirty = true;
      entry.saveSeq += 1;
      if (entry.pendingSend && entry.pendingSend.text !== text) {
        // User resumed typing after a previous send intent; keep text independent of prior send!
      }
      if (!isProvisional(chatKey) && persistenceAllowed()) {
        if (!deps.isConnected()) {
          entry.pendingSync = true;
        }
        scheduleSave(chatKey, entry);
      }
      notify();
    },

    getRevision(chatKey: string): Revision | undefined {
      return entries.get(chatKey)?.serverRevision;
    },

    getBoundContextRevision(chatKey: string): Revision | undefined {
      return entries.get(chatKey)?.contextRevision;
    },

    rebindContextRevision(chatKey: string, nextRevision: Revision): void {
      const entry = getOrCreate(chatKey);
      entry.contextRevision = nextRevision;
      notify();
    },

    hasDirtyDrafts(): boolean {
      for (const [key, entry] of entries.entries()) {
        if (!isProvisional(key) && entry.dirty && persistenceAllowed()) {
          return true;
        }
      }
      return false;
    },

    isPendingSync(chatKey: string): boolean {
      return Boolean(entries.get(chatKey)?.pendingSync);
    },

    hasUncertainSend(chatKey: string): boolean {
      return entries.get(chatKey)?.pendingSend?.state === 'unknown';
    },

    getConflict(chatKey: string): DraftConflictInfo | undefined {
      return entries.get(chatKey)?.conflict;
    },

    async loadConversation(conversationId: string, contextRevision?: Revision): Promise<void> {
      const epoch = sessionEpoch;
      const entry = getOrCreate(conversationId);
      // Never silently rebind a non-empty draft to a newer contextRevision.
      if (contextRevision && (entry.text.length === 0 || !entry.contextRevision)) {
        entry.contextRevision = contextRevision;
      }
      if (!deps.supportsDrafts() || !deps.isConnected()) {
        return;
      }
      try {
        const res = await deps.getDraft(conversationId);
        if (epoch !== sessionEpoch || !entries.has(conversationId)) return;
        const hadLocalEdit = entry.dirty && entry.text.length > 0;
        if (hadLocalEdit && res.draft && res.draft.text !== entry.text && res.revision !== entry.serverRevision) {
          entry.serverRevision = res.revision;
          entry.conflict = {
            conversationId,
            localText: entry.text,
            saved: res.draft,
          };
          deps.onConflict?.(entry.conflict);
          notify();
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
        notify();
      } catch {
        // Leave local state intact on transient fetch error.
      }
    },

    flush,

    async flushAll(): Promise<void> {
      const keys = [...entries.keys()];
      await Promise.all(keys.map((k) => flush(k)));
    },

    promoteProvisional(
      provisionalKey: string,
      conversationId: string,
      contextRevision?: Revision,
    ): void {
      const prov = entries.get(provisionalKey);
      if (!prov) return;
      cancelEntryTimer(prov);
      entries.delete(provisionalKey);
      const target = getOrCreate(conversationId);
      target.text = prov.text;
      target.dirty = prov.dirty;
      target.pendingSync = prov.pendingSync;
      target.pendingSend = prov.pendingSend;
      if (contextRevision) {
        target.contextRevision = contextRevision;
      }
      notify();
    },

    acknowledgeUncertainty(chatKey: string): void {
      const entry = entries.get(chatKey);
      if (entry?.pendingSend?.state !== 'unknown') return;
      entry.pendingSend = undefined;
      notify();
    },

    prepareSend(
      chatKey: string,
      text: string,
    ): { requestId: string; draftRevision?: Revision } {
      const entry = getOrCreate(chatKey);
      cancelEntryTimer(entry);
      // Reuse the same requestId if retrying the exact same unacknowledged intent.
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
      const requestId = generateRequestId();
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
      notify();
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
        // Only clear local text if user has NOT edited it since submitting!
        if (entry.saveSeq === pending.submittedSeq || entry.text === pending.text) {
          cancelEntryTimer(entry);
          entry.text = '';
          entry.dirty = false;
          entry.pendingSync = false;
        }
        // Refresh tombstone revision in the background if a saved draft revision was acknowledged.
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
      notify();
    },

    failSend(chatKey: string, requestId: string, uncertain = false): void {
      const entry = entries.get(chatKey);
      if (!entry) return;
      if (entry.pendingSend?.requestId === requestId) {
        if (uncertain) {
          entry.pendingSend = { ...entry.pendingSend, state: 'unknown' };
        } else {
          entry.pendingSend = undefined;
        }
      }
      // Keep local text intact on any send failure!
      notify();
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
        if (epoch !== sessionEpoch || !entries.has(conversationId)) {
          return { state: 'none' };
        }
        if (res.state === 'accepted') {
          this.completeSend(conversationId, pending.requestId);
          return { state: 'accepted', submissionId: res.submissionId };
        }
        if (res.state === 'unknown') {
          entry.pendingSend = { ...pending, state: 'unknown' };
          notify();
          return { state: 'unknown' };
        }
        // 'absent': safe for user to re-submit explicitly; NEVER auto-submit!
        entry.pendingSend = undefined;
        notify();
        return { state: 'absent' };
      } catch {
        if (epoch !== sessionEpoch || entry.pendingSend !== pending) return { state: 'none' };
        entry.pendingSend = { ...pending, state: 'unknown' };
        notify();
        return { state: 'unknown' };
      }
    },

    async discard(chatKey: string): Promise<void> {
      const epoch = sessionEpoch;
      const entry = entries.get(chatKey);
      if (!entry) return;
      cancelEntryTimer(entry);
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
        notify();
      }
    },

    resolveConflict(
      conversationId: string,
      choice: 'mine' | 'saved' | 'copy',
      saved: Draft,
    ): void {
      const entry = getOrCreate(conversationId);
      const localText = entry.conflict?.localText ?? entry.text;
      entry.conflict = undefined;
      entry.serverRevision = saved.revision;
      if (choice === 'saved') {
        cancelEntryTimer(entry);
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
      notify();
    },

    clearAll(): void {
      sessionEpoch += 1;
      for (const entry of entries.values()) {
        cancelEntryTimer(entry);
      }
      entries.clear();
      notify();
    },
  };
}
