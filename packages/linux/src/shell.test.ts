import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runUserShell } from './shell.js';

async function isPidRunning(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const closeParenIdx = stat.lastIndexOf(')');
    const state = closeParenIdx >= 0 ? stat.slice(closeParenIdx + 2, closeParenIdx + 3) : '';
    return state !== 'Z' && state !== 'X';
  } catch {
    return false;
  }
}

describe('runUserShell', () => {
  it('preserves real user PATH and HOME and streams stdout and stderr via onOutput', async () => {
    const chunks: Array<{ stream: 'stdout' | 'stderr'; text: string }> = [];

    const result = await runUserShell({
      command: 'printf "HOME=%s\\nPATH=%s\\n" "$HOME" "$PATH"; printf "err-line\\n" >&2',
      onOutput: (chunk) => {
        chunks.push(chunk);
      },
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, null);
    assert.equal(result.truncated, false);
    assert.equal(result.timedOut, false);
    assert.ok(result.durationMs >= 0);

    assert.ok(result.stdout.includes(`HOME=${process.env.HOME ?? ''}`));
    assert.ok(result.stdout.includes(`PATH=${process.env.PATH ?? ''}`));
    assert.equal(result.stderr, 'err-line\n');

    const stdoutStreamed = chunks.filter((c) => c.stream === 'stdout').map((c) => c.text).join('');
    const stderrStreamed = chunks.filter((c) => c.stream === 'stderr').map((c) => c.text).join('');
    assert.equal(stdoutStreamed, result.stdout);
    assert.equal(stderrStreamed, result.stderr);
  });

  it('prevents ambient root prompts by setting SUDO_ASKPASS=/bin/false, GIT_TERMINAL_PROMPT=0, and stdin ignore', async () => {
    const envResult = await runUserShell({
      command: 'env',
    });
    assert.equal(envResult.exitCode, 0);
    assert.match(envResult.stdout, /^SUDO_ASKPASS=\/bin\/false$/m);
    assert.match(envResult.stdout, /^GIT_TERMINAL_PROMPT=0$/m);

    // Override attempt via options.env must still keep SUDO_ASKPASS=/bin/false and GIT_TERMINAL_PROMPT=0
    const overrideResult = await runUserShell({
      command: 'env',
      env: {
        SUDO_ASKPASS: '/bin/true',
        GIT_TERMINAL_PROMPT: '1',
      },
    });
    assert.match(overrideResult.stdout, /^SUDO_ASKPASS=\/bin\/false$/m);
    assert.match(overrideResult.stdout, /^GIT_TERMINAL_PROMPT=0$/m);

    // Simulated askpass & tty check fails immediately without hanging
    const askpassResult = await runUserShell({
      command: 'if [ -t 0 ]; then echo "HAS_TTY"; exit 0; fi; "$SUDO_ASKPASS"',
      timeoutMs: 2000,
    });
    assert.equal(askpassResult.timedOut, false);
    assert.equal(askpassResult.exitCode, 1);
    assert.equal(askpassResult.stdout, '');
  });

  it('enforces timeoutMs by killing the detached child process group', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-shell-timeout-'));
    const pidFile = path.join(tmpDir, 'child.pid');

    try {
      const result = await runUserShell({
        command: `sleep 30 & echo $! > "${pidFile}"; wait`,
        timeoutMs: 120,
      });

      assert.equal(result.timedOut, true);
      assert.ok(result.durationMs < 3000);
      assert.ok(result.exitCode === null || result.exitCode !== 0);

      const pidRaw = (await fs.readFile(pidFile, 'utf8')).trim();
      const childPid = Number(pidRaw);
      assert.ok(Number.isInteger(childPid) && childPid > 0);
      assert.equal(await isPidRunning(childPid), false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('escalates to SIGKILL when a child ignores SIGTERM on timeout', async () => {
    const result = await runUserShell({
      command: `trap '' TERM; sleep 30`,
      timeoutMs: 100,
    });

    assert.equal(result.timedOut, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.ok(result.durationMs < 3000);
  });

  it('enforces AbortSignal by killing the detached child process group', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tilde-shell-abort-'));
    const pidFile = path.join(tmpDir, 'child.pid');
    const controller = new AbortController();

    const timer = setTimeout(() => {
      controller.abort();
    }, 100);

    try {
      const result = await runUserShell({
        command: `sh -c 'echo $$ > "${pidFile}"; exec sleep 30'`,
        signal: controller.signal,
        timeoutMs: 10000,
      });

      assert.equal(result.timedOut, false);
      assert.ok(result.durationMs < 3000);
      assert.ok(result.signal === 'SIGTERM' || result.signal === 'SIGKILL' || result.exitCode !== 0);

      const pidRaw = (await fs.readFile(pidFile, 'utf8')).trim();
      const childPid = Number(pidRaw);
      assert.ok(Number.isInteger(childPid) && childPid > 0);
      assert.equal(await isPidRunning(childPid), false);
    } finally {
      clearTimeout(timer);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('truncates output cleanly at maxOutputBytes', async () => {
    const result = await runUserShell({
      command: 'python3 -c "print(\\"A\\" * 500)" 2>/dev/null || printf "%0500d" 0',
      maxOutputBytes: 64,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.truncated, true);
    const totalBytes = Buffer.byteLength(result.stdout, 'utf8') + Buffer.byteLength(result.stderr, 'utf8');
    assert.ok(totalBytes <= 64);
    assert.equal(totalBytes, 64);
  });
});
