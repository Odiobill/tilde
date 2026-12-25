import crypto from 'node:crypto';
import type {
  ContextView,
  Destination,
  MachineProfile,
  MemoryProfileConflict,
  Revision,
} from '@tilde/protocol';
import type { WorkspaceStore } from './workspace.js';

export class ClientUpgradeRequiredError extends Error {
  readonly code = 'CLIENT_UPGRADE_REQUIRED';

  constructor(message: string) {
    super(`CLIENT_UPGRADE_REQUIRED: ${message}`);
    this.name = 'ClientUpgradeRequiredError';
  }
}

export class ContextPolicyConflictError extends Error {
  readonly code = 'REVISION_CONFLICT';
  readonly currentRevision: Revision;
  readonly updatedAt?: string;

  constructor(message: string, currentRevision: Revision, updatedAt?: string) {
    super(`REVISION_CONFLICT: ${message}`);
    this.name = 'ContextPolicyConflictError';
    this.currentRevision = currentRevision;
    if (updatedAt !== undefined) {
      this.updatedAt = updatedAt;
    }
  }
}

export interface ConversationContextRecord {
  view: ContextView;
  destinationVerified: boolean;
  updatedAt: string;
}

export interface ContextStore {
  get(conversationId: string, fallbackDestination?: Partial<Destination>): ContextView;
  getRecord(
    conversationId: string,
    fallbackDestination?: Partial<Destination>,
  ): ConversationContextRecord;
  ensure(
    conversationId: string,
    destination: Destination,
    options?: {
      memory?: boolean;
      skills?: boolean;
      destinationVerified?: boolean;
    },
  ): ContextView;
  update(params: {
    conversationId: string;
    expectedRevision: Revision;
    memory?: boolean;
    skills?: boolean;
    destination?: Destination;
    destinationVerified?: boolean;
  }): ContextView;
  isMemoryEnabled(conversationId: string): boolean;
  isSkillsEnabled(conversationId: string): boolean;
  isDestinationVerified(conversationId: string): boolean;
  bumpAllSkillsEnabledRevisions(): ContextView[];
}

interface RawContextRow {
  conversation_id: string;
  provider_id: string | null;
  model_id: string | null;
  endpoint_id: string | null;
  memory_enabled: number;
  skills_enabled: number;
  rev_seq: number;
  destination_verified: number;
  context_revision: string;
  updated_at: string;
}

export function initialContextRevision(conversationId: string): Revision {
  return `ctx:${conversationId}:0`;
}

function nextContextRevision(conversationId: string, seq: number): Revision {
  const nonce = crypto.randomBytes(4).toString('hex');
  return `ctx:${conversationId}:${seq}:${nonce}`;
}

function rowToRecord(
  conversationId: string,
  row: RawContextRow | undefined,
  fallbackDestination?: Partial<Destination>,
): ConversationContextRecord {
  if (!row) {
    return {
      view: {
        conversationId,
        revision: initialContextRevision(conversationId),
        destination: {
          providerId: fallbackDestination?.providerId ?? '',
          modelId: fallbackDestination?.modelId ?? '',
          endpointId: fallbackDestination?.endpointId ?? '',
        },
        memory: true,
        skills: true,
      },
      destinationVerified: false,
      updatedAt: '',
    };
  }
  return {
    view: {
      conversationId: row.conversation_id,
      revision: row.context_revision,
      destination: {
        providerId: row.provider_id ?? fallbackDestination?.providerId ?? '',
        modelId: row.model_id ?? fallbackDestination?.modelId ?? '',
        endpointId: row.endpoint_id ?? fallbackDestination?.endpointId ?? '',
      },
      memory: row.memory_enabled !== 0,
      skills: row.skills_enabled !== 0,
    },
    destinationVerified: row.destination_verified !== 0,
    updatedAt: row.updated_at,
  };
}

/**
 * Per-conversation context store owning destination bindings, shared-memory toggle,
 * skills toggle, and optimistic context revisions in `WorkspaceStore`.
 */
