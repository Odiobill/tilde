import type { ConversationStatus } from '@tilde/protocol';
import { el } from '../dom.js';
import type { WebAppState } from '../state.js';

export interface RailCallbacks {
  onSelectConversation(id: string): void;
  onNewConversation(): void;
  onClose(): void;
}

interface RailEntry {
  conversationId: string;
  title: string;
  status: ConversationStatus;
  updatedAt: string;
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

function statusLabelForEntry(status: ConversationStatus): string | undefined {
  switch (status) {
    case 'running':
      return 'Running';
    case 'awaiting_plan':
      return 'Plan Check';
    case 'awaiting_elevation':
      return 'Awaiting elevation';
    case 'error':
      return 'Error';
    case 'idle':
      return undefined;
  }
}

function collectActiveTasks(state: WebAppState): RailEntry[] {
  const byId = new Map<string, RailEntry>();

  for (const task of state.tasks) {
    if (!isActiveTaskStatus(task.status)) {
      continue;
    }
    byId.set(task.conversationId, {
      conversationId: task.conversationId,
      title: task.title,
      status: task.status,
      updatedAt: task.updatedAt,
    });
  }

  for (const conv of state.conversations) {
    if (!isActiveTaskStatus(conv.status) || byId.has(conv.id)) {
      continue;
    }
    byId.set(conv.id, {
      conversationId: conv.id,
      title: conv.title,
      status: conv.status,
      updatedAt: conv.updatedAt,
    });
  }

  return Array.from(byId.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function renderRailItem(
  doc: Document,
  entry: RailEntry,
  isCurrent: boolean,
  variant: 'task' | 'conversation',
  onSelect: (id: string) => void,
): HTMLLIElement {
  const statusLabel = statusLabelForEntry(entry.status);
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
      },
      on: {
        click: () => onSelect(entry.conversationId),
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

  return el(doc, 'li', undefined, button);
}

/**
 * Renders the collapsible History & Tasks rail with active/paused tasks above recent conversations.
 */
export function renderRail(
  doc: Document,
  state: WebAppState,
  callbacks: RailCallbacks,
): HTMLElement {
  const activeTasks = collectActiveTasks(state);
  const activeTaskIds = new Set(activeTasks.map((item) => item.conversationId));
  const recentConversations: RailEntry[] = state.conversations
    .filter((conv) => !activeTaskIds.has(conv.id))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((conv) => ({
      conversationId: conv.id,
      title: conv.title,
      status: conv.status,
      updatedAt: conv.updatedAt,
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

  const tasksSection =
    activeTasks.length > 0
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
                callbacks.onSelectConversation,
              ),
            ),
          ),
        )
      : null;

  const recentSection = el(
    doc,
    'section',
    {
      className: 'rail-section rail-conversations',
      dataset: { section: 'conversations' },
      attrs: { 'aria-label': 'Recent conversations' },
    },
    el(doc, 'h3', { className: 'rail-section-title', text: 'Recent conversations' }),
    recentConversations.length > 0
      ? el(
          doc,
          'ul',
          { className: 'rail-list' },
          ...recentConversations.map((entry) =>
            renderRailItem(
              doc,
              entry,
              entry.conversationId === state.activeConversationId,
              'conversation',
              callbacks.onSelectConversation,
            ),
          ),
        )
      : el(doc, 'p', { className: 'rail-empty', text: 'No recent conversations yet.' }),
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
    tasksSection,
    recentSection,
  );
}
