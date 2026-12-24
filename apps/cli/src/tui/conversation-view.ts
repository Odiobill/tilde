import { Container, Markdown, type Component } from '@earendil-works/pi-tui';
import type { ConversationMessage, PlanCheckPayload } from '@tilde/protocol';
import { ActivityDisclosure } from './activity-view.js';
import { PlanCheckView } from './plan-check-view.js';
import type { ActivityState, ConversationState } from './state.js';
import {
  clampToWidth,
  sanitizeMultiline,
  wrapAndClamp,
  type TuiTheme,
} from './theme.js';

class UserMessageView implements Component {
  private content: string;
  private readonly theme: TuiTheme;

  constructor(content: string, theme: TuiTheme) {
    this.content = content;
    this.theme = theme;
  }

  setContent(content: string): void {
    this.content = content;
  }

  invalidate(): void {
    // No cached render state.
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const sourceLines = sanitizeMultiline(this.content);
    if (sourceLines.length === 0) {
      return [this.theme.fg.muted(clampToWidth('› ', width))];
    }

    const out: string[] = [];
    const contentWidth = width - 2;
    for (let i = 0; i < sourceLines.length; i++) {
      const rawPrefix = i === 0 ? '› ' : '  ';
      const prefix = this.theme.fg.muted(rawPrefix);
      if (contentWidth <= 0) {
        out.push(this.theme.fg.muted(clampToWidth(`${rawPrefix}${sourceLines[i]}`, width)));
        continue;
      }
      const wrapped = wrapAndClamp(sourceLines[i]!, contentWidth);
      for (let j = 0; j < wrapped.length; j++) {
        const linePrefix = i === 0 && j === 0 ? prefix : this.theme.fg.muted('  ');
        out.push(`${linePrefix}${this.theme.fg.ink(wrapped[j]!)}`);
      }
    }
    return out;
  }
}

class StyledNoticeView implements Component {
  private text: string;
  private readonly style: (s: string) => string;

  constructor(text: string, style: (s: string) => string) {
    this.text = text;
    this.style = style;
  }

  setText(text: string): void {
    this.text = text;
  }

  invalidate(): void {
    // No cached render state.
  }

  render(width: number): string[] {
    if (width <= 0) {
      return [];
    }
    const out: string[] = [];
    for (const line of sanitizeMultiline(this.text)) {
      for (const wrapped of wrapAndClamp(line, width)) {
        out.push(this.style(wrapped));
      }
    }
    return out;
  }
}

function expandTabs(text: string): string {
  return text.replace(/\t/g, '    ');
}

export class ConversationView extends Container {
  private readonly theme: TuiTheme;
  private readonly messageViews = new Map<string, Component>();
  private readonly activityViews = new Map<string, ActivityDisclosure>();
  private readonly planViews = new Map<string, PlanCheckView>();
  private readonly streamingMarkdown: Markdown;
  private readonly errorView: StyledNoticeView;
  private readonly earlierNotice: StyledNoticeView;
  private defaultExpanded = false;

  constructor(theme: TuiTheme) {
    super();
    this.theme = theme;
    this.streamingMarkdown = new Markdown('', 0, 0, theme.markdown, {
      color: theme.fg.ink,
    });
    this.errorView = new StyledNoticeView('', theme.fg.accent);
    this.earlierNotice = new StyledNoticeView(
      '↑ Earlier messages available — type /earlier to load',
      theme.fg.muted,
    );
  }

