import { findExecutable, probeSystemdUser, safeRunSystemctl } from './system.js';

const UNIT = 'tilde-web.service';
export const SERVICE_HINT = 'Install tilde-web.service with systemd --user or run tilde web --foreground under another supervisor.';

export async function probeWebService(env: NodeJS.ProcessEnv) {
  const probe = await probeSystemdUser(env, { unit: UNIT });
  return {
    available: probe.available,
    installed: probe.unitInstalled,
    enabled: probe.unitEnabled,
    active: probe.unitActive,
  };
}

export async function manageWebService(env: NodeJS.ProcessEnv, action: 'start' | 'stop' | 'enable' | 'disable') {
  const bin = await findExecutable('systemctl', env);
  if (!bin) throw new Error(SERVICE_HINT);
  const now = action === 'enable' || action === 'disable';
  const result = await safeRunSystemctl(bin, now ? [action, '--now', UNIT] : [action, UNIT], env, 15000);
  if (result.code !== 0) {
    throw new Error(`Failed to ${action} ${UNIT}. Check systemctl --user status ${UNIT}.`);
  }
}

export async function webServiceOwns(env: NodeJS.ProcessEnv, pid: number): Promise<boolean> {
  const bin = await findExecutable('systemctl', env);
  if (!bin) return false;
  const result = await safeRunSystemctl(bin, ['show', '--property=MainPID', '--value', UNIT], env);
  return result.code === 0 && result.stdout.trim() === String(pid);
}
