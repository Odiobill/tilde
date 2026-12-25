import type {
  ContextView,
  SkillOffer,
  SkillsShowResult,
  SkillView,
} from '@tilde/protocol';
import { el } from '../dom.js';

export interface SkillOfferBannerCallbacks {
  onReviewDraft(offer: SkillOffer): void;
  onDismiss(submissionId: string): void;
}

export function renderSkillOfferBanner(
  doc: Document,
  offer: SkillOffer,
  callbacks: SkillOfferBannerCallbacks,
): HTMLElement {
  return el(
    doc,
    'div',
    {
      className: 'status-banner skill-offer-banner',
      attrs: { role: 'status' },
      dataset: { skillOfferId: offer.submissionId },
    },
    el(
      doc,
      'div',
      { className: 'skill-offer-copy' },
      el(doc, 'strong', { text: `Save "${offer.sourceTitle}" as a skill?` }),
      el(doc, 'span', { className: 'section-hint', text: ` ${offer.reason}` }),
      offer.matchingSkill
        ? el(doc, 'span', {
            className: 'section-hint',
            text: ` Existing skill: ${offer.matchingSkill.name}.`,
          })
        : null,
    ),
    el(
      doc,
      'div',
      { className: 'skill-card-actions' },
      el(doc, 'button', {
        className: 'btn btn-primary',
        attrs: { type: 'button' },
        dataset: { action: 'review-skill-draft', submissionId: offer.submissionId },
        text: 'Review draft',
        on: { click: () => callbacks.onReviewDraft(offer) },
      }),
      el(doc, 'button', {
        className: 'btn btn-ghost',
        attrs: { type: 'button' },
        dataset: { action: 'dismiss-skill-offer', submissionId: offer.submissionId },
        text: 'Dismiss',
        on: { click: () => callbacks.onDismiss(offer.submissionId) },
      }),
    ),
  );
}

export interface SkillsSectionProps {
  skills?: SkillView[];
  nextCursor?: string;
  loading?: boolean;
  error?: string;
  validationSummary?: string;
  preview?: SkillsShowResult;
  activeContext?: ContextView;
  suggestionsEnabled?: boolean;
  onInspectSkill?(id: string): void;
  onToggleSkillEnabled?(
    id: string,
    digest: string,
    enabled: boolean,
    expectedRevision: string,
  ): void;
  onValidateSkills?(): void;
  onLoadMoreSkills?(): void;
  onToggleChatSkills?(enabled: boolean): void;
  onToggleSuggestions?(enabled: boolean): void;
}

function formatSkillStateText(state: SkillView['state']): string {
  switch (state) {
    case 'enabled':
      return 'Enabled';
    case 'disabled':
      return 'Disabled';
    case 'review-required':
      return 'Review required';
    case 'invalid':
      return 'Invalid';
    case 'conflict':
      return 'Conflict';
    case 'missing':
      return 'Missing';
  }
}

function stateBadgeClass(state: SkillView['state']): string {
  if (state === 'enabled') return 'skill-badge skill-badge--sage';
  if (state === 'invalid' || state === 'conflict' || state === 'missing' || state === 'review-required') {
    return 'skill-badge skill-badge--accent';
  }
  return 'skill-badge skill-badge--muted';
}