export function createContextStore(workspace: WorkspaceStore): ContextStore {
  const selectRow = (
    db: Parameters<WorkspaceStore['transaction']>[0] extends (d: infer D) => unknown ? D : never,
    conversationId: string,
  ): RawContextRow | undefined => {
    return db
      .prepare(
        `SELECT conversation_id, provider_id, model_id, endpoint_id,
                memory_enabled, skills_enabled, rev_seq, destination_verified,
                context_revision, updated_at
         FROM conversation_context
         WHERE conversation_id = ?`,
      )
      .get(conversationId) as RawContextRow | undefined;
  };

  return {
    getRecord(
      conversationId: string,
      fallbackDestination?: Partial<Destination>,
    ): ConversationContextRecord {
      return workspace.transaction((db) =>
        rowToRecord(conversationId, selectRow(db, conversationId), fallbackDestination),
      );
    },

    get(conversationId: string, fallbackDestination?: Partial<Destination>): ContextView {
      return this.getRecord(conversationId, fallbackDestination).view;
    },

    ensure(
      conversationId: string,
      destination: Destination,
      options?: {
        memory?: boolean;
        skills?: boolean;
        destinationVerified?: boolean;
      },
    ): ContextView {
      const now = new Date().toISOString();
      return workspace.transaction((db) => {
        const existing = selectRow(db, conversationId);
        if (existing) {
          const curProvider = existing.provider_id ?? '';
          const curModel = existing.model_id ?? '';
          const curEndpoint = existing.endpoint_id ?? '';
          const wantsEndpointBackfill =
            curEndpoint.length === 0 && destination.endpointId.length > 0;
          const wantsProviderBackfill =
            curProvider.length === 0 && destination.providerId.length > 0;
          const wantsModelBackfill =
            curModel.length === 0 && destination.modelId.length > 0;
          if (!wantsEndpointBackfill && !wantsProviderBackfill && !wantsModelBackfill) {
            return rowToRecord(conversationId, existing, destination).view;
          }
          const nextProvider = curProvider || destination.providerId || null;
          const nextModel = curModel || destination.modelId || null;
          const nextEndpoint = curEndpoint || destination.endpointId || null;
          db.prepare(
            `UPDATE conversation_context
             SET provider_id = ?, model_id = ?, endpoint_id = ?, updated_at = ?
             WHERE conversation_id = ?`,
          ).run(nextProvider, nextModel, nextEndpoint, now, conversationId);
          return rowToRecord(conversationId, selectRow(db, conversationId), destination).view;
        }

        const seq = 1;
        const rev = nextContextRevision(conversationId, seq);
        const memVal = options?.memory === false ? 0 : 1;
        const skillsVal = options?.skills === false ? 0 : 1;
        const verifiedVal = options?.destinationVerified ? 1 : 0;

        db.prepare(
          `INSERT INTO conversation_context (
            conversation_id, provider_id, model_id, endpoint_id,
            memory_enabled, skills_enabled, rev_seq, destination_verified,
            context_revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          conversationId,
          destination.providerId || null,
          destination.modelId || null,
          destination.endpointId || null,
          memVal,
          skillsVal,
          seq,
          verifiedVal,
          rev,
          now,
        );
        return rowToRecord(conversationId, selectRow(db, conversationId), destination).view;
      });
    },

    update(params: {
      conversationId: string;
      expectedRevision: Revision;
      memory?: boolean;
      skills?: boolean;
      destination?: Destination;
      destinationVerified?: boolean;
    }): ContextView {
      const now = new Date().toISOString();
      return workspace.transaction((db) => {
        const existing = selectRow(db, params.conversationId);
        const currentRev = existing?.context_revision ?? initialContextRevision(params.conversationId);
        if (currentRev !== params.expectedRevision) {
          throw new ContextPolicyConflictError(
            `Expected context revision "${params.expectedRevision}", but current revision is "${currentRev}"`,
            currentRev,
            existing?.updated_at,
          );
        }

        const nextSeq = (existing?.rev_seq ?? 0) + 1;
        const nextRev = nextContextRevision(params.conversationId, nextSeq);
        const nextProvider =
          params.destination !== undefined
            ? params.destination.providerId || null
            : (existing?.provider_id ?? null);
        const nextModel =
          params.destination !== undefined
            ? params.destination.modelId || null
            : (existing?.model_id ?? null);
        const nextEndpoint =
          params.destination !== undefined
            ? params.destination.endpointId || null
            : (existing?.endpoint_id ?? null);
        const nextMemory =
          params.memory !== undefined
            ? params.memory
              ? 1
              : 0
            : (existing?.memory_enabled ?? 1);
        const nextSkills =
          params.skills !== undefined
            ? params.skills
              ? 1
              : 0
            : (existing?.skills_enabled ?? 1);
        const nextVerified =
          params.destinationVerified !== undefined
            ? params.destinationVerified
              ? 1
              : 0
            : (existing?.destination_verified ?? 0);

        db.prepare(
          `INSERT INTO conversation_context (
            conversation_id, provider_id, model_id, endpoint_id,
            memory_enabled, skills_enabled, rev_seq, destination_verified,
            context_revision, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(conversation_id) DO UPDATE SET
            provider_id = excluded.provider_id,
            model_id = excluded.model_id,
            endpoint_id = excluded.endpoint_id,
            memory_enabled = excluded.memory_enabled,
            skills_enabled = excluded.skills_enabled,
            rev_seq = excluded.rev_seq,
            destination_verified = excluded.destination_verified,
            context_revision = excluded.context_revision,
            updated_at = excluded.updated_at`,
        ).run(
          params.conversationId,
          nextProvider,
          nextModel,
          nextEndpoint,
          nextMemory,
          nextSkills,
          nextSeq,
          nextVerified,
          nextRev,
          now,
        );

        return rowToRecord(params.conversationId, selectRow(db, params.conversationId)).view;
      });
    },

    isMemoryEnabled(conversationId: string): boolean {
      return workspace.transaction((db) => {
        const row = db
          .prepare('SELECT memory_enabled FROM conversation_context WHERE conversation_id = ?')
          .get(conversationId) as { memory_enabled?: number } | undefined;
        return row ? row.memory_enabled !== 0 : true;
      });
    },

    isSkillsEnabled(conversationId: string): boolean {
      return workspace.transaction((db) => {
        const row = db
          .prepare('SELECT skills_enabled FROM conversation_context WHERE conversation_id = ?')
          .get(conversationId) as { skills_enabled?: number } | undefined;
        return row ? row.skills_enabled !== 0 : true;
      });
    },

    isDestinationVerified(conversationId: string): boolean {
      return workspace.transaction((db) => {
        const row = db
          .prepare('SELECT destination_verified FROM conversation_context WHERE conversation_id = ?')
          .get(conversationId) as { destination_verified?: number } | undefined;
        return row ? row.destination_verified !== 0 : false;
      });
    },

    bumpAllSkillsEnabledRevisions(): ContextView[] {
      const now = new Date().toISOString();
      return workspace.transaction((db) => {
        const rows = db
          .prepare(
            'SELECT conversation_id, rev_seq FROM conversation_context WHERE skills_enabled != 0',
          )
          .all() as Array<{ conversation_id: string; rev_seq: number }>;
        const stmt = db.prepare(
          `UPDATE conversation_context
           SET rev_seq = ?, context_revision = ?, updated_at = ?
           WHERE conversation_id = ?`,
        );
        const updated: ContextView[] = [];
        for (const row of rows) {
          const nextSeq = (row.rev_seq ?? 0) + 1;
          const nextRev = nextContextRevision(row.conversation_id, nextSeq);
          stmt.run(nextSeq, nextRev, now, row.conversation_id);
          updated.push(rowToRecord(row.conversation_id, selectRow(db, row.conversation_id)).view);
        }
        return updated;
      });
    },
  };
}

const KNOWN_DISTROS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'ubuntu', pattern: /\bubuntu\b/i },
  { id: 'debian', pattern: /\bdebian\b/i },
  { id: 'fedora', pattern: /\bfedora\b/i },
  { id: 'arch', pattern: /\barch(?:\s+linux)?\b/i },
  { id: 'cachyos', pattern: /\bcachyos\b/i },
  { id: 'nixos', pattern: /\bnixos\b/i },
  { id: 'opensuse', pattern: /\bopensuse\b/i },
  { id: 'alpine', pattern: /\balpine(?:\s+linux)?\b/i },
  { id: 'manjaro', pattern: /\bmanjaro\b/i },
  { id: 'gentoo', pattern: /\bgentoo\b/i },
];

const KNOWN_AUDIO: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'pipewire', pattern: /\bpipewire\b/i },
  { id: 'pulseaudio', pattern: /\bpulseaudio\b/i },
];

const KNOWN_SESSIONS: ReadonlyArray<{ id: 'wayland' | 'x11'; pattern: RegExp }> = [
  { id: 'wayland', pattern: /\bwayland\b/i },
  { id: 'x11', pattern: /\bx11\b|\bxorg\b/i },
];

const KNOWN_SHELLS: ReadonlyArray<{ id: string; pattern: RegExp }> = [
  { id: 'bash', pattern: /(?:\/bin\/bash|\bbash\b)/i },
  { id: 'zsh', pattern: /(?:\/bin\/zsh|\bzsh\b)/i },
  { id: 'fish', pattern: /(?:\/bin\/fish|\bfish\b)/i },
];

function findMatchingLine(content: string, pattern: RegExp): string | undefined {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length > 0 && pattern.test(line)) {
      return line.length > 140 ? `${line.slice(0, 139)}…` : line;
    }
  }
  return undefined;
}

/**
 * Compares readable free-form notes against refreshed machine profile fields without
 * mutating any notes. Surfaces dated conflicts so the owner can review both values.
 */
export function detectMemoryProfileConflicts(
  memoryContent: string,
  profile: MachineProfile,
  noteObservedAt?: string,
): MemoryProfileConflict[] {
  if (!memoryContent || memoryContent.trim().length === 0) {
    return [];
  }

  const conflicts: MemoryProfileConflict[] = [];
  const profileDistroText = `${profile.distro.id} ${profile.distro.name} ${profile.distro.prettyName}`.toLowerCase();

  // Distro conflict
  for (const candidate of KNOWN_DISTROS) {
    if (profileDistroText.includes(candidate.id)) {
      continue;
    }
    // Arch-based derivatives like CachyOS often validly mention Arch packages; avoid false positive for 'arch' on cachyos/manjaro.
    if (
      candidate.id === 'arch' &&
      (profileDistroText.includes('cachyos') || profileDistroText.includes('manjaro'))
    ) {
      continue;
    }
    const excerpt = findMatchingLine(memoryContent, candidate.pattern);
    if (excerpt) {
      conflicts.push({
        field: 'distro',
        noteExcerpt: excerpt,
        ...(noteObservedAt !== undefined ? { noteObservedAt } : {}),
        profileValue: profile.distro.prettyName || profile.distro.name || profile.distro.id,
        profileCollectedAt: profile.collectedAt,
      });
      break;
    }
  }

  // Session type conflict (wayland vs x11)
  if (profile.session.sessionType === 'wayland' || profile.session.sessionType === 'x11') {
    for (const candidate of KNOWN_SESSIONS) {
      if (candidate.id === profile.session.sessionType) {
        continue;
      }
      const excerpt = findMatchingLine(memoryContent, candidate.pattern);
      if (excerpt) {
        const profileVal = profile.session.desktop
          ? `${profile.session.sessionType} (${profile.session.desktop})`
          : profile.session.sessionType;
        conflicts.push({
          field: 'session',
          noteExcerpt: excerpt,
          ...(noteObservedAt !== undefined ? { noteObservedAt } : {}),
          profileValue: profileVal,
          profileCollectedAt: profile.collectedAt,
        });
        break;
      }
    }
  }

  // Audio stack conflict
  if (profile.audioStack) {
    const lowerAudio = profile.audioStack.toLowerCase();
    for (const candidate of KNOWN_AUDIO) {
      if (lowerAudio.includes(candidate.id)) {
        continue;
      }
      const excerpt = findMatchingLine(memoryContent, candidate.pattern);
      if (excerpt) {
        conflicts.push({
          field: 'audio',
          noteExcerpt: excerpt,
          ...(noteObservedAt !== undefined ? { noteObservedAt } : {}),
          profileValue: profile.audioStack,
          profileCollectedAt: profile.collectedAt,
        });
        break;
      }
    }
  }

  // Login shell conflict
  if (profile.shell) {
    const lowerShell = profile.shell.toLowerCase();
    for (const candidate of KNOWN_SHELLS) {
      if (lowerShell.endsWith(`/${candidate.id}`) || lowerShell === candidate.id) {
        continue;
      }
      const excerpt = findMatchingLine(memoryContent, candidate.pattern);
      if (excerpt) {
        conflicts.push({
          field: 'shell',
          noteExcerpt: excerpt,
          ...(noteObservedAt !== undefined ? { noteObservedAt } : {}),
          profileValue: profile.shell,
          profileCollectedAt: profile.collectedAt,
        });
        break;
      }
    }
  }

  return conflicts;
}
