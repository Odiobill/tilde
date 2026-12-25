import os from 'node:os';
import {
  defineExtension,
  defineSignal,
  defineTool,
  section,
  type Extension,
  type TaskId,
  type ToolExecutionResult,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import {
  checkCommandGuardrails,
  editFilePatch,
  listDirectory,
  PlanAlreadySettledError,
  PlanStore,
  readFileSlice,
  runUserShell,
  writeFileFull,
  type MemoryStore,
} from '@tilde/linux';
import type {
  MachineProfile,
  PlanCheckPayload,
  PlanStatus,
  PlanStep,
  Schedule,
  ScheduleDefinitionInput,
  SkillRef,
} from '@tilde/protocol';
import { Type } from 'typebox';
import type { MemoryJournal } from './memory-history.js';
import { buildSystemPrompt } from './prompt.js';

export interface PlanSignalPayload {
  planId: string;
  status: PlanStatus;
  decision?: string;
  exitCode?: number | null;
  outputTail?: string;
  error?: string;
}

const PlanSignalSchema = Type.Object({
  planId: Type.String(),
  status: Type.String(),
  decision: Type.Optional(Type.String()),
  exitCode: Type.Optional(Type.Union([Type.Integer(), Type.Null()])),
  outputTail: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

export const PLAN_DECISION_SIGNAL = defineSignal({
  name: 'tilde.plan_decision',
  version: 1,
  schema: PlanSignalSchema,
});

export interface TildeToolsDeps {
  memory: MemoryStore;
  memoryJournal?: MemoryJournal;
  isMemoryEnabled?: (conversationId: string) => boolean | Promise<boolean>;
  isSkillsEnabled?: (conversationId: string) => boolean | Promise<boolean>;
  getSkillPromptState?: (conversationId: string) => Promise<{
    skillsEnabled: boolean;
    catalog?: { text: string; omitted: number };
    selectedSkillText?: string;
  }>;
  loadSkillForConversation?: (
    conversationId: string,
    ref: SkillRef,
    reference?: string,
  ) => Promise<{ text: string; name: string; digest: string; reference?: string }>;
  proposeSchedule?: (definition: ScheduleDefinitionInput) => Promise<Schedule>;
  assertDispatchContext?: (conversationId: string) => Promise<void>;
  planStore: PlanStore;
  getProfile: () => Promise<MachineProfile>;
  onActivityOutput?: (
    conversationId: string,
    callId: string,
    stream: 'stdout' | 'stderr' | undefined,
    chunk: string,
  ) => void;
  onPlanPending?: (
    plan: PlanCheckPayload,
    taskId: TaskId,
    callId: string,
  ) => void;
  onPlanCancelled?: (plan: PlanCheckPayload) => void;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toolError(
  message: string,
  code?: string,
  details?: Record<string, unknown>,
): ToolExecutionResult {
  return {
    isError: true,
    output: [{ type: 'text', text: code ? `${code}: ${message}` : message }],
    diagnostics: [{ severity: 'error', ...(code ? { code } : {}), message }],
    ...(details !== undefined ? { details: details as ToolExecutionResult['details'] } : {}),
  };
}

const shellRunParameters = Type.Object({
  command: Type.String({ description: 'Shell command to execute in the user environment.' }),
  cwd: Type.Optional(Type.String({ description: 'Optional working directory.' })),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 600_000,
      description: 'Timeout in milliseconds (default 120000).',
    }),
  ),
});

const fileReadParameters = Type.Object({
  path: Type.String({ description: 'Path to the UTF-8 file to read.' }),
  startLine: Type.Optional(
    Type.Integer({ minimum: 1, description: '1-based start line (default 1).' }),
  ),
  endLine: Type.Optional(
    Type.Integer({ minimum: 1, description: '1-based inclusive end line.' }),
  ),
  maxBytes: Type.Optional(
    Type.Integer({ minimum: 0, description: 'Maximum UTF-8 bytes to return.' }),
  ),
});

const fileWriteParameters = Type.Object({
  path: Type.String({ description: 'Target file path (parent directories created automatically).' }),
  content: Type.String({ description: 'Full UTF-8 text content to write.' }),
});

const fileEditParameters = Type.Object({
  path: Type.String({ description: 'Target file path to patch.' }),
  oldText: Type.String({ description: 'Exact single-occurrence text to replace.' }),
  newText: Type.String({ description: 'Replacement text.' }),
});

const dirListParameters = Type.Object({
  path: Type.String({ description: 'Directory path to list.' }),
  maxEntries: Type.Optional(
    Type.Integer({ minimum: 0, description: 'Maximum number of entries to return.' }),
  ),
});

const memoryReadParameters = Type.Object({});

const memoryAppendParameters = Type.Object({
  note: Type.String({ description: 'Concise durable note to append to memory.md.' }),
});

const skillLoadParameters = Type.Object({
  id: Type.String({ description: 'Opaque skill ID from the enabled Local Skills catalog.' }),
  digest: Type.String({ description: 'Exact approved SHA-256 digest of the skill revision.' }),
  reference: Type.Optional(
    Type.String({
      description: 'Optional relative reference file path under references/ to load.',
    }),
  ),
});

const planStepSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('shell'),
    command: Type.String({ description: 'Shell command to run verbatim.' }),
    cwd: Type.Optional(Type.String({ description: 'Optional working directory for this command.' })),
  }),
  Type.Object({
    kind: Type.Literal('write_file'),
    path: Type.String({ description: 'File path to write.' }),
    content: Type.String({ description: 'Exact file content to write.' }),
  }),
  Type.Object({
    kind: Type.Literal('edit_file'),
    path: Type.String({ description: 'File path to edit.' }),
    oldText: Type.String({ description: 'Exact unique text to replace.' }),
    newText: Type.String({ description: 'Replacement text.' }),
  }),
]);

