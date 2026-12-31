// How an account signs in: the four sign-in modes, confirming it is you with
// whatever the account may use, and what has to be carried across a visit to
// the identity provider. Shared by both shells and imports neither; the
// dialogs and sheets around these pieces belong to the shells.
import { get, post, put, setCsrf, passkeysSupported, getPasskey } from './api.js';
import { h, field, errorBox, showError } from './ui.js';
import { state } from './core.js';
import { PENDING_MODE_KEY } from './local.js';

export const MODES = ['any', 'passkey', 'oidc', 'passkey_or_oidc'];
/** The configured name of the provider, from a button label such as "Sign in with Pocket ID"; null when there is none. */
export function providerName(instance = state.instance) {
  const name = /^sign in with (.+?)\.?$/i.exec(instance?.oidc_button_text ?? '')?.[1];
  return name && !/identity provider$/i.test(name) ? name : null;
}
/** A mode's name, with the configured provider name when there is one. */
export function modeLabel(mode, instance = state.instance) {
  const name = providerName(instance);
  return {
    any: `Password, passkey or ${name ?? 'identity provider'}`,
    passkey: 'Passkey only',
    oidc: `${name ?? 'Identity provider'} only`,
    passkey_or_oidc: `Passkey or ${name ?? 'identity provider'}`,
  }[mode];
}
const provider = () => providerName() ?? 'your identity provider';

export const signInButtonText = (instance = state.instance) => instance?.oidc_button_text || 'Sign in with your identity provider';
export const linkButtonText = () => `Link ${providerName() ?? 'identity provider'}`;

export const modeSentence = (mode) => ({
  any: `Sign in with a password, a passkey or ${provider()}.`,
  passkey: 'Only a passkey signs you in. No password.',
  oidc: `Only ${provider()} signs you in. No password.`,
  passkey_or_oidc: `A passkey or ${provider()} signs you in. No password.`,
})[mode];

export const NOT_WHILE_PASSWORDLESS = 'Not used while you sign in without a password.';

const lets = (mode, kind) => mode === 'any' || mode === 'passkey_or_oidc' || mode === kind;

/**
 * What this account can confirm itself with right now. With `target` (a
 * passwordless mode being switched to) only the credentials that will remain
 * count, and the current mode still has to accept them.
 */
export function reauthMethods(account, instance = state.instance, target) {
  const c = account?.credentials ?? {};
  const mode = account?.signInMode ?? 'any';
  const usable = (kind) => lets(mode, kind) && (!target || lets(target, kind));
  return {
    passkey: usable('passkey') && !!c.passkeys?.length && passkeysSupported(),
    oidc: usable('oidc') && !!instance?.oidc && !!c.oidc?.length,
    password: !target && mode === 'any' && !!c.password,
    code: !target && mode === 'any' && !!c.totp,
  };
}

/** Why `mode` cannot be chosen, as a sentence for the person; null when it can. */
export function modeBlocked(account, mode, instance = state.instance) {
  if (mode === 'any' || mode === account.signInMode) return null;
  const c = account.credentials;
  const have = { passkey: !!c.passkeys.length && passkeysSupported(), oidc: !!instance?.oidc && !!c.oidc.length };
  if (mode === 'passkey' && !have.passkey) return c.passkeys.length ? 'This browser does not support passkeys.' : 'Add a passkey first.';
  if (mode === 'oidc' && !have.oidc) return instance?.oidc ? `Link ${provider()} first.` : 'This server has no identity provider set up.';
  if (mode === 'passkey_or_oidc' && !have.passkey && !have.oidc) return instance?.oidc ? `Add a passkey or link ${provider()} first.` : 'Add a passkey first.';
  const m = reauthMethods(account, instance, mode);
  // The server only accepts a confirmation the current mode allows.
  if (!m.passkey && !m.oidc) return `Switch to “${modeLabel('passkey_or_oidc', instance)}” first, so you can confirm with ${mode === 'passkey' ? 'a passkey' : provider()}.`;
  return null;
}

/** The warning before a passwordless switch. */
export function switchWarning(account) {
  const c = account.credentials;
  return [
    `${c.password ? 'Your password is deleted and your' : 'Your'} other devices are signed out.`,
    'If you lose access, an administrator has to reset your sign-in method.',
    account.instanceRole === 'admin' ? 'If no administrator can sign in, you will need the server command line.' : null,
  ].filter(Boolean);
}

/**
 * Change the sign-in mode. Returns null when the person backed out.
 * `confirm(mode)` shows the warning, `ask(mode)` confirms with a credential
 * that will remain (through the identity provider it leaves the page and never
 * resolves), `fresh` is the shell's withFreshSignIn. `returned` says the person
 * has just come back from that confirmation and pressed the button to finish.
 */
