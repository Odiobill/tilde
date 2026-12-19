import { execFile } from 'node:child_process';
import os from 'node:os';
import { promisify } from 'node:util';
import type { ToolNamespace, ToolRegistration } from '@earendil-works/pi-durable';
import { defineTool } from '@earendil-works/pi-durable';
import type { MachineProfile } from '@tilde/protocol';
import { Type } from 'typebox';
import { listDirectory, readFileSlice } from './files.js';
import { checkCommandGuardrails } from './guardrails.js';
import { runUserShell } from './shell.js';

const execFileAsync = promisify(execFile);

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_JOURNAL_LINES = 100;
const DEFAULT_SYSTEMD_LINES = 20;
const MAX_EXEC_OUTPUT_BYTES = 256 * 1024;

export const LINUX_CODEMODE_NAMESPACE: ToolNamespace = {
  name: 'linux',
  description:
    'Read-only Linux inspection helpers for files, directories, machine profile, systemd status, journal logs, and diagnostic commands.',
};

export interface LinuxCodemodeDeps {
  profile: () => Promise<MachineProfile>;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function toolErrorResult(message: string) {
  return {
    isError: true,
    output: [{ type: 'text' as const, text: message }],
    diagnostics: [{ severity: 'error' as const, message }],
  };
}

function capUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}

async function execReadOnlyBinary(
  command: string,
  args: string[],
  timeoutMs: number,
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  missingBinary?: boolean;
}> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      timeout: timeoutMs,
      maxBuffer: MAX_EXEC_OUTPUT_BYTES * 2,
      encoding: 'utf8',
    });
    const outCapped = capUtf8(stdout, MAX_EXEC_OUTPUT_BYTES);
    const errCapped = capUtf8(stderr, MAX_EXEC_OUTPUT_BYTES);
    return {
      exitCode: 0,
      stdout: outCapped.text,
      stderr: errCapped.text,
      truncated: outCapped.truncated || errCapped.truncated,
    };
  } catch (err) {
    const execErr = err as NodeJS.ErrnoException & {
      code?: string | number;
      stdout?: string;
      stderr?: string;
    };
    if (execErr.code === 'ENOENT') {
      return {
        exitCode: null,
        stdout: '',
        stderr: `${command} is not installed on this host`,
        truncated: false,
        missingBinary: true,
      };
    }
    const exitCode = typeof execErr.code === 'number' ? execErr.code : 1;
    const outCapped = capUtf8(execErr.stdout ?? '', MAX_EXEC_OUTPUT_BYTES);
    const errCapped = capUtf8(
      execErr.stderr ?? errorMessage(err),
      MAX_EXEC_OUTPUT_BYTES,
    );
    return {
      exitCode,
      stdout: outCapped.text,
      stderr: errCapped.text,
      truncated: outCapped.truncated || errCapped.truncated,
    };
  }
}

const linuxReadFileParameters = Type.Object({
  path: Type.String({ description: 'Absolute or relative path to the file to read.' }),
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

const linuxReadFileOutput = Type.Object({
  content: Type.String(),
  totalLines: Type.Integer(),
  truncated: Type.Boolean(),
});

const linuxListDirParameters = Type.Object({
  path: Type.String({ description: 'Directory path to list.' }),
  maxEntries: Type.Optional(
    Type.Integer({ minimum: 0, description: 'Maximum number of entries to return.' }),
  ),
});

const linuxListDirOutput = Type.Object({
  entries: Type.Array(
    Type.Object({
      name: Type.String(),
      kind: Type.Union([
        Type.Literal('file'),
        Type.Literal('dir'),
        Type.Literal('symlink'),
        Type.Literal('other'),
      ]),
      size: Type.Integer(),
    }),
  ),
});

const linuxCommandParameters = Type.Object({
  command: Type.String({ description: 'Read-only Linux diagnostic command to execute.' }),
  cwd: Type.Optional(Type.String({ description: 'Optional working directory.' })),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 120_000,
      description: 'Timeout in milliseconds (default 30000).',
    }),
  ),
  maxOutputBytes: Type.Optional(
    Type.Integer({ minimum: 0, description: 'Maximum combined stdout+stderr bytes.' }),
  ),
});

