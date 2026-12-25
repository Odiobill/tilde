import type { Destination } from './context.js';
import type { SkillRef } from './skills.js';
import type { Revision } from './workspace.js';

export const SCHEDULE_LATE_ALLOWANCE_MINUTES = 5;
export const DEFAULT_INTERPRETATION_MAX_INPUT_BYTES = 32_768;
export const DEFAULT_INTERPRETATION_MAX_OUTPUT_TOKENS = 1_024;
export const DEFAULT_INTERPRETATION_TIMEOUT_MS = 30_000;

export type ScheduleStatus = 'disabled' | 'armed' | 'paused' | 'removed';

export type SchedulePauseReason =
  | 'user_paused'
  | 'skill_changed'
  | 'zone_changed'
  | 'restored'
  | 'definition_updated'
  | 'removed';

export type ScheduleOccurrenceStatus =
  | 'admitted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'refused'
  | 'cancelled'
  | 'outcome_unknown'
  | 'skipped'
  | 'blocked';

export interface InterpretationBudgets {
  maxInputBytes: number;
  maxOutputTokens: number;
  timeoutMs: number;
}

export interface Interpretation {
  destination: Destination;
  consent: true;
  skill?: SkillRef;
  referenceIds: string[];
  budgets: InterpretationBudgets;
}

export interface Schedule {
  id: string;
  revision: Revision;
  zone: string;
  hour: number;
  minute: number;
  weekdays: number[];
  mountId: string;
  backupBytes: string;
  interpretation?: Interpretation;
  status?: ScheduleStatus;
  pauseReason?: SchedulePauseReason;
  createdAt?: string;
  updatedAt?: string;
}

export interface ScheduleDefinitionInput {
  zone?: string;
  hour: number;
  minute: number;
  weekdays: number[];
  mountId: string;
  backupBytes: string;
  interpretation?: Interpretation;
}

export interface Binding {
  id: string;
  scheduleId: string;
  revision: Revision;
  installationId: string;
  launcherPath?: string;
  cronLine?: string;
  state?: 'prepared' | 'armed' | 'disarmed' | 'removed';
  createdAt?: string;
  armedAt?: string;
  disarmedAt?: string;
}

export interface KnownMountInfo {
  mountPoint: string;
  fsType: string;
}

export interface DiskObservation {
  kind: 'disk_headroom';
  mountId: string;
  fsType: string;
  totalBytes: string;
  availableBytes: string;
  expectedBackupBytes: string;
  fits: boolean;
  shortfallBytes: string;
  checkedAt: string;
}

export interface ReportResult {
  kind: 'disk_headroom';
  status: 'ok' | 'insufficient_space';
  summary: string;
  markdown: string;
  observation: DiskObservation;
  interpretation?: string;
}

export interface SchedulesProposeParams {
  id?: string;
  definition: ScheduleDefinitionInput;
  expectedRevision?: Revision;
}

export interface SchedulesPrepareParams {
  id: string;
  installationId?: string;
  launcherPath?: string;
}

export interface PinnedSkillPreview {
  id: string;
  name: string;
  digest: string;
  instructions: string;
  references: Array<{ path: string; digest: string; bytes: number }>;
}

export interface SchedulesPrepareResult {
  binding: Binding;
  schedule: Schedule;
  nextExpected?: string;
  pinnedSkill?: PinnedSkillPreview;
}

export interface SchedulesArmParams {
  binding: Binding;
  revision: Revision;
  cronTableText?: string;
  launcherPath?: string;
}

export interface SchedulesTriggerParams {
  bindingId: string;
}

export interface SchedulesTriggerResult {
  status: 'admitted' | 'refused';
  runId?: string;
  code?: string;
  reason?: string;
}

export interface ScheduleOccurrence {
  scheduleId: string;
  intendedDate: string;
  occurrenceKey: string;
  runId: string;
  requestId: string;
  bindingId?: string;
  scheduleRevision: Revision;
  zone: string;
  status: ScheduleOccurrenceStatus;
  refusalCode?: string;
  refusalReason?: string;
  dispatchIntentAt?: string;
  modelDispatched: boolean;
  report?: ReportResult;
  startedAt?: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ScheduleAttemptRecord {
  id: string;
  scheduleId?: string;
  bindingId?: string;
  intendedDate?: string;
  observedAt: string;
  outcome: 'admitted' | 'refused';
  code?: string;
  summary: string;
  linkedRunId?: string;
}

export interface ScheduleObservedStatus {
  state:
    | 'scheduled'
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'outcome_unknown'
    | 'blocked'
    | 'skipped'
    | 'no_run_observed'
    | 'paused'
    | 'disabled';
  label: string;
  intendedDate?: string;
  runId?: string;
  detail?: string;
}

export interface ScheduleView {
  schedule: Schedule;
  status: ScheduleObservedStatus;
  nextExpected?: string;
  activeBinding?: Binding;
  latestOccurrence?: ScheduleOccurrence;
  latestAttempt?: ScheduleAttemptRecord;
  hasReport?: boolean;
}

export interface SchedulesListResult {
  hostZone: string;
  items: ScheduleView[];
}

export interface SchedulesShowParams {
  id: string;
}

export interface SchedulesShowResult {
  view: ScheduleView;
  occurrences: ScheduleOccurrence[];
  attempts: ScheduleAttemptRecord[];
  bindings: Binding[];
}

export interface SchedulesPauseParams {
  id: string;
  expectedRevision: Revision;
}

export interface SchedulesRemoveParams {
  id: string;
  expectedRevision: Revision;
}

export interface SchedulesRemoveResult {
  ok: true;
  schedule: Schedule;
  disarmedBinding?: Binding;
}