export async function switchSignInMode(mode, { account, confirm, ask, fresh, returned = false }) {
  const change = () => put('/v1/auth/sign-in-mode', { mode });
  try {
    if (mode === 'any') return await fresh(change);
    if (!returned) {
      if (!(await confirm(mode, switchWarning(account)))) return null;
      // Always, even on a fresh session: it proves the credential that will remain.
      if (!(await ask(mode))) return null;
      return await change();
    }
    try { return await change(); } catch (err) {
      if (err.code !== 'reauth_required') throw err;
      if (!(await ask(mode))) return null;
      return await change();
    }
  } catch (err) {
    if (err.code === 'credential_required') throw new Error('That sign-in method can no longer be used with this account. Add a passkey or link your identity provider again, then retry.');
    throw err;
  }
}

/** What to say after a switch. */
export const switchedMessage = (mode) => (mode === 'any' ? 'Passwords are allowed again.' : `Sign-in method changed to “${modeLabel(mode)}”.`);

// ---------- the identity provider round trip ----------
function setPending(mode) {
  try {
    if (mode) sessionStorage.setItem(PENDING_MODE_KEY, JSON.stringify({ mode, account: state.account?.id }));
    else sessionStorage.removeItem(PENDING_MODE_KEY);
  } catch { /* the person chooses again */ }
}

/** The switch that was waiting for this confirmation, once: validated, and only for the same account. */
function takePending() {
  try {
    const raw = sessionStorage.getItem(PENDING_MODE_KEY);
    sessionStorage.removeItem(PENDING_MODE_KEY);
    const { mode, account } = JSON.parse(raw ?? '{}');
    return MODES.includes(mode) && account === state.account?.id && mode !== state.account?.signInMode ? mode : null;
  } catch { return null; }
}

/** Leave for the identity provider to confirm it is you; `pendingMode` is offered again on return, never applied by itself. */
export async function reauthWithProvider(pendingMode) {
  const { authorization_url } = await post('/v1/auth/oidc/start', { mode: 'reauth' });
  setPending(pendingMode);
  location.assign(authorization_url);
  return new Promise(() => {});
}

export async function reauthWithPasskey() {
  const options = await post('/v1/auth/reauth/passkey/options');
  let response;
  try { response = await getPasskey(options); } catch { throw new Error('The passkey was not confirmed. Try again.'); }
  await post('/v1/auth/reauth/passkey/verify', { response });
}

/** Read the account again, so the choices offered match what the server holds. */
export async function reloadAccount() {
  try { const s = await get('/v1/auth/session'); setCsrf(s.csrf_token); state.account = s.account; } catch { /* keep what we have */ }
}

/**
 * The body of the "confirm it is you" prompt, offering only what the account
 * may use. `done()` runs after a successful confirmation; `actions` are extra
 * buttons (Cancel). Returns null when there is nothing to confirm with.
 */
export function reauthForm({ target, done, title, actions = [], submitClass = '' }) {
  const m = reauthMethods(state.account, state.instance, target);
  if (!m.passkey && !m.oidc && !m.password && !m.code) return null;
  const box = errorBox();
  const run = (fn) => async () => {
    box.hidden = true;
    const buttons = [...f.querySelectorAll('button')];
    buttons.forEach((b) => { b.disabled = true; });
    try { await fn(); done(); } catch (err) { showError(box, err); buttons.forEach((b) => { b.disabled = false; }); }
  };
  const fields = m.password || m.code;
  const f = h('form', { class: 'si-reauth' },
    title ?? null,
    box,
    m.passkey || m.oidc ? h('div', { class: 'si-methods' },
      m.passkey ? h('button', { type: 'button', class: submitClass, onclick: run(reauthWithPasskey) }, 'Confirm with passkey') : null,
      m.oidc ? h('button', { type: 'button', class: `secondary ${submitClass}`, onclick: run(() => reauthWithProvider(target)) }, `Confirm with ${providerName() ?? 'identity provider'}`) : null,
      m.oidc ? h('p', { class: 'si-hint' }, target ? 'You leave this page and come back to finish the switch.' : 'You leave this page and come back, then make your change again.') : null) : null,
    fields && (m.passkey || m.oidc) ? h('p', { class: 'si-or' }, m.password ? 'Or use your password' : 'Or use your authenticator app') : null,
    m.password ? field('Password', h('input', { name: 'password', type: 'password', autocomplete: 'current-password', enterkeyhint: 'done' })) : null,
    m.code ? field(m.password ? 'Or an authenticator code' : 'Authenticator code', h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, enterkeyhint: 'done' })) : null,
    h('div', { class: 'row' }, fields ? h('button', { type: 'submit', class: submitClass }, 'Confirm') : null, ...actions));
  f.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!fields) return;
    const v = Object.fromEntries(new FormData(f));
    run(() => post('/v1/auth/reauth', v.password ? { password: v.password } : { code: (v.code ?? '').trim() }))();
  });
  return f;
}