const linuxCommandOutput = Type.Object({
  exitCode: Type.Union([Type.Integer(), Type.Null()]),
  signal: Type.Union([Type.String(), Type.Null()]),
  stdout: Type.String(),
  stderr: Type.String(),
  truncated: Type.Boolean(),
  timedOut: Type.Boolean(),
  durationMs: Type.Number(),
});

const linuxMachineProfileParameters = Type.Object({});

const linuxMachineProfileOutput = Type.Object({
  hostname: Type.String(),
  distro: Type.Object({
    id: Type.String(),
    name: Type.String(),
    version: Type.String(),
    prettyName: Type.String(),
  }),
  kernel: Type.String(),
  arch: Type.String(),
  initSystem: Type.Union([
    Type.Literal('systemd'),
    Type.Literal('openrc'),
    Type.Literal('runit'),
    Type.Literal('container'),
    Type.Literal('unknown'),
  ]),
  systemdUserActive: Type.Optional(Type.Boolean()),
  packageManagers: Type.Array(Type.String()),
  session: Type.Object({
    sessionType: Type.Union([
      Type.Literal('wayland'),
      Type.Literal('x11'),
      Type.Literal('headless'),
    ]),
    desktop: Type.String(),
  }),
  shell: Type.String(),
  user: Type.Optional(Type.String()),
  homeDir: Type.Optional(Type.String()),
  cpuModel: Type.String(),
  cpuCores: Type.Optional(Type.Integer()),
  memoryGb: Type.Number(),
  rootDiskFreeGb: Type.Optional(Type.Number()),
  homeDiskFreeGb: Type.Optional(Type.Number()),
  gpus: Type.Optional(Type.Array(Type.String())),
  audioStack: Type.Optional(Type.String()),
  networkManager: Type.Optional(Type.String()),
  collectedAt: Type.String(),
});

const linuxSystemdStatusParameters = Type.Object({
  unit: Type.Optional(
    Type.String({
      description: 'Optional systemd unit name (e.g. "bluetooth.service"). Omit for system summary.',
    }),
  ),
  user: Type.Optional(
    Type.Boolean({ description: 'Query systemd --user instead of the system manager.' }),
  ),
  lines: Type.Optional(
    Type.Integer({
      minimum: 0,
      maximum: 200,
      description: 'Number of recent log lines to include (default 20).',
    }),
  ),
});

const linuxSystemdStatusOutput = Type.Object({
  exitCode: Type.Union([Type.Integer(), Type.Null()]),
  stdout: Type.String(),
  stderr: Type.String(),
  truncated: Type.Boolean(),
});

const linuxJournalTailParameters = Type.Object({
  unit: Type.Optional(Type.String({ description: 'Optional systemd unit name filter.' })),
  user: Type.Optional(Type.Boolean({ description: 'Query the user journal (--user).' })),
  lines: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 500,
      description: 'Maximum number of journal lines to return (default 100).',
    }),
  ),
  since: Type.Optional(
    Type.String({ description: 'Optional --since time filter (e.g. "1 hour ago", "today").' }),
  ),
  priority: Type.Optional(
    Type.String({ description: 'Optional --priority filter (e.g. "err", "warning", "0..3").' }),
  ),
});

const linuxJournalTailOutput = Type.Object({
  exitCode: Type.Union([Type.Integer(), Type.Null()]),
  stdout: Type.String(),
  stderr: Type.String(),
  truncated: Type.Boolean(),
});

/**
 * Builds read-only Linux inspection tools grouped under the `linux` CodeMode namespace.
 */
