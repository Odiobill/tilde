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

function compareUpdatedDesc(a: ConversationSummary, b: ConversationSummary): number {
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
): SelectItem[] {
  const items: SelectItem[] = [{ value: 'new', label: '+ New conversation' }];
  const taskIds = new Set<string>();

  for (const task of tasks) {
    taskIds.add(task.conversationId);
    const id = sanitizeSingleLine(task.conversationId);
    const title = sanitizeSingleLine(task.title || '(untitled)');
    items.push({
      value: task.conversationId,
      label: `#${id} ${title}`,
      description: `${taskMarker(task.status)} ${statusLabel(task.status)}`,
    });
  }

  const remaining = conversations
    .filter((conversation) => !taskIds.has(conversation.id))
    .sort(compareUpdatedDesc);

  for (const conversation of remaining) {
    const id = sanitizeSingleLine(conversation.id);
    const title = sanitizeSingleLine(conversation.title || '(untitled)');
    items.push({
      value: conversation.id,
      label: `#${id} ${title}`,
      description: statusLabel(conversation.status),
    });
  }

  return items;
}

export function createSwitcher(
  items: SelectItem[],
  theme: TuiTheme,
  onSelect: (value: string) => void,
  onCancel: () => void,
): SelectList {
  const list = new SelectList(items, SWITCHER_MAX_VISIBLE, theme.selectList);
  list.onSelect = (item) => onSelect(item.value);
  list.onCancel = onCancel;
  return list;
}
