import type {
  SkillDraft,
  SkillError,
  SkillWarning,
} from '@tilde/protocol';
import { el } from '../dom.js';

export interface SkillEditorState {
  draft: SkillDraft;
  name: string;
  description: string;
  assumptions: string;
  instructions: string;
  checks: string;
  expectedDigest: string;
  valid: boolean;
  dirty: boolean;
  isReplacement: boolean;
  diff?: string;
  errors: SkillError[];
  warnings: SkillWarning[];
  saving: boolean;
  errorMessage?: string;
}

export interface SkillEditorCallbacks {
  onFieldChange(
    field: 'name' | 'description' | 'assumptions' | 'instructions' | 'checks',
    value: string,
  ): void;
  onConsentDraft?(): void;
  onRevalidate(): void;
  onSave(enable: boolean): void;
  onDiscard(): void;
}

export function composeSkillMarkdown(state: {
  name: string;
  description: string;
  assumptions: string;
  instructions: string;
  checks: string;
}): string {
  const safeDesc = state.description.replace(/\r?\n/g, ' ').trim();
  const lines: string[] = [
    '---',
    `name: ${state.name.trim()}`,
    `description: ${JSON.stringify(safeDesc)}`,
    '---',
    '',
  ];
  if (state.assumptions.trim().length > 0) {
    lines.push('## Assumptions', '', state.assumptions.trim(), '');
  }
  lines.push('## Instructions', '', state.instructions.trim(), '');
  if (state.checks.trim().length > 0) {
    lines.push('## Checks', '', state.checks.trim(), '');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

export function renderSkillEditorModal(
  doc: Document,
  state: SkillEditorState,
  callbacks: SkillEditorCallbacks,
): HTMLElement {
  const saveDisabled = state.saving || state.dirty || !state.valid;

  const digestMeta = el(doc, 'p', {
    className: 'skill-meta',
    text: `Reviewed digest: ${state.expectedDigest.slice(0, 27)}${state.dirty ? ' (edited — revalidate before saving)' : ''}`,
  });

  const saveDisabledBtn = el(doc, 'button', {
    className: 'btn btn-secondary',
    attrs: { type: 'button', disabled: saveDisabled ? true : undefined },
    dataset: { action: 'skill-editor-save-disabled' },
    text: 'Save disabled',
    on: { click: () => callbacks.onSave(false) },
  });

  const saveEnableBtn = el(doc, 'button', {
    className: 'btn btn-primary',
    attrs: { type: 'button', disabled: saveDisabled ? true : undefined },
    dataset: { action: 'skill-editor-save-enable' },
    text: 'Save & enable',
    on: { click: () => callbacks.onSave(true) },
  });

  const markDirtyInPlace = (
    field: 'name' | 'description' | 'assumptions' | 'instructions' | 'checks',
    value: string,
  ): void => {
    callbacks.onFieldChange(field, value);
    saveDisabledBtn.setAttribute('disabled', '');
    saveEnableBtn.setAttribute('disabled', '');
    digestMeta.textContent = `Reviewed digest: ${state.expectedDigest.slice(0, 27)} (edited — revalidate before saving)`;
  };

  const nameInput = el(doc, 'input', {
    className: 'input',
    attrs: { type: 'text', 'aria-label': 'Skill name' },
    dataset: { field: 'skill-draft-name' },
    on: {
      input: (ev: Event) =>
        markDirtyInPlace('name', (ev.target as HTMLInputElement).value),
    },
  });
  nameInput.value = state.name;

  const descInput = el(doc, 'input', {
    className: 'input',
    attrs: { type: 'text', 'aria-label': 'Skill description' },
    dataset: { field: 'skill-draft-description' },
    on: {
      input: (ev: Event) =>
        markDirtyInPlace('description', (ev.target as HTMLInputElement).value),
    },
  });
  descInput.value = state.description;

  const assumptionsInput = el(doc, 'textarea', {
    className: 'input skill-editor-textarea',
    attrs: { rows: '2', 'aria-label': 'Assumptions' },
    dataset: { field: 'skill-draft-assumptions' },
    on: {
      input: (ev: Event) =>
        markDirtyInPlace('assumptions', (ev.target as HTMLTextAreaElement).value),
    },
  });
  assumptionsInput.value = state.assumptions;

  const instructionsInput = el(doc, 'textarea', {
    className: 'input skill-editor-textarea',
    attrs: { rows: '6', 'aria-label': 'Instructions' },
    dataset: { field: 'skill-draft-instructions' },
    on: {
      input: (ev: Event) =>
        markDirtyInPlace('instructions', (ev.target as HTMLTextAreaElement).value),
    },
  });
  instructionsInput.value = state.instructions;

  const checksInput = el(doc, 'textarea', {
    className: 'input skill-editor-textarea',
    attrs: { rows: '2', 'aria-label': 'Expected checks' },
    dataset: { field: 'skill-draft-checks' },
    on: {
      input: (ev: Event) =>
        markDirtyInPlace('checks', (ev.target as HTMLTextAreaElement).value),
    },
  });
  checksInput.value = state.checks;

  const panel = el(
    doc,
    'section',
    {
      className: 'panel skill-editor-panel',
      attrs: {
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': 'skill-editor-title',
      },
      dataset: { reviewId: state.draft.reviewId },
    },
    el(
      doc,
      'div',
      { className: 'settings-section-header' },
      el(doc, 'h2', {
        className: 'panel-title',
        id: 'skill-editor-title',
        text: 'Review proposed skill',
      }),
      el(doc, 'button', {
        className: 'icon-btn',
        attrs: { type: 'button', 'aria-label': 'Discard draft' },
        text: '×',
        on: { click: () => callbacks.onDiscard() },
      }),
    ),
    el(doc, 'p', {
      className: 'section-hint',
      text: `Source provenance (stored separately): conversation #${state.draft.provenance.sourceConversationId} · submission ${state.draft.provenance.sourceSubmissionId} · ${state.draft.provenance.evidenceIds.length} evidence item(s). Saving creates no schedule.`,
    }),
    el(doc, 'p', {
      className: 'section-hint',
      text: state.draft.usageNotice,
    }),
    el(doc, 'p', {
      className: 'section-hint',
      text: `${state.draft.evidenceTitle} · ${state.draft.destination.providerId} / ${state.draft.destination.modelId} · ${state.draft.destination.endpointId}`,
    }),
    state.draft.sanitizedEvidence.length > 0
      ? el(
          doc,
          'div',
          { className: 'skill-editor-evidence' },
          el(doc, 'strong', { className: 'field-label', text: 'Selected sanitized evidence' }),
          el(
            doc,
            'ul',
            { className: 'skill-evidence-list' },
            ...state.draft.sanitizedEvidence.map((item) =>
              el(doc, 'li', { text: `${item.id}: ${item.summary}` }),
            ),
          ),
        )
      : null,
    state.draft.requiresConsent && callbacks.onConsentDraft
      ? el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: { type: 'button', disabled: state.saving ? true : undefined },
          dataset: { action: 'skill-editor-consent-model' },
          text: 'Draft with model (1 tool-free request)',
          on: { click: () => callbacks.onConsentDraft?.() },
        })
      : null,
    el(
      doc,
      'div',
      { className: 'field' },
      el(doc, 'label', { className: 'field-label', text: 'Name (lowercase-hyphen)' }),
      nameInput,
    ),
    el(
      doc,
      'div',
      { className: 'field' },
      el(doc, 'label', { className: 'field-label', text: 'Description' }),
      descInput,
    ),
    el(
      doc,
      'div',
      { className: 'field' },
      el(doc, 'label', { className: 'field-label', text: 'Assumptions & inputs' }),
      assumptionsInput,
    ),
    el(
      doc,
      'div',
      { className: 'field' },
      el(doc, 'label', { className: 'field-label', text: 'Instructions' }),
      instructionsInput,
    ),
    el(
      doc,
      'div',
      { className: 'field' },
      el(doc, 'label', { className: 'field-label', text: 'Expected checks' }),
      checksInput,
    ),
    digestMeta,
    state.isReplacement && state.diff
      ? el(
          doc,
          'div',
          { className: 'skill-editor-diff' },
          el(doc, 'strong', { className: 'field-label', text: 'Replacement diff' }),
          el(doc, 'pre', { className: 'skill-preview-body', text: state.diff }),
        )
      : null,
    ...state.errors.map((err) =>
      el(doc, 'p', { className: 'skill-error-line', text: `Error: ${err.message}` }),
    ),
    ...state.warnings.map((warn) =>
      el(doc, 'p', { className: 'skill-warning-line', text: `Note: ${warn.message}` }),
    ),
    state.errorMessage
      ? el(doc, 'p', { className: 'error-text', text: state.errorMessage })
      : null,
    el(
      doc,
      'div',
      { className: 'skill-editor-actions' },
      el(doc, 'button', {
        className: 'btn btn-secondary',
        attrs: { type: 'button', disabled: state.saving ? true : undefined },
        dataset: { action: 'skill-editor-revalidate' },
        text: 'Validate & refresh digest',
        on: { click: () => callbacks.onRevalidate() },
      }),
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button', disabled: state.saving ? true : undefined },
        dataset: { action: 'skill-editor-discard' },
        text: 'Discard',
        on: { click: () => callbacks.onDiscard() },
      }),
      saveDisabledBtn,
      saveEnableBtn,
    ),
  );

  return el(doc, 'div', { className: 'modal-backdrop skill-editor-backdrop' }, panel);
}
