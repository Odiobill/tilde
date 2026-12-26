import { collectModelOptions, decodeModelValue, encodeModelValue } from './model-options.js';
import type { ActivityItem, ContentRef, PlanCheckPayload, SkillRef, SkillView } from '@tilde/protocol';
import { el } from '../dom.js';
import { renderMarkdown } from '../markdown.js';
import type { ClientMessage, WebAppState } from '../state.js';
import { renderPlanCard } from './plan-card.js';

export interface ConversationCallbacks {
  onSendMessage(text: string): void;
  onCancelRun(): void;
  onSelectModel(providerId: string, modelId: string): void;
  onPlanToggleInspect(planId: string): void;
  onPlanProceed(planId: string): void;
  onPlanSkip(planId: string): void;
  onCopyAttach(cmd: string): void;
  onLoadEarlier?(): void;
  onExpandContent?(messageId: string, ref: ContentRef): void;
  serverHost?: string;
  expandedPlanIds?: ReadonlySet<string>;
  planReviewBlocked?: ReadonlyMap<string, string>;
  expandedActivityIds?: ReadonlySet<string>;
  onToggleActivity?(activityId: string): void;
  composerDraft?: string;
  onComposerDraftChange?(value: string): void;
  deferClearOnSubmit?: boolean;
  enabledSkills?: SkillView[];
  selectedSkill?: SkillRef;
  onSelectSkill?(skill: SkillRef | undefined): void;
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
  if (activity.skillInvocation) {
    const inv = activity.skillInvocation;
    metaChildren.push(
      el(doc, 'span', {
        text: inv.reference
          ? `Skill: ${inv.name} (${inv.reference} · ${inv.digest.slice(0, 19)})`
          : `Skill: ${inv.name} (${inv.digest.slice(0, 19)})`,
      }),
    );
  }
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
  message: ClientMessage,
  callbacks: ConversationCallbacks,
): HTMLElement {
  const expandRefButton =
    message.contentRef && callbacks.onExpandContent
      ? el(doc, 'button', {
          className: 'btn btn-secondary message-expand-btn',
          attrs: { type: 'button' },
          dataset: { action: 'expand-content', messageId: message.id },
          text: `Show full content (${Math.ceil(message.contentRef.totalBytes / 1024)} KiB)`,
          on: { click: () => callbacks.onExpandContent?.(message.id, message.contentRef!) },
        })
      : null;

  if (message.role === 'user') {
    return el(
      doc,
      'article',
      {
        className: 'message message--user',
        dataset: { messageId: message.id, role: 'user' },
      },
      el(doc, 'p', { className: 'message-text', text: message.content }),
      expandRefButton,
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
    expandRefButton,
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

export function renderLiveResponse(
  doc: Document,
  state: WebAppState,
  callbacks: Pick<ConversationCallbacks, 'expandedActivityIds' | 'onToggleActivity'>,
): HTMLElement {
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

  return el(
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
  );
}

function isActiveConversationArchived(state: WebAppState): boolean {
  if (!state.activeConversationId) {
    return false;
  }
  const active = state.conversations.find((c) => c.id === state.activeConversationId);
  return Boolean(active?.archivedAt);
}

export function renderConversationStream(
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
      serverHost: callbacks.serverHost,
      profile: state.profile,
      expanded: expandedPlanIds?.has(plan.planId) ?? false,
      reviewComplete: !callbacks.planReviewBlocked?.has(plan.planId),
      reviewError: callbacks.planReviewBlocked?.get(plan.planId),
      onToggleInspect: () => callbacks.onPlanToggleInspect(plan.planId),
      onProceed: () => callbacks.onPlanProceed(plan.planId),
      onSkip: () => callbacks.onPlanSkip(plan.planId),
      onCopyAttach: (cmd) => callbacks.onCopyAttach(cmd),
    });

  const streamChildren: Array<Node | null> = [];

  if (state.messagesEarlier && callbacks.onLoadEarlier) {
    streamChildren.push(
      el(doc, 'button', {
        className: 'btn btn-secondary load-earlier-btn',
        attrs: {
          type: 'button',
          disabled: state.loadingEarlier ? true : undefined,
        },
        dataset: { action: 'load-earlier' },
        text: state.loadingEarlier ? 'Loading earlier…' : 'Load earlier messages',
        on: { click: () => callbacks.onLoadEarlier?.() },
      }),
    );
  }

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
    streamChildren.push(renderLiveResponse(doc, state, callbacks));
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
  return hasContent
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
}

export interface PersistentComposerHandle {
  readonly element: HTMLElement;
  readonly textarea: HTMLTextAreaElement;
  sync(state: WebAppState): void;
  setDraft(value: string): void;
  setEnabledSkills(skills: SkillView[]): void;
  setSelectedSkill(skill: SkillRef | undefined): void;
}

/**
 * Creates a persistently mounted composer region so streaming and history prepends
 * never remount the textarea or lose keyboard focus / selection.
 */
export function createPersistentComposer(
  doc: Document,
  initialState: WebAppState,
  callbacks: Pick<
    ConversationCallbacks,
    | 'onSendMessage'
    | 'onCancelRun'
    | 'onSelectModel'
    | 'composerDraft'
    | 'onComposerDraftChange'
    | 'deferClearOnSubmit'
    | 'enabledSkills'
    | 'selectedSkill'
    | 'onSelectSkill'
  >,
): PersistentComposerHandle {
  let latestState = initialState;
  let lastOptionsKey = '';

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
    if (latestState.draftUncertainSend || isConversationRunning(latestState) || isActiveConversationArchived(latestState)) {
      return;
    }
    const trimmed = textarea.value.trim();
    if (trimmed.length === 0) {
      return;
    }
    callbacks.onSendMessage(trimmed);
    if (!callbacks.deferClearOnSubmit) {
      textarea.value = '';
      callbacks.onComposerDraftChange?.('');
      resizeTextarea(textarea);
    }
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

  const modelSelect = el(doc, 'select', {
    className: 'composer-model-select',
    attrs: { 'aria-label': 'Model' },
  });

  modelSelect.addEventListener('change', () => {
    const decoded = decodeModelValue(modelSelect.value);
    if (decoded) {
      callbacks.onSelectModel(decoded.providerId, decoded.modelId);
    }
  });

  let currentEnabledSkills: SkillView[] = callbacks.enabledSkills ?? [];
  let currentSelectedSkill: SkillRef | undefined = callbacks.selectedSkill;
  let lastSkillOptionsKey = '';

  const skillSelect = el(doc, 'select', {
    className: 'composer-skill-select',
    attrs: { 'aria-label': 'Skill', hidden: true },
    dataset: { field: 'composer-skill' },
  });

  skillSelect.addEventListener('change', () => {
    const raw = skillSelect.value;
    if (!raw) {
      currentSelectedSkill = undefined;
      callbacks.onSelectSkill?.(undefined);
      return;
    }
    try {
      const parsed = JSON.parse(raw) as { id?: unknown; digest?: unknown };
      if (typeof parsed.id === 'string' && typeof parsed.digest === 'string') {
        currentSelectedSkill = { id: parsed.id, digest: parsed.digest };
        callbacks.onSelectSkill?.(currentSelectedSkill);
      }
    } catch {
      currentSelectedSkill = undefined;
      callbacks.onSelectSkill?.(undefined);
    }
  });

  const cancelButton = el(doc, 'button', {
    className: 'btn btn-secondary composer-cancel-btn',
    attrs: { type: 'button' },
    dataset: { action: 'cancel' },
    text: 'Cancel',
    on: { click: () => callbacks.onCancelRun() },
  });

  const sendButton = el(doc, 'button', {
    className: 'btn btn-accent composer-send-btn',
    attrs: { type: 'submit' },
    dataset: { action: 'send' },
    text: 'Send',
  });

  const actionsContainer = el(doc, 'div', { className: 'composer-actions' }, sendButton);
  const draftStatusNotice = el(doc, 'p', {
    className: 'composer-draft-status',
    attrs: { role: 'status', hidden: true },
  });
  const archivedNotice = el(doc, 'p', {
    className: 'composer-archived-notice',
    attrs: { role: 'status', hidden: true },
    text: 'Conversation is archived — restore it from the rail before sending.',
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
    archivedNotice,
    draftStatusNotice,
    textarea,
    el(doc, 'div', { className: 'composer-toolbar' }, modelSelect, skillSelect, actionsContainer),
  );

  const element = el(doc, 'div', { className: 'composer-region' }, form);

  const sync = (state: WebAppState): void => {
    latestState = state;
    const running = isConversationRunning(state);
    const archived = isActiveConversationArchived(state);

    if (archived) {
      archivedNotice.removeAttribute('hidden');
    } else {
      archivedNotice.setAttribute('hidden', '');
    }

    if (state.draftUncertainSend) {
      draftStatusNotice.textContent =
        'Previous send outcome is unknown — inspect this conversation before sending again.';
      draftStatusNotice.removeAttribute('hidden');
    } else if (state.draftPendingSync) {
      draftStatusNotice.textContent = 'Draft changes pending sync while disconnected.';
      draftStatusNotice.removeAttribute('hidden');
    } else {
      draftStatusNotice.textContent = '';
      draftStatusNotice.setAttribute('hidden', '');
    }

    if (running || archived || state.draftUncertainSend) {
      sendButton.setAttribute('disabled', '');
    } else {
      sendButton.removeAttribute('disabled');
    }
    if (archived) {
      sendButton.setAttribute('title', 'Unarchive conversation before sending');
    } else {
      sendButton.removeAttribute('title');
    }

    if (running && cancelButton.parentNode !== actionsContainer) {
      actionsContainer.insertBefore(cancelButton, sendButton);
    } else if (!running && cancelButton.parentNode === actionsContainer) {
      actionsContainer.removeChild(cancelButton);
    }

    const modelOptions = collectModelOptions(
      state.providers,
      state.selectedProviderId,
      state.selectedModelId,
    );
    const selectedValue =
      state.selectedProviderId && state.selectedModelId
        ? encodeModelValue(state.selectedProviderId, state.selectedModelId)
        : modelOptions[0]?.value ?? '';
    const optionsKey = JSON.stringify({
      selectedValue,
      options: modelOptions.map((o) => [o.value, o.label, Boolean(o.unavailable)]),
    });
    if (optionsKey !== lastOptionsKey) {
      lastOptionsKey = optionsKey;
      while (modelSelect.firstChild) {
        modelSelect.removeChild(modelSelect.firstChild);
      }
      if (modelOptions.length === 0) {
        modelSelect.setAttribute('disabled', '');
        const emptyOpt = el(doc, 'option', {
          attrs: { value: '' },
          text: 'No models configured',
        });
        emptyOpt.value = '';
        modelSelect.appendChild(emptyOpt);
      } else {
        modelSelect.removeAttribute('disabled');
        for (const opt of modelOptions) {
          const optEl = el(doc, 'option', {
            attrs: {
              value: opt.value,
              disabled: opt.unavailable || undefined,
              selected: opt.value === selectedValue ? true : undefined,
            },
            text: opt.label,
          });
          optEl.value = opt.value;
          modelSelect.appendChild(optEl);
        }
      }
      modelSelect.value = selectedValue;
    }

    const skillsAllowedForChat = state.activeContext?.skills !== false;
    const enabledForPicker = skillsAllowedForChat
      ? currentEnabledSkills.filter((s) => s.enabled && s.state === 'enabled')
      : [];
    if (
      currentSelectedSkill &&
      !enabledForPicker.some(
        (s) => s.id === currentSelectedSkill!.id && s.digest === currentSelectedSkill!.digest,
      )
    ) {
      currentSelectedSkill = undefined;
    }
    const selectedSkillValue = currentSelectedSkill
      ? JSON.stringify({ id: currentSelectedSkill.id, digest: currentSelectedSkill.digest })
      : '';
    const skillOptionsKey = JSON.stringify({
      allowed: skillsAllowedForChat,
      selectedSkillValue,
      items: enabledForPicker.map((s) => [s.id, s.digest, s.name]),
    });
    if (skillOptionsKey !== lastSkillOptionsKey) {
      lastSkillOptionsKey = skillOptionsKey;
      while (skillSelect.firstChild) {
        skillSelect.removeChild(skillSelect.firstChild);
      }
      if (!skillsAllowedForChat || enabledForPicker.length === 0) {
        skillSelect.setAttribute('hidden', '');
        skillSelect.setAttribute('disabled', '');
        skillSelect.value = '';
      } else {
        skillSelect.removeAttribute('hidden');
        skillSelect.removeAttribute('disabled');
        const noneOpt = el(doc, 'option', { attrs: { value: '' }, text: 'Skill: Auto' });
        noneOpt.value = '';
        skillSelect.appendChild(noneOpt);
        for (const s of enabledForPicker) {
          const val = JSON.stringify({ id: s.id, digest: s.digest });
          const opt = el(doc, 'option', {
            attrs: {
              value: val,
              selected: val === selectedSkillValue ? true : undefined,
            },
            text: `Skill: ${s.name}`,
          });
          opt.value = val;
          skillSelect.appendChild(opt);
        }
        skillSelect.value = selectedSkillValue;
      }
    } else if (skillSelect.value !== selectedSkillValue) {
      skillSelect.value = selectedSkillValue;
    }
  };

  sync(initialState);

  return {
    element,
    textarea,
    sync,
    setEnabledSkills(skills: SkillView[]): void {
      currentEnabledSkills = skills;
      sync(latestState);
    },
    setSelectedSkill(skill: SkillRef | undefined): void {
      currentSelectedSkill = skill;
      sync(latestState);
    },
    setDraft(value: string): void {
      if (textarea.value !== value) {
        textarea.value = value;
        resizeTextarea(textarea);
      }
    },
  };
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
  const scrollRegion = el(
    doc,
    'div',
    { className: 'conversation-scroll' },
    renderConversationStream(doc, state, callbacks),
  );
  const composer = createPersistentComposer(doc, state, callbacks);

  return el(
    doc,
    'main',
    { className: 'conversation-view workspace-main' },
    scrollRegion,
    composer.element,
  );
}
