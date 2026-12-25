import type {
  Destination,
  ModelSwitchDisclosureCategory,
} from '@tilde/protocol';
import { el } from '../dom.js';

export interface ContextReviewModel {
  conversationId: string;
  conversationTitle?: string;
  from: Destination;
  to: Destination;
  categories: ModelSwitchDisclosureCategory[];
  messageCount: number;
  memoryEnabled: boolean;
  skillsEnabled: boolean;
  priorRoutingUnknown?: boolean;
  staleDraftNotice?: string;
  token?: string;
  expiresAt?: string;
  nextContextRevision?: string;
  needsRefresh?: boolean;
  busy?: boolean;
  error?: string;
}

export interface ContextReviewCallbacks {
  onStartNewChat(): void;
  onConfirmSwitch(): void;
  onRefreshReview?(): void;
  onCancel(): void;
}

function formatDestination(dest: Destination): string {
  const prov = dest.providerId || '(unset provider)';
  const model = dest.modelId || '(unset model)';
  const ep = dest.endpointId ? ` [${dest.endpointId}]` : '';
  return `${prov} / ${model}${ep}`;
}

function formatCategory(cat: ModelSwitchDisclosureCategory): string {
  switch (cat) {
    case 'messages':
      return 'earlier messages';
    case 'tool_results':
      return 'tool results';
    case 'machine_profile':
      return 'your machine profile';
    case 'shared_memory':
      return 'shared memory (memory.md)';
    case 'skills':
      return 'enabled skill catalog';
  }
}

/**
 * Renders the explicit destination/context change review dialog with:
 * - Start a new chat (copies zero prior messages, tool results, or drafts)
 * - Share this history and switch (commits reviewed switch or acknowledges updated context)
 * - Cancel (preserves prior selection and draft)
 */
export function renderContextReviewModal(
  doc: Document,
  review: ContextReviewModel,
  callbacks: ContextReviewCallbacks,
): HTMLElement {
  const titleText = review.conversationTitle
    ? `Change destination for “${review.conversationTitle}”?`
    : 'Review destination change';

  const disclosureSummary =
    review.categories.length > 0
      ? `The new provider may receive ${review.categories.map(formatCategory).join(', ')}.`
      : 'The new provider will receive future turns in this conversation.';

  const policySummary = [
    `Shared memory is ${review.memoryEnabled ? 'on' : 'off'} for this chat.`,
    `Skills are ${review.skillsEnabled ? 'on' : 'off'} for this chat.`,
    review.messageCount > 0
      ? `${review.messageCount} existing message${review.messageCount === 1 ? '' : 's'} in history.`
      : 'No prior messages in history.',
  ].join(' ');

  const dialog = el(
    doc,
    'aside',
    {
      className: 'panel context-review-modal',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'context-review-title',
      },
      dataset: { panel: 'context-review', conversationId: review.conversationId },
    },
    el(doc, 'h2', {
      className: 'panel-title',
      id: 'context-review-title',
      text: titleText,
    }),
    review.staleDraftNotice
      ? el(doc, 'p', {
          className: 'inline-alert inline-alert--accent',
          attrs: { role: 'alert' },
          text: review.staleDraftNotice,
        })
      : null,
    review.priorRoutingUnknown
      ? el(doc, 'p', {
          className: 'section-hint',
          text: 'Prior destination routing for this conversation could not be verified. Review before sending existing history.',
        })
      : null,
    el(
      doc,
      'dl',
      { className: 'context-review-grid' },
      el(
        doc,
        'div',
        { className: 'profile-row' },
        el(doc, 'dt', { className: 'profile-term', text: 'From' }),
        el(doc, 'dd', {
          className: 'profile-desc',
          dataset: { field: 'context-review-from' },
          text: formatDestination(review.from),
        }),
      ),
      el(
        doc,
        'div',
        { className: 'profile-row' },
        el(doc, 'dt', { className: 'profile-term', text: 'To' }),
        el(doc, 'dd', {
          className: 'profile-desc',
          dataset: { field: 'context-review-to' },
          text: formatDestination(review.to),
        }),
      ),
    ),
    el(doc, 'p', { className: 'context-review-disclosure', text: disclosureSummary }),
    el(doc, 'p', { className: 'section-hint', text: policySummary }),
    el(doc, 'p', {
      className: 'section-hint',
      text: 'Starting a new chat copies no previous messages, tool output, or draft across the boundary.',
    }),
    review.error
      ? el(doc, 'p', {
          className: 'inline-alert inline-alert--accent',
          attrs: { role: 'alert' },
          text: review.error,
        })
      : null,
    el(
      doc,
      'div',
      { className: 'context-review-actions' },
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button', disabled: review.busy ? true : undefined },
        dataset: { action: 'context-review-new-chat' },
        text: 'Start a new chat',
        on: { click: () => callbacks.onStartNewChat() },
      }),
      review.needsRefresh && callbacks.onRefreshReview
        ? el(doc, 'button', {
            className: 'btn btn-accent',
            attrs: { type: 'button', disabled: review.busy ? true : undefined },
            dataset: { action: 'context-review-refresh' },
            text: 'Refresh review',
            on: { click: () => callbacks.onRefreshReview?.() },
          })
        : el(doc, 'button', {
            className: 'btn btn-accent',
            attrs: { type: 'button', disabled: review.busy ? true : undefined },
            dataset: { action: 'context-review-confirm' },
            text: review.busy ? 'Switching…' : 'Share this history and switch',
            on: { click: () => callbacks.onConfirmSwitch() },
          }),
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button', disabled: review.busy ? true : undefined },
        dataset: { action: 'context-review-cancel' },
        text: 'Cancel',
        on: { click: () => callbacks.onCancel() },
      }),
    ),
  );

  return el(
    doc,
    'div',
    { className: 'modal-backdrop context-review-backdrop', dataset: { open: 'true' } },
    dialog,
  );
}