const proposePlanParameters = Type.Object({
  summary: Type.String({ description: 'Plain-language summary of what this plan will do.' }),
  warning: Type.Optional(
    Type.String({ description: 'Plain-language warning describing risks or side effects.' }),
  ),
  requiresRoot: Type.Boolean({
    description: 'True if any step requires root / elevated privileges.',
  }),
  steps: Type.Array(planStepSchema, {
    minItems: 1,
    description: 'Ordered, frozen list of steps to execute verbatim upon approval.',
  }),
});

function formatPlanResultText(plan: PlanCheckPayload): string {
  return JSON.stringify({
    planId: plan.planId,
    status: plan.status,
    decision: plan.decision,
    summary: plan.summary,
    requiresRoot: plan.requiresRoot,
    exitCode: plan.exitCode ?? null,
    ...(plan.error !== undefined ? { error: plan.error } : {}),
    ...(plan.outputTail !== undefined ? { outputTail: plan.outputTail } : {}),
  });
}

function buildPlanWakeResult(
  payload: { planId: string; status: string; error?: string },
  text: string,
): ToolExecutionResult<{ [key: string]: string }> {
  const failed = payload.status === 'failed' || payload.status === 'interrupted';
  return {
    ...(failed ? { isError: true } : {}),
    output: [{ type: 'text', text }],
    details: { planId: payload.planId, status: payload.status },
    ...(failed && payload.error
      ? {
          diagnostics: [
            {
              severity: 'error',
              ...(payload.status === 'interrupted' ? { code: 'interrupted' } : {}),
              message: payload.error,
            },
          ],
        }
      : {}),
  };
}

function isTerminalPlanStatus(status: PlanStatus): boolean {
  return (
    status === 'completed' ||
    status === 'failed' ||
    status === 'skipped' ||
    status === 'interrupted'
  );
}

/**
 * Creates Tilde's core extension providing system prompt injection, user-env tools,
 * living memory tools, and the suspendable `propose_plan` Plan Check tool.
 */
