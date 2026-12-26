import { SelectList, type SelectItem } from '@earendil-works/pi-tui';
import type { ConversationSummary, TaskSummary } from '@tilde/protocol';
import { statusLabel } from '../format.js';
import { sanitizeSingleLine, type TuiTheme } from './theme.js';

const SWITCHER_MAX_VISIBLE = 10;

function taskMarker(status: TaskSummary['status']): string {
  switch (status) {
    case 'running':
      return '●';
    case 'awaiting_plan':
    case 'awaiting_elevation':
      return '◆';
    case 'idle':
    case 'error':
      return '·';
  }
}

function conversationPriority(conv: ConversationSummary): number {
  if (conv.status === 'awaiting_plan' || conv.status === 'awaiting_elevation') return 0;
  if (conv.status === 'running') return 1;
  if (conv.pinnedAt) return 2;
  return 3;
}

function compareConversations(a: ConversationSummary, b: ConversationSummary): number {
  const pa = conversationPriority(a);
  const pb = conversationPriority(b);
  if (pa !== pb) return pa - pb;
  if (pa === 2 && a.pinnedAt && b.pinnedAt && a.pinnedAt !== b.pinnedAt) {
    return b.pinnedAt.localeCompare(a.pinnedAt);
  }
  const aMs = Date.parse(a.updatedAt);
  const bMs = Date.parse(b.updatedAt);
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return bMs - aMs;
  }
  return b.updatedAt.localeCompare(a.updatedAt);
}

export function buildSwitcherItems(
  tasks: TaskSummary[],
  conversations: ConversationSummary[],
  options?: { query?: string; archived?: boolean },
): SelectItem[] {
  const query = (options?.query ?? '').trim().toLowerCase();
  const archived = Boolean(options?.archived);
  const items: SelectItem[] = archived ? [] : [{ value: 'new', label: '+ New conversation' }];
  const convById = new Map(conversations.map((c) => [c.id, c]));
  const seenIds = new Set<string>();

  const matchesQuery = (title: string, preview?: string): boolean => {
    if (!query) return true;
    return (
      title.toLowerCase().includes(query) ||
      (preview?.toLowerCase().includes(query) ?? false)
    );
  };

  if (!archived) {
    for (const task of tasks) {
      const conv = convById.get(task.conversationId);
      if (conv?.archivedAt) continue;
      const title = conv?.title ?? task.title;
      if (!matchesQuery(title, conv?.lastMessagePreview)) continue;
      seenIds.add(task.conversationId);
      const id = sanitizeSingleLine(task.conversationId);
      const safeTitle = sanitizeSingleLine(title || '(untitled)');
      items.push({
        value: task.conversationId,
        label: `#${id} ${safeTitle}`,
        description: `${taskMarker(task.status)} ${statusLabel(task.status)}`,
      });
    }
  }

  const remaining = conversations
    .filter((conversation) => {
      if (seenIds.has(conversation.id)) return false;
      if (archived ? !conversation.archivedAt : Boolean(conversation.archivedAt)) return false;
      return matchesQuery(conversation.title, conversation.lastMessagePreview);
    })
    .sort(compareConversations);

  for (const conversation of remaining) {
    const id = sanitizeSingleLine(conversation.id);
    const title = sanitizeSingleLine(conversation.title || '(untitled)');
    const tags: string[] = [];
    if (conversation.pinnedAt) tags.push('pinned');
    if (conversation.archivedAt) tags.push('archived');
    tags.push(statusLabel(conversation.status));
    items.push({
      value: conversation.id,
      label: `#${id} ${title}`,
      description: tags.join(' · '),
    });
  }

  return items;
}

export function createSwitcher(
  items: SelectItem[],
  theme: TuiTheme,
  onSelect: (value: string) => void,
  onCancel: () => void,
  maxVisible = SWITCHER_MAX_VISIBLE,
): SelectList {
  const list = new SelectList(items, Math.min(maxVisible, SWITCHER_MAX_VISIBLE), theme.selectList);
  list.onSelect = (item) => onSelect(item.value);
  list.onCancel = onCancel;
  return list;
}
