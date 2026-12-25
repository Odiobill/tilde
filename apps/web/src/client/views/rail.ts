import type { ConversationPageFilter, ConversationStatus, ConversationSummary } from '@tilde/protocol';
import { el } from '../dom.js';
import type { WebAppState } from '../state.js';

export interface RailCallbacks {
  onSelectConversation(id: string): void;
  onNewConversation(): void;
  onClose(): void;
  onSearchChange?(query: string): void;
  onFilterChange?(filter: ConversationPageFilter): void;
  onLoadMore?(): void;
  onRenameConversation?(conv: ConversationSummary, nextTitle: string): void;
  onTogglePin?(conv: ConversationSummary): void;
  onToggleArchive?(conv: ConversationSummary): void;
  onExportConversation?(conv: ConversationSummary, format: 'markdown' | 'json'): void;
  renamingConversationId?: string;
  onStartRename?(id: string | undefined): void;
}

interface RailEntry {
  conversationId: string;
  title: string;
  status: ConversationStatus;
  updatedAt: string;
  pinnedAt?: string;
  archivedAt?: string;
  summary?: ConversationSummary;
}

function isActiveTaskStatus(status: ConversationStatus): boolean {
  return (
    status === 'running' ||
    status === 'awaiting_plan' ||
    status === 'awaiting_elevation'
  );
}

function indicatorClassForStatus(status: ConversationStatus): string {
  switch (status) {
    case 'running':
      return 'status-dot status-dot--sage';
    case 'awaiting_plan':
    case 'awaiting_elevation':
      return 'status-dot status-dot--terracotta';
    case 'error':
      return 'status-dot status-dot--error';
    case 'idle':
      return 'status-dot status-dot--idle';
  }
}

function statusLabelForEntry(entry: RailEntry): string | undefined {
  switch (entry.status) {
    case 'running':
      return 'Running';
    case 'awaiting_plan':
      return 'Plan Check';
    case 'awaiting_elevation':
      return 'Awaiting elevation';
    case 'error':
      return 'Error';
    case 'idle':
      if (entry.archivedAt) return 'Archived';
      if (entry.pinnedAt) return 'Pinned';
      return undefined;
  }
}