export function createTildeToolsExtension(deps: TildeToolsDeps): Extension {
  const shellRun = defineTool({
    name: 'shell_run',
    description:
      'Execute a shell command in the real user login environment (no TTY, SUDO_ASKPASS=/bin/false). Destructive targets are blocked and require propose_plan.',
    replay: 'unsafe',
    callers: ['model', 'tools'],
    parameters: shellRunParameters,
    async execute(args, api, context) {
      const homeDir = process.env.HOME?.trim() || os.homedir();
      const verdict = checkCommandGuardrails(args.command, homeDir);
      if (!verdict.allowed) {
        return toolError(verdict.reason, verdict.code);
      }

      const conversationId = String(api.conversationId);
      try {
        const result = await runUserShell({
          command: args.command,
          cwd: args.cwd,
          timeoutMs: args.timeoutMs,
          signal: context.abortSignal,
          onOutput: (chunk) => {
            api.output(chunk.text);
            deps.onActivityOutput?.(conversationId, api.callId, chunk.stream, chunk.text);
          },
        });

        const combined = [result.stdout, result.stderr].filter(Boolean).join('\n');
        const details = {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          truncated: result.truncated,
          durationMs: result.durationMs,
        };

        if (result.timedOut || result.exitCode !== 0) {
          const msg = result.timedOut
            ? 'Command timed out'
            : `Command exited with code ${result.exitCode ?? 'null'}`;
          return {
            isError: true,
            output: [{ type: 'text', text: combined || msg }],
            diagnostics: [{ severity: 'error', message: msg }],
            details,
          };
        }

        return {
          output: [{ type: 'text', text: combined || '(completed with no output)' }],
          details,
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const fileRead = defineTool({
    name: 'file_read',
    description: 'Read a 1-based inclusive line slice of a UTF-8 file on the machine.',
    replay: 'safe',
    callers: ['model', 'tools'],
    parameters: fileReadParameters,
    async execute(args) {
      try {
        const result = await readFileSlice(args.path, {
          startLine: args.startLine,
          endLine: args.endLine,
          maxBytes: args.maxBytes,
        });
        return {
          output: [{ type: 'text', text: result.content }],
          details: { totalLines: result.totalLines, truncated: result.truncated },
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const fileWrite = defineTool({
    name: 'file_write',
    description: 'Write full UTF-8 content to a user-owned file, creating parent directories if needed.',
    replay: 'unsafe',
    callers: ['model', 'tools'],
    parameters: fileWriteParameters,
    async execute(args) {
      try {
        const result = await writeFileFull(args.path, args.content);
        return {
          output: [{ type: 'text', text: `Wrote ${result.bytesWritten} bytes to ${args.path}` }],
          details: { bytesWritten: result.bytesWritten },
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const fileEdit = defineTool({
    name: 'file_edit',
    description: 'Apply an exact single-occurrence text replacement to a user-owned file.',
    replay: 'unsafe',
    callers: ['model', 'tools'],
    parameters: fileEditParameters,
    async execute(args) {
      try {
        const result = await editFilePatch(args.path, args.oldText, args.newText);
        return {
          output: [{ type: 'text', text: `Patched ${args.path} (${result.replacements} replacement)` }],
          details: { replacements: result.replacements },
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const dirList = defineTool({
    name: 'dir_list',
    description: 'List directory entries sorted by name with kind and byte size.',
    replay: 'safe',
    callers: ['model', 'tools'],
    parameters: dirListParameters,
    async execute(args) {
      try {
        const entries = await listDirectory(args.path, { maxEntries: args.maxEntries });
        return {
          output: [{ type: 'text', text: JSON.stringify(entries, null, 2) }],
          details: { count: entries.length },
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const memoryRead = defineTool({
    name: 'memory_read',
    description: 'Read the current contents of living machine memory (memory.md).',
    replay: 'safe',
    callers: ['model', 'tools'],
    parameters: memoryReadParameters,
    async execute(_args, api) {
      try {
        const enabled = deps.isMemoryEnabled
          ? await deps.isMemoryEnabled(String(api.conversationId))
          : true;
        if (!enabled) {
          return toolError(
            'Shared machine memory is disabled for this conversation.',
            'MEMORY_DISABLED',
          );
        }
        const content = deps.memoryJournal
          ? (await deps.memoryJournal.readNotes()).content
          : await deps.memory.read();
        return {
          output: [{ type: 'text', text: content || '(empty)' }],
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const memoryAppend = defineTool({
    name: 'memory_append',
    description: 'Append a concise durable machine fact or user preference to memory.md.',
    replay: 'unsafe',
    callers: ['model', 'tools'],
    parameters: memoryAppendParameters,
    async execute(args, api) {
      try {
        const enabled = deps.isMemoryEnabled
          ? await deps.isMemoryEnabled(String(api.conversationId))
          : true;
        if (!enabled) {
          return toolError(
            'Shared machine memory is disabled for this conversation.',
            'MEMORY_DISABLED',
          );
        }
        const next = deps.memoryJournal
          ? (
              await deps.memoryJournal.appendNotes(args.note, 'assistant', {
                sourceConversationId: String(api.conversationId),
              })
            ).content
          : await deps.memory.append(args.note);
        return {
          output: [{ type: 'text', text: `Updated memory.md (${Buffer.byteLength(next, 'utf8')} bytes)` }],
        };
      } catch (err) {
        return toolError(errorMessage(err));
      }
    },
  });

  const proposePlan = defineTool<
    typeof proposePlanParameters,
    { [key: string]: string },
    { planId: string }
  >({
    name: 'propose_plan',
    description:
      'Propose a frozen, inspectable execution plan for explicit user approval before running privileged (requiresRoot) or high-impact/destructive steps.',
    replay: 'unsafe',
    callers: ['model'],
    parameters: proposePlanParameters,
    async execute(args, api, context) {
      if (api.wake !== undefined && api.checkpoint?.planId) {
        const planId = api.checkpoint.planId;
        const latest = await deps.planStore.get(planId);
        if (latest && isTerminalPlanStatus(latest.status)) {
          return buildPlanWakeResult(latest, formatPlanResultText(latest));
        }

        const signalState = await api.readSignal(PLAN_DECISION_SIGNAL, planId, context);
        if (signalState?.kind === 'value') {
          const sig = signalState.value;
          return buildPlanWakeResult(sig, JSON.stringify(sig));
        }

        if (latest) {
          return buildPlanWakeResult(latest, formatPlanResultText(latest));
        }

        return {
          isError: true,
          output: [{ type: 'text', text: `PLAN_NOT_FOUND: Plan "${planId}" not found after wake` }],
          diagnostics: [{ severity: 'error', code: 'PLAN_NOT_FOUND', message: `Plan "${planId}" not found after wake` }],
          details: { planId, status: 'failed' },
        };
      }

      const conversationId = String(api.conversationId);
      const plan = await deps.planStore.create({
        conversationId,
        summary: args.summary,
        ...(args.warning !== undefined ? { warning: args.warning } : {}),
        requiresRoot: args.requiresRoot,
        steps: args.steps as PlanStep[],
      });

      await api.details({ planId: plan.planId, status: plan.status }, context);
      deps.onPlanPending?.(plan, api.taskId, api.callId);

      return {
        kind: 'sleep',
        checkpoint: { planId: plan.planId },
        signals: [PLAN_DECISION_SIGNAL.key(plan.planId)],
      };
    },
    async cancel(_args, api) {
      const planId = api.checkpoint?.planId;
      if (!planId) {
        return;
      }
      const current = await deps.planStore.get(planId);
      if (!current) {
        return;
      }
      if (current.status === 'pending' || current.status === 'awaiting_elevation') {
        try {
          const updated = await deps.planStore.transition(
            planId,
            ['pending', 'awaiting_elevation'],
            {
              status: 'interrupted',
              exitCode: null,
              error: 'Run was cancelled while awaiting plan execution',
            },
          );
          deps.onPlanCancelled?.(updated);
        } catch (err) {
          if (!(err instanceof PlanAlreadySettledError)) {
            throw err;
          }
        }
      }
    },
  });

  const skillLoad = defineTool({
    name: 'skill_load',
    description:
      'Load approved instructions or a specific reference file for an enabled local skill by exact id and digest.',
    replay: 'safe',
    callers: ['model'],
    parameters: skillLoadParameters,
    async execute(args, api) {
      const conversationId = String(api.conversationId);
      const skillsEnabled = deps.isSkillsEnabled
        ? await deps.isSkillsEnabled(conversationId)
        : true;
      if (!skillsEnabled) {
        return toolError(
          'Local skills are disabled for this conversation.',
          'SKILLS_DISABLED',
        );
      }
      if (!deps.loadSkillForConversation) {
        return toolError('Skill loading is unavailable.', 'SKILLS_UNAVAILABLE');
      }
      try {
        const loaded = await deps.loadSkillForConversation(
          conversationId,
          { id: args.id, digest: args.digest },
          args.reference,
        );
        return {
          output: [{ type: 'text', text: loaded.text }],
          details: {
            skillId: args.id,
            skillName: loaded.name,
            digest: loaded.digest,
            ...(loaded.reference ? { reference: loaded.reference } : {}),
          },
        };
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'SKILL_LOAD_FAILED';
        return toolError(errorMessage(err), code);
      }
    },
  });

  const proposeScheduleParameters = Type.Object({
    hour: Type.Integer({ minimum: 0, maximum: 23, description: 'Host-local hour (0–23).' }),
    minute: Type.Integer({ minimum: 0, maximum: 59, description: 'Host-local minute (0–59).' }),
    weekdays: Type.Array(Type.Integer({ minimum: 0, maximum: 6 }), {
      minItems: 1,
      maxItems: 7,
      description: 'Unique weekdays (0=Sun through 6=Sat; all 7 for daily).',
    }),
    mountId: Type.String({ description: 'Validated host mount point (e.g. /mnt/backup).' }),
    backupBytes: Type.String({ description: 'Positive base-10 integer string for expected backup bytes.' }),
  });

  const proposeSchedule = defineTool({
    name: 'propose_schedule',
    description:
      'Draft a disabled scheduled disk headroom report definition for user review. Never edits crontab, never arms or enables cron, and never runs commands.',
    parameters: proposeScheduleParameters,
    async execute(args) {
      if (!deps.proposeSchedule) {
        return toolError('Schedule proposals are unavailable.', 'SCHEDULES_UNAVAILABLE');
      }
      try {
        const proposed = await deps.proposeSchedule({
          hour: args.hour,
          minute: args.minute,
          weekdays: args.weekdays,
          mountId: args.mountId,
          backupBytes: args.backupBytes,
        });
        return {
          output: [
            {
              type: 'text',
              text: [
                `Created disabled schedule proposal ${proposed.id} (revision ${proposed.revision}).`,
                `Host time zone: ${proposed.zone}. Mount: ${proposed.mountId}. Expected backup bytes: ${proposed.backupBytes}.`,
                `Default mode: deterministic local disk report (0 model calls).`,
                `To review and arm via user cron, the owner must run in an interactive host terminal: tilde schedule install ${proposed.id}`,
              ].join('\n'),
            },
          ],
          details: {
            scheduleId: proposed.id,
            revision: proposed.revision,
            status: proposed.status ?? 'disabled',
          },
        };
      } catch (err) {
        const code =
          typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : 'SCHEDULE_PROPOSE_FAILED';
        return toolError(errorMessage(err), code);
      }
    },
  });

  const tools: ToolRegistration[] = [
    shellRun,
    fileRead,
    fileWrite,
    fileEdit,
    dirList,
    memoryRead,
    memoryAppend,
    skillLoad,
    proposeSchedule,
    proposePlan as unknown as ToolRegistration,
  ];

  const tildePromptSection = section('tilde_context', async (input) => {
    const convId = String(input.conversationId);
    if (deps.assertDispatchContext) {
      await deps.assertDispatchContext(convId);
    }
    const memoryEnabled = deps.isMemoryEnabled ? await deps.isMemoryEnabled(convId) : true;
    const skillStatePromise: Promise<{
      skillsEnabled: boolean;
      catalog?: { text: string; omitted: number };
      selectedSkillText?: string;
    }> = deps.getSkillPromptState
      ? deps.getSkillPromptState(convId)
      : Promise.resolve({
          skillsEnabled: deps.isSkillsEnabled ? await deps.isSkillsEnabled(convId) : true,
        });
    const [profile, memory, skillState] = await Promise.all([
      deps.getProfile(),
      memoryEnabled
        ? deps.memoryJournal
          ? deps.memoryJournal.readNotes().then((snap) => snap.content)
          : deps.memory.read()
        : Promise.resolve(''),
      skillStatePromise,
    ]);
    return buildSystemPrompt(profile, memory, {
      memoryEnabled,
      skillsEnabled: skillState.skillsEnabled,
      ...(skillState.catalog ? { skillCatalog: skillState.catalog } : {}),
      ...(skillState.selectedSkillText ? { selectedSkillText: skillState.selectedSkillText } : {}),
    });
  });

  return defineExtension({
    name: 'tilde-core',
    tools,
    sections: [tildePromptSection],
  });
}
