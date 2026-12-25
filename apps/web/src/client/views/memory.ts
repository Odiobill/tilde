import type {
  ContextView,
  MemoryProfileConflict,
  MemoryRevisionDetail,
  MemoryRevisionMeta,
  NoteOrigin,
} from '@tilde/protocol';
import { el } from '../dom.js';

export interface MemoryConflictState {
  currentRevision: string;
  currentContent: string;
  proposedContent: string;
  origin?: NoteOrigin;
  observedAt?: string;
}

export interface MemoryUpdateNotice {
  revision: string;
  previousRevision?: string;
  origin: NoteOrigin;
  observedAt: string;
  byteLength: number;
}

export interface MemorySectionCallbacks {
  memory: string;
  memoryRevision?: string;
  memoryObservedAt?: string;
  memoryOrigin?: NoteOrigin;
  memoryDraft?: string;
  memorySaving?: boolean;
  memoryError?: string;
  memoryConflict?: MemoryConflictState;
  profileConflicts?: MemoryProfileConflict[];
  memoryHistory?: MemoryRevisionMeta[];
  memoryHistoryLoading?: boolean;
  previewRevision?: MemoryRevisionDetail;
  activeContext?: ContextView;
  onMemoryDraftChange(content: string): void;
  onSaveMemory(content: string): void;
  onReloadMemory(): void;
  onClearMemory?(): void;
  onClearMemoryHistory?(): void;
  onLoadMemoryHistory?(): void;
  onPreviewMemoryRevision?(revision: string): void;
  onUndoMemoryRevision?(targetRevision: string): void;
  onToggleChatMemory?(enabled: boolean): void;
  onResolveMemoryConflict?(choice: 'keep-mine' | 'use-latest'): void;
}

/**
 * Renders a quiet metadata-only "Memory updated" banner with Review and Undo actions.
 * Never exposes note contents in the notice text.
 */
export function renderMemoryUpdateNotice(
  doc: Document,
  notice: MemoryUpdateNotice,
  callbacks: {
    onReview(): void;
    onUndo(targetRevision: string): void;
    onDismiss(): void;
  },
): HTMLElement {
  return el(
    doc,
    'div',
    {
      className: 'inline-alert memory-update-notice',
      attrs: { role: 'status', 'aria-live': 'polite' },
      dataset: { notice: 'memory-updated', revision: notice.revision },
    },
    el(doc, 'span', {
      className: 'memory-update-notice-text',
      text: `Memory updated (${notice.origin}, ${notice.byteLength} B).`,
    }),
    el(
      doc,
      'div',
      { className: 'memory-update-notice-actions' },
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button' },
        dataset: { action: 'review-memory-update' },
        text: 'Review',
        on: { click: () => callbacks.onReview() },
      }),
      notice.previousRevision
        ? el(doc, 'button', {
            className: 'btn btn-ghost',
            attrs: { type: 'button' },
            dataset: { action: 'undo-memory-update' },
            text: 'Undo',
            on: { click: () => callbacks.onUndo(notice.previousRevision!) },
          })
        : null,
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button', 'aria-label': 'Dismiss memory notice' },
        dataset: { action: 'dismiss-memory-update' },
        text: '×',
        on: { click: () => callbacks.onDismiss() },
      }),
    ),
  );
}

/**
 * Renders the Living Memory (`memory.md`) review, edit, conflict, history, undo,
 * and per-conversation shared-memory toggle section inside Settings.
 */