function collectActiveTasks(state: WebAppState): RailEntry[] {
  if (state.conversationsFilter === 'archived') {
    return [];
  }
  const convById = new Map(state.conversations.map((c) => [c.id, c]));
  const byId = new Map<string, RailEntry>();

  for (const task of state.tasks) {
    if (!isActiveTaskStatus(task.status)) {
      continue;
    }
    const conv = convById.get(task.conversationId);
    if (conv?.archivedAt) {
      continue;
    }
    byId.set(task.conversationId, {
      conversationId: task.conversationId,
      title: conv?.title ?? task.title,
      status: task.status,
      updatedAt: task.updatedAt,
      pinnedAt: conv?.pinnedAt,
      archivedAt: conv?.archivedAt,
      summary: conv,
    });
  }

  for (const conv of state.conversations) {
    if (conv.archivedAt || !isActiveTaskStatus(conv.status) || byId.has(conv.id)) {
      continue;
    }
    byId.set(conv.id, {
      conversationId: conv.id,
      title: conv.title,
      status: conv.status,
      updatedAt: conv.updatedAt,
      pinnedAt: conv.pinnedAt,
      archivedAt: conv.archivedAt,
      summary: conv,
    });
  }

  const bucketOrder = state.capabilities.includes('workspace.pages');
  return Array.from(byId.values()).sort((a, b) => {
    if (bucketOrder) {
      const aAttn = a.status === 'awaiting_plan' || a.status === 'awaiting_elevation' ? 0 : 1;
      const bAttn = b.status === 'awaiting_plan' || b.status === 'awaiting_elevation' ? 0 : 1;
      if (aAttn !== bAttn) return aAttn - bAttn;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

function renderRailItem(
  doc: Document,
  entry: RailEntry,
  isCurrent: boolean,
  variant: 'task' | 'conversation',
  supportsPreferences: boolean,
  supportsExports: boolean,
  callbacks: RailCallbacks,
): HTMLLIElement {
  const statusLabel = statusLabelForEntry(entry);
  const conv = entry.summary;
  const isRenaming = callbacks.renamingConversationId === entry.conversationId;

  if (isRenaming && conv && callbacks.onRenameConversation) {
    const input = el(doc, 'input', {
      className: 'input rail-rename-input',
      attrs: {
        type: 'text',
        'aria-label': 'Rename conversation',
        'data-field': `rename-${entry.conversationId}`,
      },
    });
    input.value = entry.title;
    const saveRename = (): void => {
      const trimmed = input.value.trim();
      if (trimmed.length > 0) {
        callbacks.onRenameConversation?.(conv, trimmed);
      }
      callbacks.onStartRename?.(undefined);
    };
    const form = el(
      doc,
      'form',
      {
        className: 'rail-rename-form',
        on: {
          submit: (event: Event) => {
            event.preventDefault();
            saveRename();
          },
        },
      },
      input,
      el(doc, 'button', {
        className: 'btn btn-secondary rail-action-btn',
        attrs: { type: 'submit' },
        text: 'Save',
      }),
      el(doc, 'button', {
        className: 'btn btn-secondary rail-action-btn',
        attrs: { type: 'button' },
        text: 'Cancel',
        on: { click: () => callbacks.onStartRename?.(undefined) },
      }),
    );
    return el(doc, 'li', { className: 'rail-entry' }, form);
  }

  const button = el(
    doc,
    'button',
    {
      className: variant === 'task' ? 'rail-item rail-item--task' : 'rail-item',
      attrs: {
        type: 'button',
        'aria-current': isCurrent ? 'true' : undefined,
      },
      dataset: {
        conversationId: entry.conversationId,
        status: entry.status,
        ...(entry.pinnedAt ? { pinned: 'true' } : {}),
        ...(entry.archivedAt ? { archived: 'true' } : {}),
      },
      on: {
        click: () => callbacks.onSelectConversation(entry.conversationId),
      },
    },
    el(doc, 'span', {
      className: indicatorClassForStatus(entry.status),
      attrs: { 'aria-hidden': 'true' },
    }),
    el(
      doc,
      'span',
      { className: 'rail-item-body' },
      el(doc, 'span', { className: 'rail-item-title', text: entry.title || 'Untitled conversation' }),
      statusLabel ? el(doc, 'span', { className: 'rail-item-meta', text: statusLabel }) : null,
    ),
  );

  const hasActions =
    conv &&
    (callbacks.onStartRename ||
      callbacks.onTogglePin ||
      callbacks.onToggleArchive ||
      callbacks.onExportConversation);
  const archiveBlocked = !entry.archivedAt && isActiveTaskStatus(entry.status);
  const prefDisabledReason = !supportsPreferences ? 'Requires Tilde 0.3 daemon' : undefined;
  const exportDisabledReason = !supportsExports ? 'Export requires Tilde 0.3 daemon' : undefined;
  const archiveDisabledReason =
    prefDisabledReason ??
    (archiveBlocked ? 'Finish or resolve active work before archiving' : undefined);

  const actionsBar = hasActions
    ? el(
        doc,
        'div',
        { className: 'rail-item-actions' },
        callbacks.onStartRename
          ? el(doc, 'button', {
              className: 'rail-action-btn',
              attrs: {
                type: 'button',
                'aria-label': `Rename ${entry.title || 'conversation'}`,
                disabled: prefDisabledReason ? true : undefined,
                title: prefDisabledReason,
              },
              dataset: { action: 'rename', conversationId: entry.conversationId },
              text: 'Rename',
              on: { click: () => callbacks.onStartRename?.(entry.conversationId) },
            })
          : null,
        callbacks.onTogglePin && !entry.archivedAt
          ? el(doc, 'button', {
              className: 'rail-action-btn',
              attrs: {
                type: 'button',
                'aria-label': `${entry.pinnedAt ? 'Unpin' : 'Pin'} ${entry.title || 'conversation'}`,
                disabled: prefDisabledReason ? true : undefined,
                title: prefDisabledReason,
              },
              dataset: { action: 'pin', conversationId: entry.conversationId },
              text: entry.pinnedAt ? 'Unpin' : 'Pin',
              on: { click: () => callbacks.onTogglePin?.(conv) },
            })
          : null,
        callbacks.onToggleArchive
          ? el(doc, 'button', {
              className: 'rail-action-btn',
              attrs: {
                type: 'button',
                'aria-label': `${entry.archivedAt ? 'Restore' : 'Archive'} ${entry.title || 'conversation'}`,
                disabled: archiveDisabledReason ? true : undefined,
                title: archiveDisabledReason,
              },
              dataset: { action: 'archive', conversationId: entry.conversationId },
              text: entry.archivedAt ? 'Restore' : 'Archive',
              on: { click: () => callbacks.onToggleArchive?.(conv) },
            })
          : null,
        callbacks.onExportConversation
          ? el(doc, 'button', {
              className: 'rail-action-btn',
              attrs: {
                type: 'button',
                'aria-label': `Export ${entry.title || 'conversation'} as Markdown`,
                disabled: exportDisabledReason ? true : undefined,
                title:
                  exportDisabledReason ??
                  'Download Markdown transcript (omits raw tool output)',
              },
              dataset: { action: 'export', conversationId: entry.conversationId },
              text: 'Export',
              on: { click: () => callbacks.onExportConversation?.(conv, 'markdown') },
            })
          : null,
        callbacks.onExportConversation
          ? el(doc, 'button', {
              className: 'rail-action-btn',
              attrs: {
                type: 'button',
                'aria-label': `Export ${entry.title || 'conversation'} as JSON`,
                disabled: exportDisabledReason ? true : undefined,
                title:
                  exportDisabledReason ??
                  'Download versioned JSON transcript (omits raw tool output)',
              },
              dataset: { action: 'export-json', conversationId: entry.conversationId },
              text: 'JSON',
              on: { click: () => callbacks.onExportConversation?.(conv, 'json') },
            })
          : null,
      )
    : null;

  return el(doc, 'li', { className: 'rail-entry' }, button, actionsBar);
}

/**
 * Renders the collapsible History & Tasks rail with search, archive view,
 * active/paused tasks above pinned and recent conversations, and preference controls.
 */
export function renderRail(
  doc: Document,
  state: WebAppState,
  callbacks: RailCallbacks,
): HTMLElement {
  const supportsPreferences = state.capabilities.includes('workspace.preferences');
  const supportsExports = state.capabilities.includes('workspace.exports');
  const activeTasks = collectActiveTasks(state);
  const activeTaskIds = new Set(activeTasks.map((item) => item.conversationId));
  const queryLower = state.conversationsQuery.trim().toLowerCase();

  const matchesQuery = (conv: ConversationSummary): boolean => {
    if (!queryLower) return true;
    return (
      conv.title.toLowerCase().includes(queryLower) ||
      (conv.lastMessagePreview?.toLowerCase().includes(queryLower) ?? false)
    );
  };

  const remainingConversations: RailEntry[] = state.conversations
    .filter((conv) => !activeTaskIds.has(conv.id) && matchesQuery(conv))
    .map((conv) => ({
      conversationId: conv.id,
      title: conv.title,
      status: conv.status,
      updatedAt: conv.updatedAt,
      pinnedAt: conv.pinnedAt,
      archivedAt: conv.archivedAt,
      summary: conv,
    }));

  const header = el(
    doc,
    'div',
    { className: 'rail-header' },
    el(doc, 'h2', { className: 'rail-title', text: 'History & tasks' }),
    el(doc, 'button', {
      className: 'icon-btn rail-close',
      attrs: {
        type: 'button',
        'aria-label': 'Close history and tasks',
      },
      text: '×',
      on: {
        click: () => callbacks.onClose(),
      },
    }),
  );

  const newButton = el(doc, 'button', {
    className: 'btn btn-primary rail-new-btn',
    attrs: { type: 'button' },
    text: 'New conversation',
    on: {
      click: () => callbacks.onNewConversation(),
    },
  });

  const searchInput = callbacks.onSearchChange
    ? el(doc, 'input', {
        className: 'input rail-search',
        attrs: {
          type: 'search',
          placeholder: 'Search chats…',
          'aria-label': 'Search conversations',
          'data-field': 'rail-search',
        },
      })
    : null;
  if (searchInput) {
    searchInput.value = state.conversationsQuery;
    searchInput.addEventListener('input', () => {
      callbacks.onSearchChange?.(searchInput.value);
    });
  }

  const filterBar = callbacks.onFilterChange
    ? el(
        doc,
        'div',
        { className: 'rail-filters', attrs: { role: 'group', 'aria-label': 'Conversation filter' } },
        el(doc, 'button', {
          className:
            state.conversationsFilter !== 'archived'
              ? 'rail-filter-btn is-active'
              : 'rail-filter-btn',
          attrs: {
            type: 'button',
            'aria-pressed': state.conversationsFilter !== 'archived' ? 'true' : 'false',
          },
          dataset: { filter: 'all' },
          text: 'All',
          on: { click: () => callbacks.onFilterChange?.('all') },
        }),
        el(doc, 'button', {
          className:
            state.conversationsFilter === 'archived'
              ? 'rail-filter-btn is-active'
              : 'rail-filter-btn',
          attrs: {
            type: 'button',
            'aria-pressed': state.conversationsFilter === 'archived' ? 'true' : 'false',
          },
          dataset: { filter: 'archived' },
          text: 'Archived',
          on: { click: () => callbacks.onFilterChange?.('archived') },
        }),
      )
    : null;

  const indexingNotice = state.conversationsIndexing
    ? el(doc, 'p', {
        className: 'rail-indexing',
        attrs: { role: 'status' },
        text: 'Indexing history… showing available results.',
      })
    : null;

  const tasksSection =
    activeTasks.length > 0 && !queryLower
      ? el(
          doc,
          'section',
          {
            className: 'rail-section rail-tasks',
            dataset: { section: 'tasks' },
            attrs: { 'aria-label': 'Active and paused tasks' },
          },
          el(doc, 'h3', { className: 'rail-section-title', text: 'Active & paused' }),
          el(
            doc,
            'ul',
            { className: 'rail-list' },
            ...activeTasks.map((entry) =>
              renderRailItem(
                doc,
                entry,
                entry.conversationId === state.activeConversationId,
                'task',
                supportsPreferences,
                supportsExports,
                callbacks,
              ),
            ),
          ),
        )
      : null;

  const listTitle =
    state.conversationsFilter === 'archived'
      ? 'Archived conversations'
      : 'Recent conversations';
  const emptyText =
    state.conversationsFilter === 'archived'
      ? 'No archived conversations.'
      : queryLower
        ? 'No matching conversations.'
        : 'No recent conversations yet.';

  const loadMoreButton =
    state.conversationsLater && callbacks.onLoadMore
      ? el(doc, 'button', {
          className: 'btn btn-secondary rail-load-more',
          attrs: { type: 'button' },
          dataset: { action: 'load-more-conversations' },
          text: 'Load more',
          on: { click: () => callbacks.onLoadMore?.() },
        })
      : null;

  const recentSection = el(
    doc,
    'section',
    {
      className: 'rail-section rail-conversations',
      dataset: { section: 'conversations' },
      attrs: { 'aria-label': listTitle },
    },
    el(doc, 'h3', { className: 'rail-section-title', text: listTitle }),
    remainingConversations.length > 0
      ? el(
          doc,
          'ul',
          { className: 'rail-list' },
          ...remainingConversations.map((entry) =>
            renderRailItem(
              doc,
              entry,
              entry.conversationId === state.activeConversationId,
              'conversation',
              supportsPreferences,
              supportsExports,
              callbacks,
            ),
          ),
        )
      : el(doc, 'p', { className: 'rail-empty', text: emptyText }),
    loadMoreButton,
  );

  return el(
    doc,
    'aside',
    {
      className: 'rail',
      attrs: { 'aria-label': 'History and tasks' },
      dataset: { open: state.railOpen ? 'true' : 'false' },
    },
    header,
    newButton,
    searchInput,
    filterBar,
    indexingNotice,
    tasksSection,
    recentSection,
  );
}
