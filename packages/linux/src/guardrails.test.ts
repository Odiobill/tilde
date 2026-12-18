import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkCommandGuardrails } from './guardrails.js';

const HOME = '/home/user';

describe('checkCommandGuardrails', () => {
  it('rejects recursive deletion of home directory variants', () => {
    const commands = [
      'rm -rf ~',
      'rm -rf ~/',
      'rm -rf ~/*',
      'rm -rf $HOME',
      'rm -rf "$HOME"',
      'rm -rf ${HOME}/',
      `rm -rf ${HOME}`,
      `rm -rf ${HOME}/`,
      'rm -fr ~',
      'sudo rm -rf ~',
    ];

    for (const command of commands) {
      const verdict = checkCommandGuardrails(command, HOME);
      assert.equal(verdict.allowed, false, `Expected rejection for: ${command}`);
      if (!verdict.allowed) {
        assert.equal(verdict.code, 'GUARDRAIL_REQUIRES_PLAN');
        assert.match(verdict.reason, /\bpropose_plan\b/);
      }
    }
  });

  it('rejects recursive deletion of root and critical system directories', () => {
    const commands = [
      'rm -rf /',
      'rm -rf /*',
      'rm -rf --no-preserve-root /',
      'rm -rf /etc',
      'rm -rf /usr/',
      'rm -rf /boot',
      'echo ok && rm -rf /',
      'rm -rf 2>&1 /',
      'rm -rf 0<&1 /',
    ];

    for (const command of commands) {
      const verdict = checkCommandGuardrails(command, HOME);
      assert.equal(verdict.allowed, false, `Expected rejection for: ${command}`);
      if (!verdict.allowed) {
        assert.equal(verdict.code, 'GUARDRAIL_REQUIRES_PLAN');
        assert.match(verdict.reason, /\bpropose_plan\b/);
      }
    }
  });

  it('rejects recursive deletion of SSH and GPG key directories', () => {
    const commands = [
      'rm -rf ~/.ssh',
      'rm -rf ~/.ssh/',
      'rm -rf ~/.ssh/*',
      'rm -rf /home/user/.ssh/',
      'rm -rf "$HOME/.ssh"',
      'rm -rf ~/.gnupg',
      `rm -rf ${HOME}/.gnupg/`,
    ];

    for (const command of commands) {
      const verdict = checkCommandGuardrails(command, HOME);
      assert.equal(verdict.allowed, false, `Expected rejection for: ${command}`);
      if (!verdict.allowed) {
        assert.equal(verdict.code, 'GUARDRAIL_REQUIRES_PLAN');
        assert.match(verdict.reason, /\bpropose_plan\b/);
      }
    }
  });

  it('rejects raw block-device wipes and formatting commands', () => {
    const commands = [
      'dd if=/dev/zero of=/dev/sda bs=4M',
      'dd 2>&1 of=/dev/sda',
      'dd if=/dev/urandom of=/dev/nvme0n1',
      'mkfs.ext4 /dev/nvme0n1',
      'mkfs.btrfs -f /dev/sda1',
      'wipefs -a /dev/sda',
      'wipefs -a -p /dev/sda',
      'wipefs -ap /dev/sda',
      'parted /dev/sda mklabel gpt print',
      'parted /dev/sda rm 1 print',
      'sgdisk -Z -p /dev/sda',
      'sgdisk --zap-all -p /dev/sda',
      'blkdiscard /dev/nvme0n1',
      'shred -n 1 /dev/sdb',
      'cat image.iso > /dev/sdc',
      'echo payload &>/dev/sda',
    ];

    for (const command of commands) {
      const verdict = checkCommandGuardrails(command, HOME);
      assert.equal(verdict.allowed, false, `Expected rejection for: ${command}`);
      if (!verdict.allowed) {
        assert.equal(verdict.code, 'GUARDRAIL_REQUIRES_PLAN');
        assert.match(verdict.reason, /\bpropose_plan\b/);
      }
    }
  });

  it('allows ordinary safe commands including benign rm, ls on .ssh, read-only partition inspections, and dd to files or /dev/null', () => {
    const commands = [
      'rm -rf /tmp/build',
      'rm -rf /tmp/build 2>&1',
      'rm -rf ./dist',
      'rm -rf ~/.cache/tilde-test',
      'ls -la ~/.ssh',
      'cat ~/.ssh/config',
      'systemctl status bluetooth',
      'pacman -Qs pipewire',
      'fdisk -l /dev/sda',
      'sfdisk -l /dev/sda',
      'parted /dev/sda print',
      'wipefs -p /dev/sda',
      'dd if=/dev/zero of=/tmp/test.img bs=1M count=1',
      'dd if=/dev/zero of=/dev/null bs=1M count=1',
      'dd if=/dev/zero 2>&1 of=/dev/null bs=1M count=1',
      'echo hello > /dev/null',
    ];

    for (const command of commands) {
      const verdict = checkCommandGuardrails(command, HOME);
      assert.deepEqual(verdict, { allowed: true }, `Expected allow for: ${command}`);
    }
  });
});