export function renderMemorySection(
  doc: Document,
  callbacks: MemorySectionCallbacks,
): HTMLElement {
  const currentDraft = callbacks.memoryDraft ?? callbacks.memory;
  const isDirty = currentDraft !== callbacks.memory;

  const memoryTextarea = el(doc, 'textarea', {
    className: 'input settings-memory-input',
    attrs: {
      rows: '8',
      'aria-label': 'Living memory (memory.md)',
      placeholder: '# Machine notes, preferences, and conventions…',
    },
    dataset: { field: 'memory' },
  });
  memoryTextarea.value = currentDraft;

  const dirtyBadge = el(doc, 'span', {
    className: isDirty ? 'dirty-indicator is-dirty' : 'dirty-indicator',
    dataset: { dirty: isDirty ? 'true' : 'false' },
    text: isDirty ? 'Unsaved changes' : 'Saved',
  });

  const saveMemoryBtn = el(doc, 'button', {
    className: 'btn btn-accent',
    attrs: {
      type: 'button',
      disabled: !isDirty || callbacks.memorySaving ? true : undefined,
    },
    dataset: { action: 'save-memory' },
    text: callbacks.memorySaving ? 'Saving…' : 'Save',
    on: { click: () => callbacks.onSaveMemory(memoryTextarea.value) },
  });

  memoryTextarea.addEventListener('input', () => {
    const nextDirty = memoryTextarea.value !== callbacks.memory;
    dirtyBadge.textContent = nextDirty ? 'Unsaved changes' : 'Saved';
    dirtyBadge.dataset.dirty = nextDirty ? 'true' : 'false';
    dirtyBadge.classList.toggle('is-dirty', nextDirty);
    if (nextDirty && !callbacks.memorySaving) {
      saveMemoryBtn.removeAttribute('disabled');
      saveMemoryBtn.disabled = false;
    } else if (!nextDirty) {
      saveMemoryBtn.setAttribute('disabled', '');
      saveMemoryBtn.disabled = true;
    }
    callbacks.onMemoryDraftChange(memoryTextarea.value);
  });

  const metaParts: string[] = [];
  if (callbacks.memoryRevision) {
    metaParts.push(`Revision ${callbacks.memoryRevision}`);
  }
  if (callbacks.memoryOrigin) {
    metaParts.push(`origin: ${callbacks.memoryOrigin}`);
  }
  if (callbacks.memoryObservedAt) {
    metaParts.push(`updated ${callbacks.memoryObservedAt}`);
  }

  const chatMemoryControl =
    callbacks.activeContext && callbacks.onToggleChatMemory
      ? el(
          doc,
          'div',
          { className: 'memory-chat-policy', dataset: { field: 'chat-memory-policy' } },
          el(
            doc,
            'div',
            { className: 'settings-row' },
            el(doc, 'span', {
              text: callbacks.activeContext.memory
                ? 'Shared memory for this conversation: On'
                : 'Shared memory for this conversation: Off',
            }),
            el(doc, 'button', {
              className: 'btn btn-secondary',
              attrs: {
                type: 'button',
                'aria-pressed': callbacks.activeContext.memory ? 'true' : 'false',
              },
              dataset: { action: 'toggle-chat-memory' },
              text: callbacks.activeContext.memory
                ? 'Turn off for this chat'
                : 'Turn on for this chat',
              on: {
                click: () =>
                  callbacks.onToggleChatMemory?.(!callbacks.activeContext!.memory),
              },
            }),
          ),
          el(doc, 'p', {
            className: 'section-hint',
            text: 'Turning off shared memory omits memory.md from future prompts and disables memory tools for this conversation. It does not retract earlier messages or sandbox ordinary user-level tools — start a new chat for separate context.',
          }),
        )
      : null;

  const profileConflicts = callbacks.profileConflicts ?? [];
  const profileConflictsPanel =
    profileConflicts.length > 0
      ? el(
          doc,
          'div',
          {
            className: 'inline-alert inline-alert--accent memory-profile-conflicts',
            dataset: { panel: 'memory-profile-conflicts' },
          },
          el(doc, 'strong', {
            text: 'Possible conflicts between notes and refreshed machine profile:',
          }),
          el(
            doc,
            'ul',
            { className: 'memory-conflict-list' },
            ...profileConflicts.map((c) =>
              el(doc, 'li', {
                text: `${c.field}: note says "${c.noteExcerpt}" (${c.noteObservedAt ?? 'undated'}) vs refreshed profile "${c.profileValue}" (collected ${c.profileCollectedAt})`,
              }),
            ),
          ),
          el(doc, 'p', {
            className: 'section-hint',
            text: 'Tilde never deletes free-form notes automatically. Review and edit manually if outdated.',
          }),
        )
      : null;

  const conflictPanel = callbacks.memoryConflict
    ? el(
        doc,
        'div',
        {
          className: 'inline-alert inline-alert--accent memory-revision-conflict',
          attrs: { role: 'alert' },
          dataset: { panel: 'memory-revision-conflict' },
        },
        el(doc, 'p', {
          text: `memory.md changed before your edit was saved (latest revision ${callbacks.memoryConflict.currentRevision}). Both versions have been kept.`,
        }),
        el(doc, 'pre', {
          className: 'memory-conflict-preview',
          text: callbacks.memoryConflict.currentContent || '(empty)',
        }),
        callbacks.onResolveMemoryConflict
          ? el(
              doc,
              'div',
              { className: 'settings-actions-row' },
              el(doc, 'button', {
                className: 'btn btn-accent',
                attrs: { type: 'button' },
                dataset: { action: 'memory-conflict-keep-mine' },
                text: 'Keep my proposed text',
                on: { click: () => callbacks.onResolveMemoryConflict?.('keep-mine') },
              }),
              el(doc, 'button', {
                className: 'btn btn-secondary',
                attrs: { type: 'button' },
                dataset: { action: 'memory-conflict-use-latest' },
                text: 'Use latest from disk',
                on: { click: () => callbacks.onResolveMemoryConflict?.('use-latest') },
              }),
            )
          : null,
      )
    : null;

  const historyList = callbacks.memoryHistory ?? [];
  const historyPanel = el(
    doc,
    'div',
    { className: 'memory-history-panel', dataset: { panel: 'memory-history' } },
    el(
      doc,
      'div',
      { className: 'settings-section-header' },
      el(doc, 'h4', { className: 'section-subheading', text: 'Revision history' }),
      callbacks.onLoadMemoryHistory
        ? el(doc, 'button', {
            className: 'btn btn-ghost',
            attrs: {
              type: 'button',
              disabled: callbacks.memoryHistoryLoading ? true : undefined,
            },
            dataset: { action: 'load-memory-history' },
            text: callbacks.memoryHistoryLoading ? 'Loading…' : 'Refresh history',
            on: { click: () => callbacks.onLoadMemoryHistory?.() },
          })
        : null,
    ),
    el(doc, 'p', {
      className: 'section-hint',
      text: 'Up to 20 revisions or 2 MiB of history are kept locally (excluded from model context). Clearing current notes keeps history available for undo; existing backups may still contain older notes.',
    }),
    historyList.length > 0
      ? el(
          doc,
          'ul',
          { className: 'memory-history-list' },
          ...historyList.map((rev) =>
            el(
              doc,
              'li',
              { className: 'memory-history-item', dataset: { revision: rev.revision } },
              el(doc, 'span', {
                className: 'memory-history-meta',
                text: `${rev.revision} · ${rev.origin} · ${rev.observedAt} (${rev.byteLength} B)${rev.isCurrent ? ' · current' : ''}`,
              }),
              el(
                doc,
                'div',
                { className: 'memory-history-actions' },
                callbacks.onPreviewMemoryRevision
                  ? el(doc, 'button', {
                      className: 'btn btn-ghost',
                      attrs: { type: 'button' },
                      dataset: { action: 'preview-memory-revision', revision: rev.revision },
                      text: 'Preview',
                      on: { click: () => callbacks.onPreviewMemoryRevision?.(rev.revision) },
                    })
                  : null,
                callbacks.onUndoMemoryRevision && !rev.isCurrent
                  ? el(doc, 'button', {
                      className: 'btn btn-secondary',
                      attrs: { type: 'button' },
                      dataset: { action: 'undo-memory-revision', revision: rev.revision },
                      text: 'Undo to here',
                      on: { click: () => callbacks.onUndoMemoryRevision?.(rev.revision) },
                    })
                  : null,
              ),
            ),
          ),
        )
      : el(doc, 'p', {
          className: 'section-hint',
          text: 'No retained revisions loaded yet.',
        }),
    callbacks.previewRevision
      ? el(
          doc,
          'div',
          { className: 'memory-revision-preview', dataset: { panel: 'memory-revision-preview' } },
          el(doc, 'p', {
            className: 'section-hint',
            text: `Previewing ${callbacks.previewRevision.meta.revision} (${callbacks.previewRevision.meta.origin}, ${callbacks.previewRevision.meta.observedAt}):`,
          }),
          el(doc, 'pre', {
            className: 'memory-preview-text',
            text: callbacks.previewRevision.content || '(empty)',
          }),
        )
      : null,
  );

  return el(
    doc,
    'section',
    { className: 'settings-section', attrs: { 'aria-label': 'Living memory' } },
    el(
      doc,
      'div',
      { className: 'settings-section-header' },
      el(doc, 'h3', { className: 'section-heading', text: 'Living memory (memory.md)' }),
      dirtyBadge,
    ),
    metaParts.length > 0
      ? el(doc, 'p', { className: 'section-hint', text: metaParts.join(' · ') })
      : null,
    chatMemoryControl,
    profileConflictsPanel,
    conflictPanel,
    memoryTextarea,
    callbacks.memoryError
      ? el(doc, 'p', {
          className: 'inline-alert inline-alert--accent',
          attrs: { role: 'alert' },
          text: callbacks.memoryError,
        })
      : null,
    el(
      doc,
      'div',
      { className: 'settings-actions-row' },
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'reload-memory' },
        text: 'Reload',
        on: { click: () => callbacks.onReloadMemory() },
      }),
      callbacks.onClearMemory
        ? el(doc, 'button', {
            className: 'btn btn-ghost',
            attrs: { type: 'button' },
            dataset: { action: 'clear-memory' },
            text: 'Clear notes',
            on: { click: () => callbacks.onClearMemory?.() },
          })
        : null,
      callbacks.onClearMemoryHistory
        ? el(doc, 'button', {
            className: 'btn btn-ghost',
            attrs: { type: 'button' },
            dataset: { action: 'clear-memory-history' },
            text: 'Clear history',
            on: { click: () => callbacks.onClearMemoryHistory?.() },
          })
        : null,
      saveMemoryBtn,
    ),
    historyPanel,
  );
}
