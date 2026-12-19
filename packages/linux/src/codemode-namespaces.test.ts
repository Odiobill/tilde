import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ToolRegistration } from '@earendil-works/pi-durable';
import { defineExtension } from '@earendil-works/pi-durable';
import { discoveryCatalog, namespacesOf } from '@earendil-works/pi-durable/codemode';
import type { MachineProfile } from '@tilde/protocol';
import { createLinuxCodemodeTools } from './codemode-namespaces.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-linux-codemode-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

const SAMPLE_PROFILE: MachineProfile = {
  hostname: 'test-host',
  distro: { id: 'arch', name: 'Arch Linux', version: '', prettyName: 'Arch Linux' },
  kernel: '6.12.0-arch1-1',
  arch: 'x86_64',
  initSystem: 'systemd',
  systemdUserActive: true,
  packageManagers: ['pacman', 'paru'],
  session: { sessionType: 'wayland', desktop: 'Hyprland' },
  shell: '/bin/bash',
  cpuModel: 'AMD Ryzen 9',
  cpuCores: 16,
  memoryGb: 32,
  collectedAt: '2026-12-18T12:00:00.000Z',
};

function makeFakeToolApi() {
  return {
    output: () => {},
    diagnostic: () => {},
  } as unknown as Parameters<ToolRegistration['execute']>[1];
}

describe('createLinuxCodemodeTools', () => {
  it('excludes arbitrary shell commands from automatic replay', () => {
    const tools = createLinuxCodemodeTools({
      profile: async () => SAMPLE_PROFILE,
    });

    const names = tools.map((t) => t.name);
    assert.deepEqual(names, [
      'linux_read_file',
      'linux_list_dir',
      'linux_command',
      'linux_machine_profile',
      'linux_systemd_status',
      'linux_journal_tail',
    ]);

    for (const tool of tools) {
      assert.equal(tool.replay, tool.name === 'linux_command' ? 'unsafe' : 'safe');
      assert.equal(tool.namespace?.name, 'linux');
    }

    const extension = defineExtension({
      name: 'tilde-linux',
      tools,
    });
    const catalog = discoveryCatalog({
      thinkingLevel: 'off',
      extensions: [extension],
      tools: [],
      callable: tools,
      deferred: [],
      sections: [],
    });

    assert.equal(catalog.namespaces.some((ns) => ns.name === 'linux'), true);
    assert.equal(catalog.tools.filter((t) => t.namespace === 'linux').length, 6);

    const namespaces = namespacesOf([extension]);
    assert.equal(namespaces.size, 6);
    for (const tool of tools) {
      assert.equal(namespaces.get(tool.name)?.name, 'linux');
    }
  });

  it('reads files, lists directories, returns machine profile, and enforces guardrails on linux_command', async () => {
    const root = await makeTempDir();
    const sampleFile = path.join(root, 'etc-sample.conf');
    await fs.writeFile(sampleFile, 'alpha\nbeta\ngamma\n', 'utf8');

    const tools = createLinuxCodemodeTools({
      profile: async () => SAMPLE_PROFILE,
    });
    const byName = new Map<string, ToolRegistration>(tools.map((t) => [t.name, t]));
    const api = makeFakeToolApi();
    const ctx = BACKGROUND_CONTEXT;

    const readTool = byName.get('linux_read_file')!;
    const readRes = await readTool.execute({ path: sampleFile, startLine: 2, endLine: 3 }, api, ctx);
    assert.equal('kind' in readRes, false);
    if (!('kind' in readRes)) {
      assert.equal(readRes.isError ?? false, false);
      assert.deepEqual(readRes.structuredOutput, {
        content: 'beta\ngamma',
        totalLines: 3,
        truncated: false,
      });
    }

    const listTool = byName.get('linux_list_dir')!;
    const listRes = await listTool.execute({ path: root }, api, ctx);
    if (!('kind' in listRes)) {
      assert.equal(listRes.isError ?? false, false);
      assert.deepEqual(listRes.structuredOutput, {
        entries: [{ name: 'etc-sample.conf', kind: 'file', size: 17 }],
      });
    }

    const profileTool = byName.get('linux_machine_profile')!;
    const profileRes = await profileTool.execute({}, api, ctx);
    if (!('kind' in profileRes)) {
      assert.equal(profileRes.isError ?? false, false);
      assert.deepEqual(profileRes.structuredOutput, SAMPLE_PROFILE);
    }

    const cmdTool = byName.get('linux_command')!;
    const okCmd = await cmdTool.execute({ command: 'printf "inspect-ok"' }, api, ctx);
    if (!('kind' in okCmd)) {
      assert.equal(okCmd.isError ?? false, false);
      assert.equal((okCmd.structuredOutput as { stdout: string; exitCode: number }).stdout, 'inspect-ok');
      assert.equal((okCmd.structuredOutput as { exitCode: number }).exitCode, 0);
    }

    const blockedCmd = await cmdTool.execute({ command: 'rm -rf ~/.ssh' }, api, ctx);
    if (!('kind' in blockedCmd)) {
      assert.equal(blockedCmd.isError, true);
      assert.match(blockedCmd.diagnostics?.[0]?.message ?? '', /GUARDRAIL_REQUIRES_PLAN/);
    }

    const systemdTool = byName.get('linux_systemd_status')!;
    const badUnit = await systemdTool.execute({ unit: '--version' }, api, ctx);
    if (!('kind' in badUnit)) {
      assert.equal(badUnit.isError, true);
    }
    const sysRes = await systemdTool.execute({ lines: 5 }, api, ctx);
    if (!('kind' in sysRes)) {
      assert.ok(typeof sysRes.structuredOutput === 'object' || sysRes.isError === true);
    }

    const journalTool = byName.get('linux_journal_tail')!;
    const journalRes = await journalTool.execute({ lines: 5 }, api, ctx);
    if (!('kind' in journalRes)) {
      assert.ok(typeof journalRes.structuredOutput === 'object' || journalRes.isError === true);
    }
  });

  it('returns toolErrorResult instead of rejecting when runUserShell or deps.profile throws', async () => {
    const root = await makeTempDir();
    const tools = createLinuxCodemodeTools({
      profile: async () => {
        throw new Error('profile probe exploded');
      },
    });
    const byName = new Map<string, ToolRegistration>(tools.map((t) => [t.name, t]));
    const api = makeFakeToolApi();
    const ctx = BACKGROUND_CONTEXT;

    const cmdTool = byName.get('linux_command')!;
    const missingCwdRes = await cmdTool.execute(
      { command: 'echo ok', cwd: path.join(root, 'does-not-exist') },
      api,
      ctx,
    );
    assert.equal('kind' in missingCwdRes, false);
    if (!('kind' in missingCwdRes)) {
      assert.equal(missingCwdRes.isError, true);
      assert.match(missingCwdRes.diagnostics?.[0]?.message ?? '', /ENOENT|does-not-exist/);
    }

    const profileTool = byName.get('linux_machine_profile')!;
    const profileErrRes = await profileTool.execute({}, api, ctx);
    assert.equal('kind' in profileErrRes, false);
    if (!('kind' in profileErrRes)) {
      assert.equal(profileErrRes.isError, true);
      assert.match(profileErrRes.diagnostics?.[0]?.message ?? '', /profile probe exploded/);
    }
  });
});
