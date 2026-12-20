import { clearElement, el } from '../dom.js';
import { SessionError, type SessionView, type TildeTransport } from '../transport.js';
import { credentials } from './login.js';

export function renderDevices(doc: Document, mode: SessionView['mode'], transport: Pick<TildeTransport, 'devices' | 'sessionAction'>,
  recheck: () => void) {
  const list = el(doc, 'div', { className: 'device-list', attrs: { 'aria-live': 'polite' } });
  const error = el(doc, 'p', { attrs: { role: 'alert' } });
  const failed = (err: unknown) => {
    if (err instanceof SessionError && err.status === 401) recheck();
    else error.textContent = 'Request failed. Check your connection and try again.';
  };
  const button = (text: string, run: () => Promise<void>) => {
    const btn = el(doc, 'button', { className: 'btn', text, attrs: { type: 'button' } });
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      error.textContent = '';
      try { await run(); } catch (err) { failed(err); } finally { btn.disabled = false; }
    });
    return btn;
  };
  let revision = 0;
  async function refresh() {
    const id = ++revision;
    const result = await transport.devices();
    if (id !== revision) return;
    clearElement(list);
    for (const device of result.devices) {
      const current = result.currentId === device.id;
      list.appendChild(el(doc, 'div', {},
        el(doc, 'strong', { text: device.label + (current ? ' · This device' : '') }),
        el(doc, 'p', { text: 'Last used ' + new Date(device.lastUsed).toLocaleString() }),
        !current && button('Revoke ' + device.label, async () => {
          await transport.sessionAction('revoke', { id: device.id });
          await refresh();
        })));
    }
    if (result.devices.length > 1) list.appendChild(button('Revoke all other devices', async () => {
      await transport.sessionAction('revoke-others', {});
      await refresh();
    }));
  }
  void refresh().catch(failed);
  return el(doc, 'section', { className: 'settings-section' },
    el(doc, 'h3', { text: 'Security and connected devices' }),
    button('Sign out', async () => { await transport.sessionAction('logout', {}); recheck(); }),
    error, list, button('Refresh devices', refresh),
    el(doc, 'details', {}, el(doc, 'summary', { text: 'Change password' }),
      credentials(doc, mode, 'password', async (action, params) => {
        try { await transport.sessionAction(action, params); }
        catch (err) {
          if (err instanceof SessionError && err.status === 401) void refresh().catch(failed);
          throw err;
        }
      }, recheck)));
}