export function createLinuxCodemodeTools(deps: LinuxCodemodeDeps): ToolRegistration[] {
  const linuxReadFile = defineTool({
    name: 'linux_read_file',
    description: 'Read a 1-based inclusive line slice of a UTF-8 file on the host.',
    namespace: LINUX_CODEMODE_NAMESPACE,
    replay: 'safe',
    callers: ['tools'],
    parameters: linuxReadFileParameters,
    structuredOutputSchema: linuxReadFileOutput,
    async execute(args) {
      try {
        const result = await readFileSlice(args.path, {
          startLine: args.startLine,
          endLine: args.endLine,
          maxBytes: args.maxBytes,
        });
        const structuredOutput = {
          content: result.content,
          totalLines: result.totalLines,
          truncated: result.truncated,
        };
        return {
          output: [{ type: 'text', text: result.content }],
          structuredOutput,
        };
      } catch (err) {
        return toolErrorResult(errorMessage(err));
      }
    },
  });

  const linuxListDir = defineTool({
    name: 'linux_list_dir',
    description: 'List directory entries sorted by name with file kind and byte size.',
    namespace: LINUX_CODEMODE_NAMESPACE,
    replay: 'safe',
    callers: ['tools'],
    parameters: linuxListDirParameters,
    structuredOutputSchema: linuxListDirOutput,
    async execute(args) {
      try {
        const entries = await listDirectory(args.path, { maxEntries: args.maxEntries });
        const structuredOutput = {
          entries: entries.map((entry) => ({
            name: entry.name,
            kind: entry.kind,
            size: entry.size,
          })),
        };
        return {
          output: [{ type: 'text', text: JSON.stringify(structuredOutput) }],
          structuredOutput,
        };
      } catch (err) {
        return toolErrorResult(errorMessage(err));
      }
    },
  });

  const linuxCommand = defineTool({
    name: 'linux_command',
    description:
      'Run a read-only Linux diagnostic command in the user environment (no TTY, SUDO_ASKPASS=/bin/false).',
    namespace: LINUX_CODEMODE_NAMESPACE,
    // A diagnostic shell command can still mutate state. Never retry an uncertain execution.
    replay: 'unsafe',
    callers: ['tools'],
    parameters: linuxCommandParameters,
    structuredOutputSchema: linuxCommandOutput,
    async execute(args, _api, context) {
      const homeDir = process.env.HOME?.trim() || os.homedir();
      const verdict = checkCommandGuardrails(args.command, homeDir);
      if (!verdict.allowed) {
        return toolErrorResult(`${verdict.code}: ${verdict.reason}`);
      }

      let result;
      try {
        result = await runUserShell({
          command: args.command,
          cwd: args.cwd,
          timeoutMs: args.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
          maxOutputBytes: args.maxOutputBytes,
          signal: context.abortSignal,
        });
      } catch (err) {
        return toolErrorResult(errorMessage(err));
      }

      const structuredOutput = {
        exitCode: result.exitCode,
        signal: result.signal,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
      };

      const combinedText = [result.stdout, result.stderr].filter(Boolean).join('\n');
      if (result.exitCode !== 0 || result.timedOut) {
        const msg = result.timedOut
          ? 'Diagnostic command timed out'
          : `Command exited with code ${result.exitCode}`;
        return {
          output: [{ type: 'text', text: combinedText || msg }],
          structuredOutput,
          isError: true,
          diagnostics: [{ severity: 'error', message: msg }],
        };
      }

      return {
        output: [{ type: 'text', text: combinedText }],
        structuredOutput,
      };
    },
  });

  const linuxMachineProfile = defineTool({
    name: 'linux_machine_profile',
    description:
      'Return the host MachineProfile (distro, kernel, init system, package managers, desktop session, hardware).',
    namespace: LINUX_CODEMODE_NAMESPACE,
    replay: 'safe',
    callers: ['tools'],
    parameters: linuxMachineProfileParameters,
    structuredOutputSchema: linuxMachineProfileOutput,
    async execute() {
      let profile: MachineProfile;
      try {
        profile = await deps.profile();
      } catch (err) {
        return toolErrorResult(errorMessage(err));
      }
      const structuredOutput = {
        hostname: profile.hostname,
        distro: {
          id: profile.distro.id,
          name: profile.distro.name,
          version: profile.distro.version,
          prettyName: profile.distro.prettyName,
        },
        kernel: profile.kernel,
        arch: profile.arch,
        initSystem: profile.initSystem,
        ...(profile.systemdUserActive !== undefined
          ? { systemdUserActive: profile.systemdUserActive }
          : {}),
        packageManagers: [...profile.packageManagers],
        session: {
          sessionType: profile.session.sessionType,
          desktop: profile.session.desktop,
        },
        shell: profile.shell,
        ...(profile.user !== undefined ? { user: profile.user } : {}),
        ...(profile.homeDir !== undefined ? { homeDir: profile.homeDir } : {}),
        cpuModel: profile.cpuModel,
        ...(profile.cpuCores !== undefined ? { cpuCores: profile.cpuCores } : {}),
        memoryGb: profile.memoryGb,
        ...(profile.rootDiskFreeGb !== undefined
          ? { rootDiskFreeGb: profile.rootDiskFreeGb }
          : {}),
        ...(profile.homeDiskFreeGb !== undefined
          ? { homeDiskFreeGb: profile.homeDiskFreeGb }
          : {}),
        ...(profile.gpus !== undefined ? { gpus: [...profile.gpus] } : {}),
        ...(profile.audioStack !== undefined ? { audioStack: profile.audioStack } : {}),
        ...(profile.networkManager !== undefined
          ? { networkManager: profile.networkManager }
          : {}),
        collectedAt: profile.collectedAt,
      };
      return {
        output: [{ type: 'text', text: JSON.stringify(structuredOutput) }],
        structuredOutput,
      };
    },
  });

  const linuxSystemdStatus = defineTool({
    name: 'linux_systemd_status',
    description: 'Inspect systemd system or unit status via systemctl --no-pager status.',
    namespace: LINUX_CODEMODE_NAMESPACE,
    replay: 'safe',
    callers: ['tools'],
    parameters: linuxSystemdStatusParameters,
    structuredOutputSchema: linuxSystemdStatusOutput,
    async execute(args) {
      if (args.unit !== undefined && (args.unit.trim().length === 0 || args.unit.startsWith('-'))) {
        return toolErrorResult(`Invalid systemd unit name: ${args.unit}`);
      }

      const cmdArgs: string[] = [];
      if (args.user) {
        cmdArgs.push('--user');
      }
      const lines = args.lines ?? DEFAULT_SYSTEMD_LINES;
      cmdArgs.push('--no-pager', 'status', `--lines=${lines}`);
      if (args.unit !== undefined) {
        cmdArgs.push('--', args.unit);
      }

      const result = await execReadOnlyBinary('systemctl', cmdArgs, 15_000);
      if (result.missingBinary) {
        return toolErrorResult(result.stderr);
      }

      const structuredOutput = {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
      };
      return {
        output: [{ type: 'text', text: result.stdout || result.stderr }],
        structuredOutput,
      };
    },
  });

  const linuxJournalTail = defineTool({
    name: 'linux_journal_tail',
    description: 'Tail recent systemd journal entries via journalctl --no-pager.',
    namespace: LINUX_CODEMODE_NAMESPACE,
    replay: 'safe',
    callers: ['tools'],
    parameters: linuxJournalTailParameters,
    structuredOutputSchema: linuxJournalTailOutput,
    async execute(args) {
      const cmdArgs: string[] = ['--no-pager'];
      if (args.user) {
        cmdArgs.push('--user');
      }
      const lines = args.lines ?? DEFAULT_JOURNAL_LINES;
      cmdArgs.push('-n', String(lines));
      if (args.unit !== undefined && args.unit.trim().length > 0) {
        cmdArgs.push(`--unit=${args.unit}`);
      }
      if (args.since !== undefined && args.since.trim().length > 0) {
        cmdArgs.push(`--since=${args.since}`);
      }
      if (args.priority !== undefined && args.priority.trim().length > 0) {
        cmdArgs.push(`--priority=${args.priority}`);
      }

      const result = await execReadOnlyBinary('journalctl', cmdArgs, 15_000);
      if (result.missingBinary) {
        return toolErrorResult(result.stderr);
      }

      const structuredOutput = {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: result.truncated,
      };
      return {
        output: [{ type: 'text', text: result.stdout || result.stderr }],
        structuredOutput,
      };
    },
  });

  return [
    linuxReadFile,
    linuxListDir,
    linuxCommand,
    linuxMachineProfile,
    linuxSystemdStatus,
    linuxJournalTail,
  ];
}