export function renderSkillsSection(doc: Document, props: SkillsSectionProps): HTMLElement {
  const skills = props.skills ?? [];

  const header = el(
    doc,
    'div',
    { className: 'settings-section-header' },
    el(doc, 'h3', { className: 'section-heading', text: 'Skills' }),
    props.onValidateSkills
      ? el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: { type: 'button', disabled: props.loading ? true : undefined },
          dataset: { action: 'validate-skills' },
          text: props.loading ? 'Checking…' : 'Validate',
          on: { click: () => props.onValidateSkills?.() },
        })
      : null,
  );

  const chatPolicyRow =
    props.activeContext && props.onToggleChatSkills
      ? el(
          doc,
          'div',
          { className: 'settings-row skill-chat-policy' },
          el(doc, 'span', {
            text: props.activeContext.skills
              ? 'Skills for this conversation: On'
              : 'Skills for this conversation: Off',
          }),
          el(doc, 'button', {
            className: 'btn btn-secondary',
            attrs: { type: 'button' },
            dataset: { action: 'toggle-chat-skills' },
            text: props.activeContext.skills ? 'Disable for this chat' : 'Enable for this chat',
            on: { click: () => props.onToggleChatSkills?.(!props.activeContext!.skills) },
          }),
        )
      : null;

  const listItems = skills.map((skill) => {
    const canEnable =
      skill.state === 'disabled' || skill.state === 'review-required';
    const canDisable = skill.state === 'enabled';
    const toggleLabel = canDisable
      ? 'Disable'
      : skill.state === 'review-required'
        ? 'Review & enable'
        : 'Enable';

    return el(
      doc,
      'article',
      { className: 'skill-card', dataset: { skillId: skill.id, skillState: skill.state } },
      el(
        doc,
        'div',
        { className: 'skill-card-head' },
        el(doc, 'strong', { className: 'skill-name', text: skill.name }),
        el(doc, 'span', {
          className: stateBadgeClass(skill.state),
          text: formatSkillStateText(skill.state),
        }),
      ),
      skill.description
        ? el(doc, 'p', { className: 'skill-description', text: skill.description })
        : null,
      el(doc, 'p', {
        className: 'skill-meta',
        text: `${skill.source} · ${skill.digest.slice(0, 19)} · ${skill.references.length} ref(s)`,
      }),
      ...skill.errors.map((err) =>
        el(doc, 'p', { className: 'skill-error-line', text: `Error: ${err.message}` }),
      ),
      ...skill.warnings.map((warn) =>
        el(doc, 'p', { className: 'skill-warning-line', text: `Note: ${warn.message}` }),
      ),
      el(
        doc,
        'div',
        { className: 'skill-card-actions' },
        props.onInspectSkill
          ? el(doc, 'button', {
              className: 'btn btn-ghost',
              attrs: { type: 'button' },
              dataset: { action: 'inspect-skill', skillId: skill.id },
              text: 'Inspect',
              on: { click: () => props.onInspectSkill?.(skill.id) },
            })
          : null,
        (canEnable || canDisable) && props.onToggleSkillEnabled
          ? el(doc, 'button', {
              className: canDisable ? 'btn btn-secondary' : 'btn btn-primary',
              attrs: { type: 'button' },
              dataset: { action: 'toggle-skill', skillId: skill.id },
              text: toggleLabel,
              on: {
                click: () =>
                  props.onToggleSkillEnabled?.(
                    skill.id,
                    skill.digest,
                    !canDisable,
                    skill.revision,
                  ),
              },
            })
          : null,
      ),
    );
  });

  const previewPanel = props.preview
    ? el(
        doc,
        'div',
        { className: 'skill-preview', dataset: { skillPreviewId: props.preview.view.id } },
        el(doc, 'h4', {
          className: 'skill-preview-title',
          text: `Preview: ${props.preview.view.name} (${props.preview.view.source})`,
        }),
        el(doc, 'p', {
          className: 'skill-meta',
          text: `Digest ${props.preview.view.digest} · Revision ${props.preview.view.revision}`,
        }),
        props.preview.instructions
          ? el(doc, 'pre', {
              className: 'skill-preview-body',
              text: props.preview.instructions,
            })
          : el(doc, 'p', {
              className: 'section-hint',
              text: 'No valid instructions available for preview.',
            }),
        props.preview.references.length > 0
          ? el(
              doc,
              'div',
              { className: 'skill-preview-refs' },
              el(doc, 'h5', { className: 'skill-preview-subtitle', text: 'References' }),
              ...props.preview.references.map((ref) =>
                el(
                  doc,
                  'details',
                  { className: 'skill-ref-detail' },
                  el(doc, 'summary', {
                    text: `${ref.path} (${ref.bytes} bytes)`,
                  }),
                  el(doc, 'pre', {
                    className: 'skill-preview-body',
                    text: ref.content,
                  }),
                ),
              ),
            )
          : null,
      )
    : null;

  const suggestionsRow = props.onToggleSuggestions
    ? el(
        doc,
        'div',
        { className: 'settings-row skill-suggestions-policy' },
        el(doc, 'span', {
          text:
            props.suggestionsEnabled !== false
              ? 'Suggest skills after verified checks: On'
              : 'Suggest skills after verified checks: Off',
        }),
        el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: { type: 'button' },
          dataset: { action: 'toggle-skill-suggestions' },
          text: props.suggestionsEnabled !== false ? 'Turn off suggestions' : 'Turn on suggestions',
          on: { click: () => props.onToggleSuggestions?.(props.suggestionsEnabled === false) },
        }),
      )
    : null;

  return el(
    doc,
    'section',
    { className: 'settings-section', attrs: { 'aria-label': 'Local skills' } },
    header,
    el(doc, 'p', {
      className: 'section-hint',
      text: 'Enabled skill descriptions and requested instructions may be sent to the selected model. External directories can only be registered on the host terminal.',
    }),
    suggestionsRow,
    chatPolicyRow,
    props.activeContext
      ? el(doc, 'p', {
          className: 'section-hint',
          text: 'Disabling skills excludes automatic skill catalog and skill tools for future turns; earlier content remains in conversation history.',
        })
      : null,
    props.validationSummary
      ? el(doc, 'p', { className: 'skill-validation-summary', text: props.validationSummary })
      : null,
    props.error
      ? el(doc, 'p', { className: 'error-text', text: props.error })
      : null,
    skills.length === 0
      ? el(doc, 'p', {
          className: 'section-hint',
          text: 'No local skills discovered yet. Place skills under your Tilde config skills directory or register a host root with tilde skills add-root.',
        })
      : el(doc, 'div', { className: 'skill-list' }, ...listItems),
    props.nextCursor && props.onLoadMoreSkills
      ? el(doc, 'button', {
          className: 'btn btn-secondary',
          attrs: { type: 'button', disabled: props.loading ? true : undefined },
          dataset: { action: 'load-more-skills' },
          text: 'Load more skills',
          on: { click: () => props.onLoadMoreSkills?.() },
        })
      : null,
    previewPanel,
  );
}
