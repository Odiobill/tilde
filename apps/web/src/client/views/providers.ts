import { el } from '../dom.js';
import type { WebAppState } from '../state.js';
import type { ProviderAuthStatus } from '@tilde/protocol';

export interface ProvidersCallbacks {
  onConnectProvider?(provider?: ProviderAuthStatus): void;
  onCheckProvider?(provider: ProviderAuthStatus): Promise<string>;
  onRemoveProvider?(id: string): Promise<void>;
}

export function renderProviders(doc: Document, state: WebAppState, callbacks: ProvidersCallbacks): HTMLElement {
  const button = (text: string, click: () => void) => el(doc, 'button', {
    className: 'btn btn-secondary', attrs: { type: 'button' }, text, on: { click },
  });
  const panel = el(doc, 'section', { className: 'settings-section' },
    el(doc, 'h3', { className: 'section-heading', text: 'Providers' }),
    button('Add provider', () => callbacks.onConnectProvider?.()));
  for (const p of state.providers.filter(p => p.configured || p.hasSavedCredential || p.providerId === state.config?.defaultProvider)) {
    const status = el(doc, 'p', { className: 'section-hint', attrs: { role: 'status' } });
    const actions = el(doc, 'div', { className: 'settings-actions-row' });
    if (p.authType !== 'none') actions.appendChild(button(
      p.authType === 'api_key' ? 'Replace API key' : 'Reconnect', () => callbacks.onConnectProvider?.(p)));
    if (p.configured) {
      const check = button('Test connection', () => {
        check.disabled = true;
        status.textContent = 'Checking…';
        void callbacks.onCheckProvider?.(p).then(message => { status.textContent = message; })
          .catch(() => { status.textContent = 'Connection check failed.'; })
          .finally(() => { check.disabled = false; });
      });
      actions.appendChild(check);
    }
    const confirmation = el(doc, 'div', {});
    if (p.hasSavedCredential) {
      actions.appendChild(button('Remove saved credential', () => {
        confirmation.textContent = '';
        const remove = button('Confirm removal', () => {
          remove.disabled = true;
          void callbacks.onRemoveProvider?.(p.providerId).catch(() => {
            status.textContent = 'Could not confirm removal. Refresh to check access.';
            remove.disabled = false;
          });
        });
        confirmation.appendChild(el(doc, 'p', { className: 'inline-alert inline-alert--accent',
          text: 'Pi shares this credential. Removing it may interrupt existing chats and your default model. Environment keys and keyless access remain available.' }));
        confirmation.appendChild(remove);
        confirmation.appendChild(button('Cancel', () => { confirmation.textContent = ''; }));
      }));
    }
    const source = p.authType === 'env' ? 'Environment key · unset it on the server and restart the daemon to remove access.'
      : p.authType === 'none' ? 'Keyless endpoint · remove the server configuration to disconnect.'
      : p.authType === 'oauth' ? 'Subscription' : 'API key';
    panel.appendChild(el(doc, 'div', { className: 'onboarding-card' },
      el(doc, 'strong', { text: p.name }),
      el(doc, 'p', { className: 'section-hint', text: p.configured ? source : 'Unavailable · reconnect or select another model.' }),
      actions, status, confirmation));
  }
  return panel;
}