export const NOTHING_TO_CONFIRM_WITH = 'Please sign out and sign in again to confirm this change.';

// ---------- the sign-in mode picker ----------
/**
 * Four radios with a sentence each, unavailable ones disabled with the reason,
 * and the button that applies the choice. `pending` is a choice waiting to be
 * finished after the identity provider confirmed it. `apply(mode, returned)`
 * does the switch.
 */
export function modePicker({ account, pending = null, apply, buttonClass = '' }) {
  const current = account.signInMode ?? 'any';
  const chosen = pending && !modeBlocked(account, pending) ? pending : current;
  const radios = MODES.map((mode) => {
    const blocked = modeBlocked(account, mode);
    const id = `si-mode-${mode}`;
    const input = h('input', { type: 'radio', name: 'mode', id, value: mode, checked: mode === chosen, disabled: !!blocked, 'aria-labelledby': `${id}-t`, 'aria-describedby': `${id}-d` });
    return h('label', { class: `si-mode${blocked ? ' si-blocked' : ''}`, for: id }, input,
      h('span', { class: 'si-mode-text' },
        h('strong', { id: `${id}-t` }, modeLabel(mode), mode === current ? h('span', { class: 'si-current' }, ' (current)') : null),
        h('span', { class: 'si-hint', id: `${id}-d` }, modeSentence(mode), blocked ? h('span', { class: 'si-reason' }, ` ${blocked}`) : null)));
  });
  const box = errorBox();
  const button = h('button', { type: 'submit', class: buttonClass }, 'Change sign-in method');
  const f = h('form', { class: 'si-picker' },
    h('fieldset', {}, h('legend', {}, 'Allowed sign-in methods'), radios), box, button);
  const selected = () => new FormData(f).get('mode') ?? current;
  const sync = () => {
    button.disabled = selected() === current;
    button.textContent = pending && selected() === pending ? 'Finish switching' : 'Change sign-in method';
  };
  f.addEventListener('change', sync);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    box.hidden = true;
    button.disabled = true;
    const mode = selected();
    try { await apply(mode, mode === pending); } catch (err) { showError(box, err); }
    if (button.isConnected) sync();
  });
  sync();
  if (pending && selected() === pending) button.dataset.autofocus = '';
  return f;
}

// ---------- arriving back from the identity provider ----------
const RETURN_ERRORS = {
  oidc_reauth_failed: 'Your identity provider did not confirm it is you, so nothing was changed. Try again and sign in when it asks.',
  oidc_already_linked: 'That identity is already linked to a different account.',
  oidc_denied: 'The identity provider reported an error, so nothing was changed.',
  oidc_failed: 'The answer from the identity provider could not be checked, so nothing was changed.',
  oidc_state_invalid: 'That attempt expired. Please try again.',
  sign_in_method_not_allowed: 'This account does not allow that sign-in method.',
};

let held = null;
addEventListener('hashchange', () => { held = null; });

/** Drop what the last return said, once it no longer applies. */
export const forgetArrival = () => { held = null; };

/**
 * The message for a return from the identity provider (link or confirmation),
 * with the switch that was waiting for it. The query is removed from the URL so
 * a reload does not repeat it.
 */
export function arrival(query) {
  const linked = query.get('linked') === '1';
  const confirmed = query.get('reauthed') === '1';
  const error = query.get('error');
  if (!linked && !confirmed && !error) return held ?? { notice: null, pending: null };
  history.replaceState(null, '', '#/settings/security');
  const waiting = takePending(); // read once, and dropped on an error too
  const pending = confirmed && !error ? waiting : null;
  const notice = error ? { error: true, text: RETURN_ERRORS[error] ?? `That did not complete (${error}).` }
    : pending ? { text: `Confirmed. Press “Finish switching” to change to “${modeLabel(pending)}”.` }
      : confirmed ? { text: 'Confirmed. Make your change again.' }
        : { text: 'Your identity provider is linked.' };
  // The waiting choice is handed out once; a later redraw must not bring it back.
  held = pending ? null : { notice, pending: null };
  return { notice, pending };
}

export const noticeNode = (notice) => (notice ? h('p', { class: notice.error ? 'error' : 'notice', role: notice.error ? 'alert' : 'status' }, notice.text) : null);