  sync(state: ConversationState): void {
    this.children = [];

    if (state.earlierCursor) {
      this.addChild(this.earlierNotice);
    }

    const activeMessageIds = new Set<string>();
    const activeActivityIds = new Set<string>();
    const activePlanIds = new Set<string>();

    for (const message of state.messages) {
      if (message.activities) {
        for (const item of message.activities) {
          activeActivityIds.add(item.id);
          const live = state.activities.get(item.id);
          const merged: ActivityState = {
            ...item,
            liveOutput: live?.liveOutput || item.output || '',
          };
          this.addChild(this.upsertActivityView(merged));
        }
      }

      if (message.role === 'tool') {
        continue;
      }
      activeMessageIds.add(message.id);
      this.addChild(this.upsertMessageView(message));
    }

    for (const [id, activity] of state.activities) {
      if (activeActivityIds.has(id)) {
        continue;
      }
      activeActivityIds.add(id);
      this.addChild(this.upsertActivityView(activity));
    }

    for (const [planId, plan] of state.plans) {
      activePlanIds.add(planId);
      this.addChild(this.upsertPlanView(plan));
    }

    if (state.streamingText.length > 0) {
      this.streamingMarkdown.setText(expandTabs(state.streamingText));
      this.addChild(this.streamingMarkdown);
    }

    if (state.lastError) {
      this.errorView.setText(`Error: ${state.lastError}`);
      this.addChild(this.errorView);
    }

    for (const id of this.messageViews.keys()) {
      if (!activeMessageIds.has(id)) {
        this.messageViews.delete(id);
      }
    }
    for (const id of this.activityViews.keys()) {
      if (!activeActivityIds.has(id)) {
        this.activityViews.delete(id);
      }
    }
    for (const id of this.planViews.keys()) {
      if (!activePlanIds.has(id)) {
        this.planViews.delete(id);
      }
    }

    this.invalidate();
  }

  setAllExpanded(expanded: boolean): void {
    this.defaultExpanded = expanded;
    for (const view of this.activityViews.values()) {
      view.setExpanded(expanded);
    }
    this.invalidate();
  }

  getFocusablePlan(): PlanCheckView | undefined {
    let newestPending: { plan: PlanCheckPayload; view: PlanCheckView } | undefined;
    let newestActionableElevation: { plan: PlanCheckPayload; view: PlanCheckView } | undefined;

    for (const view of this.planViews.values()) {
      const plan = view.getPlan();
      if (plan.status === 'pending') {
        if (!newestPending || plan.createdAt >= newestPending.plan.createdAt) {
          newestPending = { plan, view };
        }
      } else if (
        plan.status === 'awaiting_elevation' &&
        (plan.elevationMode === 'none' || view.hasNotice())
      ) {
        if (
          !newestActionableElevation ||
          plan.createdAt >= newestActionableElevation.plan.createdAt
        ) {
          newestActionableElevation = { plan, view };
        }
      }
    }

    return newestPending?.view ?? newestActionableElevation?.view;
  }

  getPlanView(planId: string): PlanCheckView | undefined {
    return this.planViews.get(planId);
  }

  override clear(): void {
    super.clear();
    this.messageViews.clear();
    this.activityViews.clear();
    this.planViews.clear();
    this.streamingMarkdown.setText('');
    this.errorView.setText('');
    this.invalidate();
  }

  override render(width: number): readonly string[] {
    if (width <= 0) {
      return [];
    }
    return super.render(width);
  }

  private upsertMessageView(message: ConversationMessage): Component {
    const existing = this.messageViews.get(message.id);
    if (message.role === 'user') {
      if (existing instanceof UserMessageView) {
        existing.setContent(message.content);
        return existing;
      }
      const created = new UserMessageView(message.content, this.theme);
      this.messageViews.set(message.id, created);
      return created;
    }

    if (message.role === 'system') {
      if (existing instanceof StyledNoticeView) {
        existing.setText(message.content);
        return existing;
      }
      const created = new StyledNoticeView(message.content, this.theme.fg.muted);
      this.messageViews.set(message.id, created);
      return created;
    }

    const sanitized = expandTabs(message.content);
    if (existing instanceof Markdown) {
      existing.setText(sanitized);
      return existing;
    }
    const created = new Markdown(sanitized, 0, 0, this.theme.markdown, {
      color: this.theme.fg.ink,
    });
    this.messageViews.set(message.id, created);
    return created;
  }

  private upsertActivityView(activity: ActivityState): ActivityDisclosure {
    const existing = this.activityViews.get(activity.id);
    if (existing) {
      existing.update(activity);
      return existing;
    }
    const created = new ActivityDisclosure(activity, this.theme);
    created.setExpanded(this.defaultExpanded);
    this.activityViews.set(activity.id, created);
    return created;
  }

  private upsertPlanView(plan: PlanCheckPayload): PlanCheckView {
    const existing = this.planViews.get(plan.planId);
    if (existing) {
      existing.setPlan(plan);
      return existing;
    }
    const created = new PlanCheckView(plan, this.theme);
    this.planViews.set(plan.planId, created);
    return created;
  }
}
