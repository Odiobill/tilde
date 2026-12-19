import type { ActivityItem, ConversationMessage, PlanCheckPayload } from '@tilde/protocol';
import { el } from '../dom.js';
import { renderMarkdown } from '../markdown.js';
import type { WebAppState } from '../state.js';
import { renderPlanCard } from './plan-card.js';

export interface ConversationCallbacks {
  onSendMessage(text: string): void;
  onCancelRun(): void;
  onSelectModel(providerId: string, modelId: string): void;
  onPlanToggleInspect(planId: string): void;
  onPlanProceed(planId: string): void;
  onPlanSkip(planId: string): void;
  onCopyAttach(cmd: string): void;
  expandedPlanIds?: ReadonlySet<string>;
  expandedActivityIds?: ReadonlySet<string>;
  onToggleActivity?(activityId: string): void;
  composerDraft?: string;
  onComposerDraftChange?(value: string): void;
}

interface ModelOption {
  providerId: string;
  modelId: string;
  label: string;
  value: string;
}

function encodeModelValue(providerId: string, modelId: string): string {
  return JSON.stringify([providerId, modelId]);
}

function decodeModelValue(raw: string): { providerId: string; modelId: string } | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].length > 0 &&
      parsed[1].length > 0
    ) {
      return { providerId: parsed[0], modelId: parsed[1] };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function collectModelOptions(state: WebAppState): ModelOption[] {
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  const pushOption = (providerId: string, modelId: string, providerLabel: string): void => {
    const value = encodeModelValue(providerId, modelId);
    if (seen.has(value)) {
      return;
    }
    seen.add(value);
    options.push({
      providerId,
      modelId,
      label: `${providerLabel} · ${modelId}`,
      value,
    });
  };

  const orderedProviders = [...state.providers].sort((a, b) => {
    if (a.configured === b.configured) {
      return a.name.localeCompare(b.name);
    }
    return a.configured ? -1 : 1;
  });

  for (const provider of orderedProviders) {
    const models = provider.models ?? (provider.defaultModel ? [provider.defaultModel] : []);
    for (const modelId of models) {
      pushOption(provider.providerId, modelId, provider.name);
    }
  }

  if (state.selectedProviderId && state.selectedModelId) {
    const matchingProvider = state.providers.find(
      (provider) => provider.providerId === state.selectedProviderId,
    );
    pushOption(
      state.selectedProviderId,
      state.selectedModelId,
      matchingProvider?.name ?? state.selectedProviderId,
    );
  }

  return options;
}

function formatActivityStatus(activity: ActivityItem): string {
  if (activity.status === 'running') {
    return 'running';
  }
  if (activity.exitCode !== undefined && activity.exitCode !== null) {
    return `exit ${activity.exitCode}`;
  }
  return activity.status;
}

function renderActivityItem(
  doc: Document,
  activity: ActivityItem,
  initialExpanded: boolean,
  onToggle?: (activityId: string) => void,
): HTMLElement {
  let isExpanded = initialExpanded;

  const metaChildren = [el(doc, 'span', { text: `${activity.kind}: ${activity.name}` })];
  if (activity.exitCode !== undefined && activity.exitCode !== null) {
    metaChildren.push(el(doc, 'span', { text: `Exit code: ${activity.exitCode}` }));
  }

  const outputNode =
    activity.output !== undefined && activity.output.length > 0
      ? el(doc, 'pre', { className: 'activity-output' }, el(doc, 'code', { text: activity.output }))
      : el(doc, 'p', { className: 'activity-output-empty', text: 'No output.' });

  const body = el(
    doc,
    'div',
    {
      className: 'activity-body',
      attrs: { hidden: isExpanded ? undefined : true },
    },
    el(doc, 'div', { className: 'activity-meta' }, ...metaChildren),
    outputNode,
  );

  const toggle = el(
    doc,
    'button',
    {
      className: 'activity-toggle',
      attrs: {
        type: 'button',
        'aria-expanded': isExpanded ? 'true' : 'false',
      },
    },
    el(doc, 'span', {
      className: 'activity-chevron',
      attrs: { 'aria-hidden': 'true' },
      text: '▸',
    }),
    el(doc, 'span', { className: 'activity-title', text: activity.title }),
    el(doc, 'span', { className: 'activity-status', text: formatActivityStatus(activity) }),
  );

  const wrapper = el(
    doc,
    'div',
    {
      className: isExpanded ? 'activity-item is-expanded' : 'activity-item',
      dataset: {
        activityId: activity.id,
        status: activity.status,
      },
    },
    toggle,
    body,
  );

  toggle.addEventListener('click', () => {
    isExpanded = !isExpanded;
    toggle.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    if (isExpanded) {
      body.removeAttribute('hidden');
      wrapper.classList.add('is-expanded');
    } else {
      body.setAttribute('hidden', '');
      wrapper.classList.remove('is-expanded');
    }
    onToggle?.(activity.id);
  });

  return wrapper;
}

function renderActivityList(
  doc: Document,
  activities: readonly ActivityItem[],
  expandedIds: ReadonlySet<string> | undefined,
  onToggle?: (activityId: string) => void,
): HTMLElement {
  return el(
    doc,
    'div',
    { className: 'activity-list', attrs: { role: 'group', 'aria-label': 'Activity' } },
    ...activities.map((activity) =>
      renderActivityItem(doc, activity, expandedIds?.has(activity.id) ?? false, onToggle),
    ),
  );
}

function renderMessage(
  doc: Document,
  message: ConversationMessage,
  callbacks: ConversationCallbacks,
): HTMLElement {
  if (message.role === 'user') {
    return el(
      doc,
      'article',
      {
        className: 'message message--user',
        dataset: { messageId: message.id, role: 'user' },
      },
      el(doc, 'p', { className: 'message-text', text: message.content }),
    );
  }

  if (message.role === 'system') {
    return el(
      doc,
      'article',
      {
        className: 'message message--system',
        dataset: { messageId: message.id, role: 'system' },
      },
      el(doc, 'p', { className: 'message-text', text: message.content }),
    );
  }

  const prose = el(doc, 'div', { className: 'message-prose' });
  prose.appendChild(renderMarkdown(doc, message.content));

  return el(
    doc,
    'article',
    {
      className:
        message.role === 'tool'
          ? 'message message--assistant message--tool'
          : 'message message--assistant',
      dataset: { messageId: message.id, role: message.role },
    },
    message.activities && message.activities.length > 0
      ? renderActivityList(
          doc,
          message.activities,
          callbacks.expandedActivityIds,
          callbacks.onToggleActivity,
        )
      : null,
    message.content.length > 0 ? prose : null,
  );
}

function resizeTextarea(textarea: HTMLTextAreaElement): void {
  const maybeStyle = (textarea as { style?: { height: string } }).style;
  if (!maybeStyle) {
    return;
  }
  maybeStyle.height = 'auto';
  const scrollHeight = (textarea as { scrollHeight?: number }).scrollHeight;
  if (typeof scrollHeight === 'number' && scrollHeight > 0) {
    maybeStyle.height = `${Math.min(scrollHeight, 220)}px`;
  }
}

function isConversationRunning(state: WebAppState): boolean {
  if (!state.activeConversationId) {
    return false;
  }
  const activeConv = state.conversations.find((c) => c.id === state.activeConversationId);
  if (activeConv?.status === 'running') {
    return true;
  }
  return state.tasks.some(
    (task) => task.conversationId === state.activeConversationId && task.status === 'running',
  );
}

/**
 * Renders the single-column conversation stream, quiet activity disclosures,
 * inline Plan Check cards, streaming assistant response, and bottom composer.
 */
export function renderConversationView(
  doc: Document,
  state: WebAppState,
  callbacks: ConversationCallbacks,
): HTMLElement {
  const running = isConversationRunning(state);
  const expandedPlanIds = callbacks.expandedPlanIds;
  const planById = new Map<string, PlanCheckPayload>();
  for (const plan of state.pendingPlans) {
    planById.set(plan.planId, plan);
  }
  const renderedPlanIds = new Set<string>();

  const renderCardForPlan = (plan: PlanCheckPayload): HTMLElement =>
    renderPlanCard(doc, plan, {
      profile: state.profile,
      expanded: expandedPlanIds?.has(plan.planId) ?? false,
      onToggleInspect: () => callbacks.onPlanToggleInspect(plan.planId),
      onProceed: () => callbacks.onPlanProceed(plan.planId),
      onSkip: () => callbacks.onPlanSkip(plan.planId),
      onCopyAttach: (cmd) => callbacks.onCopyAttach(cmd),
    });

  const streamChildren: Array<Node | null> = [];

  for (const message of state.messages) {
    streamChildren.push(renderMessage(doc, message, callbacks));
    if (message.planId) {
      const linkedPlan = planById.get(message.planId);
      if (linkedPlan && !renderedPlanIds.has(linkedPlan.planId)) {
        renderedPlanIds.add(linkedPlan.planId);
        streamChildren.push(renderCardForPlan(linkedPlan));
      }
    }
  }

  const remainingPlans = state.pendingPlans.filter((plan) => !renderedPlanIds.has(plan.planId));
  if (remainingPlans.length > 0) {
    streamChildren.push(
      el(
        doc,
        'div',
        { className: 'plan-cards-inline' },
        ...remainingPlans.map((plan) => renderCardForPlan(plan)),
      ),
    );
  }

  if (state.liveActivities.length > 0 || state.streamingText.length > 0 || running) {
    const streamingProse =
      state.streamingText.length > 0 ? el(doc, 'div', { className: 'message-prose' }) : null;
    if (streamingProse) {
      streamingProse.appendChild(renderMarkdown(doc, state.streamingText));
      streamingProse.appendChild(
        el(doc, 'span', {
          className: 'streaming-cursor',
          attrs: { 'aria-hidden': 'true' },
        }),
      );
    }

    streamChildren.push(
      el(
        doc,
        'article',
        {
          className: 'message message--assistant message--streaming',
          dataset: { streaming: 'true' },
          attrs: { 'aria-live': 'polite' },
        },
        state.liveActivities.length > 0
          ? renderActivityList(
              doc,
              state.liveActivities,
              callbacks.expandedActivityIds,
              callbacks.onToggleActivity,
            )
          : null,
        streamingProse ??
          (state.liveActivities.length === 0
            ? el(doc, 'p', { className: 'streaming-thinking', text: 'Thinking…' })
            : null),
      ),
    );
  }

  if (state.runError) {
    streamChildren.push(
      el(doc, 'div', {
        className: 'run-error',
        attrs: { role: 'alert' },
        text: state.runError,
      }),
    );
  }

  const hasContent = streamChildren.some((node) => node !== null);
  const stream = hasContent
    ? el(doc, 'div', { className: 'conversation-stream' }, ...streamChildren)
    : el(
        doc,
        'div',
        { className: 'conversation-empty' },
        el(doc, 'span', { className: 'empty-tilde', attrs: { 'aria-hidden': 'true' }, text: '~' }),
        el(doc, 'h1', {
          className: 'conversation-empty-title',
          text: 'How can I help with this machine?',
        }),
        el(doc, 'p', {
          className: 'conversation-empty-hint',
          text: 'Ask to inspect services, diagnose errors, edit configs, or install packages. Sensitive changes stop for a Plan Check first.',
        }),
      );

  const scrollRegion = el(doc, 'div', { className: 'conversation-scroll' }, stream);

  const textarea = el(doc, 'textarea', {
    className: 'composer-input',
    attrs: {
      rows: '1',
      placeholder: 'Ask Tilde about this machine…',
      'aria-label': 'Message',
    },
  });
  textarea.value = callbacks.composerDraft ?? '';

  const submitMessage = (): void => {
    if (running) {
      return;
    }
    const trimmed = textarea.value.trim();
    if (trimmed.length === 0) {
      return;
    }
    callbacks.onSendMessage(trimmed);
    textarea.value = '';
    callbacks.onComposerDraftChange?.('');
    resizeTextarea(textarea);
  };

  textarea.addEventListener('input', () => {
    resizeTextarea(textarea);
    callbacks.onComposerDraftChange?.(textarea.value);
  });

  textarea.addEventListener('keydown', (event: Event) => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key === 'Enter' && !keyEvent.shiftKey && !keyEvent.isComposing) {
      event.preventDefault();
      submitMessage();
    }
  });

  const modelOptions = collectModelOptions(state);
  const selectedValue =
    state.selectedProviderId && state.selectedModelId
      ? encodeModelValue(state.selectedProviderId, state.selectedModelId)
      : modelOptions[0]?.value;

  const modelSelect = el(
    doc,
    'select',
    {
      className: 'composer-model-select',
      attrs: {
        'aria-label': 'Model',
        disabled: modelOptions.length === 0 ? true : undefined,
      },
    },
    ...(modelOptions.length > 0
      ? modelOptions.map((opt) =>
          el(doc, 'option', {
            attrs: {
              value: opt.value,
              selected: opt.value === selectedValue ? true : undefined,
            },
            text: opt.label,
          }),
        )
      : [el(doc, 'option', { attrs: { value: '' }, text: 'No models configured' })]),
  );

  // Set value explicitly for environments (including fake DOM) that rely on select.value
  for (const child of modelSelect.children) {
    const opt = child as HTMLOptionElement;
    if (opt.value === '') {
      opt.value = opt.getAttribute('value') ?? '';
    }
  }
  modelSelect.value = selectedValue ?? '';

  modelSelect.addEventListener('change', () => {
    const decoded = decodeModelValue(modelSelect.value);
    if (decoded) {
      callbacks.onSelectModel(decoded.providerId, decoded.modelId);
    }
  });

  const cancelButton = running
    ? el(doc, 'button', {
        className: 'btn btn-secondary composer-cancel-btn',
        attrs: { type: 'button' },
        dataset: { action: 'cancel' },
        text: 'Cancel',
        on: { click: () => callbacks.onCancelRun() },
      })
    : null;

  const sendButton = el(doc, 'button', {
    className: 'btn btn-accent composer-send-btn',
    attrs: {
      type: 'submit',
      disabled: running ? true : undefined,
    },
    dataset: { action: 'send' },
    text: 'Send',
  });

  const form = el(
    doc,
    'form',
    {
      className: 'composer',
      on: {
        submit: (event: Event) => {
          event.preventDefault();
          submitMessage();
        },
      },
    },
    textarea,
    el(
      doc,
      'div',
      { className: 'composer-toolbar' },
      modelSelect,
      el(doc, 'div', { className: 'composer-actions' }, cancelButton, sendButton),
    ),
  );

  const composerRegion = el(doc, 'div', { className: 'composer-region' }, form);

  return el(
    doc,
    'main',
    { className: 'conversation-view workspace-main' },
    scrollRegion,
    composerRegion,
  );
}
