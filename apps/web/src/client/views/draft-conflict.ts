import type { Draft } from '@tilde/protocol';
import { el } from '../dom.js';
import type { DraftConflictInfo } from '../drafts.js';

export type DraftConflictChoice = 'mine' | 'saved' | 'copy';

export interface DraftConflictCallbacks {
  onResolve(choice: DraftConflictChoice, saved: Draft): void;
}

export interface DraftDisclosureCallbacks {
  onAccept(): void;
  onDisable(): void;
  onDiscard(): void;
}

/**
 * Renders a calm conflict review banner presenting both the local draft and the
 * daemon-saved draft with explicit Keep mine / Use saved / Copy both actions.
 * Never merges silently or submits automatically.
 */
export function renderDraftConflictBanner(
  doc: Document,
  conflict: DraftConflictInfo,
  callbacks: DraftConflictCallbacks,
): HTMLElement {
  return el(
    doc,
    'section',
    {
      className: 'draft-conflict-banner panel',
      attrs: { role: 'alert', 'aria-label': 'Draft conflict' },
      dataset: { conversationId: conflict.conversationId },
    },
    el(doc, 'h3', {
      className: 'draft-conflict-title',
      text: 'This draft was edited on another device',
    }),
    el(doc, 'p', {
      className: 'draft-conflict-hint',
      text: 'Choose how to continue. Nothing is merged or sent automatically.',
    }),
    el(
      doc,
      'div',
      { className: 'draft-conflict-versions' },
      el(
        doc,
        'div',
        { className: 'draft-conflict-pane' },
        el(doc, 'span', { className: 'draft-conflict-label', text: 'Your local draft' }),
        el(doc, 'pre', { className: 'draft-conflict-text', text: conflict.localText }),
      ),
      el(
        doc,
        'div',
        { className: 'draft-conflict-pane' },
        el(doc, 'span', {
          className: 'draft-conflict-label',
          text: `Saved draft (${conflict.saved.editedAt})`,
        }),
        el(doc, 'pre', { className: 'draft-conflict-text', text: conflict.saved.text }),
      ),
    ),
    el(
      doc,
      'div',
      { className: 'draft-conflict-actions' },
      el(doc, 'button', {
        className: 'btn btn-accent',
        attrs: { type: 'button' },
        dataset: { choice: 'mine' },
        text: 'Keep mine',
        on: { click: () => callbacks.onResolve('mine', conflict.saved) },
      }),
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button' },
        dataset: { choice: 'saved' },
        text: 'Use saved',
        on: { click: () => callbacks.onResolve('saved', conflict.saved) },
      }),
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button' },
        dataset: { choice: 'copy' },
        text: 'Copy both',
        on: { click: () => callbacks.onResolve('copy', conflict.saved) },
      }),
    ),
  );
}

/**
 * Explains cross-device draft storage before the first daemon save and offers opt-out or discard.
 */
export function renderDraftDisclosureBanner(
  doc: Document,
  callbacks: DraftDisclosureCallbacks,
): HTMLElement {
  return el(
    doc,
    'section',
    {
      className: 'draft-disclosure-banner panel',
      attrs: { role: 'status', 'aria-label': 'Saved drafts notice' },
    },
    el(doc, 'p', {
      className: 'draft-disclosure-text',
      text: 'Saved drafts are stored on your Tilde daemon so another signed-in device can resume them. Prompts are never stored in browser storage.',
    }),
    el(
      doc,
      'div',
      { className: 'draft-conflict-actions' },
      el(doc, 'button', {
        className: 'btn btn-accent',
        attrs: { type: 'button' },
        dataset: { action: 'accept-drafts' },
        text: 'Save drafts',
        on: { click: () => callbacks.onAccept() },
      }),
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button' },
        dataset: { action: 'disable-drafts' },
        text: 'Disable persistent drafts',
        on: { click: () => callbacks.onDisable() },
      }),
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button' },
        dataset: { action: 'discard-draft' },
        text: 'Discard',
        on: { click: () => callbacks.onDiscard() },
      }),
    ),
  );
}
