import { el } from '../dom.js';
import { SessionError, type SessionView, type TildeTransport } from '../transport.js';

export function warning(doc: Document) {
  return el(doc, 'p', {
    className: 'inline-alert inline-alert--accent',
    text: 'This connection is unencrypted. Anyone able to intercept traffic can read passwords, API keys, chats and session tokens or change commands. Use a unique Tilde password. Prefer HTTPS or an encrypted VPN.',
  });
}

type Step = 'claim' | 'create' | 'login' | 'password';

export function credentials(doc: Document, mode: SessionView['mode'], step: Step,
  action: TildeTransport['sessionAction'], done: () => void) {
  const form = el(doc, 'form', { className: 'credentials', attrs: { method: 'post' } });
  if (mode === 'direct') form.appendChild(warning(doc));
  const field = (label: string, name: string, autocomplete: string) => {
    const input = el(doc, 'input', { className: 'input', attrs: {
      type: 'password', required: true, autocomplete, name, autocapitalize: 'none', spellcheck: 'false',
    } });
    const show = el(doc, 'button', { className: 'btn', text: 'Show',
      attrs: { type: 'button', 'aria-label': 'Show ' + label } });
    show.addEventListener('click', () => {
      input.type = input.type === 'password' ? 'text' : 'password';
      show.textContent = input.type === 'password' ? 'Show' : 'Hide';
      show.setAttribute('aria-label', show.textContent + ' ' + label);
    });
    input.id = 'web-' + name;
    form.appendChild(el(doc, 'div', {}, el(doc, 'label', { text: label, attrs: { for: input.id } }),
      el(doc, 'div', { className: 'credential-row' }, input, show)));
    return input;
  };
  const changing = step === 'password' || step === 'create';
  if (changing) form.appendChild(el(doc, 'p', {
    className: 'access-hint',
    text: 'Use 12+ characters (up to 1024 UTF-8 bytes). Keep this separate from Linux, sudo and provider passwords. Choose a different password after switching between HTTP and HTTPS.',
  }));
  const current = step === 'password' ? field('Current password', 'current', 'current-password') : undefined;
  const secret = step === 'claim' ? field('Claim code', 'code', 'one-time-code')
    : changing ? field('New password', 'password', 'new-password')
    : field('Password', 'password', 'current-password');
  const confirm = changing ? field('Confirm password', 'confirm', 'new-password') : undefined;
  const remember = el(doc, 'input', { attrs: { type: 'checkbox' } });
  if (step === 'login' && mode === 'proxy') {
    form.appendChild(el(doc, 'label', {}, remember, ' Remember this device for 30 days'));
  }
  const error = el(doc, 'div', { attrs: { role: 'alert' } });
  const submit = el(doc, 'button', { className: 'btn btn-accent', attrs: { type: 'submit' },
    text: { claim: 'Continue', login: 'Sign in', create: 'Create password', password: 'Change password and sign out everywhere' }[step] });
  form.appendChild(error);
  form.appendChild(submit);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const password = secret.value;
    if (confirm && (Array.from(password).length < 12 || new TextEncoder().encode(password).length > 1024)) {
      error.textContent = 'Use at least 12 characters and at most 1024 UTF-8 bytes.';
      return;
    }
    if (confirm && confirm.value !== password) {
      error.textContent = 'Passwords do not match.';
      return;
    }
    submit.disabled = true;
    error.textContent = '';
    try {
      switch (step) {
        case 'login': await action(step, mode === 'proxy' ? { password, remember: remember.checked } : { password }); break;
        case 'claim': await action(step, { code: password.trim() }); break;
        case 'create': await action(step, { password }); break;
        case 'password': await action(step, { current: current!.value, next: password }); break;
      }
      for (const input of form.querySelectorAll('input')) input.value = '';
      done();
    } catch (err) {
      error.textContent = err instanceof SessionError && err.status === 429
        ? 'Too many attempts. Wait and try again later.'
        : 'Check your connection and credentials, then try again.';
    } finally {
      submit.disabled = false;
    }
  });
  return form;
}

export function renderLogin(doc: Document, mode: SessionView['mode'], step: Exclude<Step, 'password'>,
  host: string, action: TildeTransport['sessionAction'], done: () => void) {
  return el(doc, 'main', { className: 'access-page' },
    el(doc, 'section', { className: 'panel access-card' },
      el(doc, 'strong', { text: 'Tilde · ' + host }),
      el(doc, 'h1', { text: { claim: 'Verify ownership', create: 'Create a web password', login: 'Sign in' }[step] }),
      step !== 'create' && el(doc, 'p', { className: 'access-hint', text: step === 'login'
        ? 'Sessions last up to 12 hours.' + (mode === 'direct' ? ' Restarting the gateway signs you out.' : '')
        : 'Use the code from your Tilde terminal within 15 minutes.' }),
      credentials(doc, mode, step, action, done),
      el(doc, 'details', {},
        el(doc, 'summary', { text: step === 'login' ? 'Forgot password?' : 'Need a new code?' }),
        step === 'login' ? 'On the Tilde host, run ' : 'For initial setup, run ',
        el(doc, 'code', { text: step === 'login' ? 'tilde web reset-password' : 'tilde web setup-code' }),
        step === 'login' ? ' to sign out all devices and get a recovery code. '
          : ' on the Tilde host to replace the code. If password recovery was interrupted, run ',
        step !== 'login' && el(doc, 'code', { text: 'tilde web reset-password' }),
        step !== 'login' && ' again on the host to get a new recovery code. ',
        'Reload this page to start again.')));
}
