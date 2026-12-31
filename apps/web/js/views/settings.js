// Settings: display preferences, profile, and security (password, second
// factor, passkeys, identity providers, sessions, account deletion).
import { get, post, put, patch, del, setCsrf, passkeysSupported, createPasskey } from '../api.js';
import { h, form, field, confirmDialog, toast, errorBox, showError } from '../ui.js';
import { go, render, refreshSession, state } from '../core.js';
import { dateTime } from '../format.js';
import { unitFields, UNIT_KEYS } from '../units.js';
import { icon } from '../icons.js';
import * as ak from '../api-keys.js';
import * as si from '../sign-in.js';
import { picturePicker } from '../avatar.js';

const SECTIONS = [['preferences', 'Preferences', 'sliders'], ['profile', 'Profile', 'user'], ['security', 'Security', 'key']];

/**
 * Run `fn`; when the server answers reauth_required, ask the person to confirm
 * it is them and run `fn` once more. `ask` shows the prompt and resolves true
 * once that succeeded (the phone passes a sheet). Through the identity provider
 * it leaves the page instead.
 */
export async function withFreshSignIn(fn, ask = reauthDialog) {
  try { return await fn(); } catch (err) {
    if (err.code !== 'reauth_required') throw err;
    if (!(await ask())) throw new Error('Confirmation cancelled.');
    return fn();
  }
}

async function reauthDialog(target) {
  await si.reloadAccount();
  return new Promise((resolve) => {
    let done = false, d = null;
    const finish = (v) => { if (!done) { done = true; d?.close(); resolve(v); } };
    const f = si.reauthForm({
      target, done: () => finish(true),
      title: [h('h2', { id: 'si-reauth-h' }, 'Confirm it is you'), h('p', { class: 'muted' }, target ? 'Confirm with what you will sign in with from now on.' : 'This change needs a recent sign-in.')],
      actions: [h('button', { type: 'button', class: 'secondary', onclick: () => finish(false) }, 'Cancel')],
    });
    if (!f) { toast(si.NOTHING_TO_CONFIRM_WITH); resolve(false); return; }
    d = h('dialog', { 'aria-labelledby': 'si-reauth-h' }, f);
    d.addEventListener('close', () => { d.remove(); finish(false); });
    document.body.append(d); d.showModal();
    f.querySelector('input, button')?.focus();
  });
}

/** The warning before the password goes; resolves true to carry on to the confirmation. */
function switchDialog(mode, lines) {
  return new Promise((resolve) => {
    let ok = false;
    const d = h('dialog', { 'aria-labelledby': 'si-switch-h' },
      h('h2', { id: 'si-switch-h' }, 'Switch to passwordless?'),
      h('p', {}, h('strong', {}, si.modeLabel(mode))),
      lines.map((l) => h('p', {}, l)),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'danger', onclick: () => { ok = true; d.close(); } }, 'Continue'),
        h('button', { type: 'button', class: 'secondary', onclick: () => d.close() }, 'Cancel')));
    d.addEventListener('close', () => { d.remove(); resolve(ok); });
    document.body.append(d); d.showModal();
    d.querySelector('button.secondary').focus();
  });
}

// ---------- preferences ----------
function preferences() {
  const p = state.prefs;
  return form({ class: 'panel' }, [
    h('h2', {}, 'Display preferences'),
    h('p', { class: 'muted' }, 'These change how values are shown and compared. Nothing you have recorded is changed. "Instance default" follows the units your administrator chose, including later changes.'),
    unitFields(p, { defaults: p.instanceDefaults, inherited: p.inherited, hints: { currency: 'Default for new vehicles, and the currency friend costs are compared in.' } }),
    h('button', { type: 'submit' }, 'Save preferences'),
  ], async (v) => {
    // An empty value goes back to following the instance default.
    state.prefs = await put('/v1/preferences', Object.fromEntries(UNIT_KEYS.map((k) => [k, v[k] || null])));
    render();
    return 'Preferences saved.';
  });
}

// ---------- profile ----------
function profile() {
  const a = state.account;
  const who = a.displayName || a.email || '';
  return h('div', {},
    h('section', { class: 'panel', 'aria-labelledby': 'pic-h' },
      h('h2', { id: 'pic-h' }, 'Profile picture'),
      picturePicker({
        initials: (who[0] ?? '?').toUpperCase(), avatarClass: 'avatar',
        confirm: ({ title, text, label }) => confirmDialog(`${title} ${text}`, label),
      })),
    form({ class: 'panel' }, [
      h('h2', {}, 'Profile'),
      field('Email', h('input', { value: a.email, disabled: true }), a.emailVerified ? 'Verified.' : 'Not verified yet.'),
      field('Display name', h('input', { name: 'display_name', maxlength: 80, value: a.displayName ?? '' }), 'Shown to people you share vehicles with and to your friends.'),
      h('button', { type: 'submit' }, 'Save profile'),
    ], async (v) => {
      await patch('/v1/auth/account', { display_name: v.display_name });
      await refreshSession();
      return 'Profile saved.';
    }),
    h('section', { class: 'panel danger-zone' },
      h('h2', {}, 'Delete your account'),
      h('p', { class: 'muted' }, 'Transfer or delete the vehicles you own first. Records you entered on vehicles shared with you stay with those vehicles. This cannot be undone.'),
      (() => {
        const box = errorBox();
        return h('div', {}, box, h('button', { class: 'danger', onclick: async () => {
          if (!(await confirmDialog('Delete your account permanently? You will be signed out.', 'Delete account'))) return;
          try {
            await withFreshSignIn(() => del('/v1/auth/account'));
            state.account = null; setCsrf(null); go('#/signin');
            toast('Your account was deleted.');
          } catch (err) {
            showError(box, err.code === 'owns_vehicles' ? new Error('You still own vehicles. Transfer ownership from each vehicle\'s Members page, or archive and delete the vehicle, then try again.') : err);
          }
        } }, 'Delete account'));
      })()));
}

// ---------- security ----------
const act = (label, fn, cls = 'secondary') => h('button', { class: cls, onclick: async (e) => {
  const btn = e.currentTarget; btn.disabled = true;
  try { const msg = await fn(); if (msg === false) { btn.disabled = false; return; } await refreshSession(); render(); if (typeof msg === 'string') toast(msg); }
  catch (err) { toast(err.message); btn.disabled = false; }
} }, label);

const part = (title, ...body) => h('div', { class: 'si-part' }, h('h3', {}, title), ...body);

function passwordPart(c, passwordless) {
  if (passwordless) return part('Password', h('p', { class: 'muted' }, si.NOT_WHILE_PASSWORDLESS));
  return part('Password', form({}, [
    c.password ? field('Current password', h('input', { name: 'current_password', type: 'password', autocomplete: 'current-password', required: true })) : h('p', { class: 'muted' }, 'You sign in without a password. You can add one.'),
    field('New password', h('input', { name: 'new_password', type: 'password', autocomplete: 'new-password', minlength: 12, required: true }), 'At least 12 characters. Changing it signs out your other sessions.'),
    h('div', { class: 'row' },
      h('button', { type: 'submit' }, c.password ? 'Change password' : 'Add password'),
      c.password ? act('Remove password', async () => {
        if (!(await confirmDialog('Remove your password? You will need a passkey or identity provider to sign in.', 'Remove'))) return false;
        await withFreshSignIn(() => del('/v1/auth/password'));
        return 'Password removed.';
      }) : null),
  ], async (v, el) => {
    await withFreshSignIn(() => put('/v1/auth/password', { current_password: v.current_password, new_password: v.new_password }));
    el.reset(); await refreshSession(); render();
    return 'Password saved.';
  }));
}

/** Everything about how this account signs in, in one panel. */
function signInPanel(account, pending) {
  const c = account.credentials;
  const passwordless = account.signInMode !== 'any';
  return h('section', { class: 'panel', id: 'sign-in', 'aria-labelledby': 'si-h' },
    h('h2', { id: 'si-h' }, 'How you sign in'),
    h('p', {}, h('strong', {}, si.modeLabel(account.signInMode)), '. ', h('span', { class: 'muted' }, si.modeSentence(account.signInMode))),
    passwordPart(c, passwordless),
    passkeyPart(c), oidcPart(c),
    h('div', { class: 'si-part' }, si.modePicker({
      account, pending,
      apply: async (mode, returned) => {
        const out = await si.switchSignInMode(mode, { account, confirm: switchDialog, ask: reauthDialog, fresh: withFreshSignIn, returned });
        if (!out) return;
        si.forgetArrival();
        await refreshSession(); await render();
        toast(mode === 'any' && !state.account.credentials.password ? 'You can now add a password.' : si.switchedMessage(mode));
        document.getElementById('si-h')?.scrollIntoView();
      },
    })));
}

function totpPanel(c, passwordless) {
  const panel = h('section', { class: 'panel' }, h('h2', {}, 'Authenticator app'));
  if (passwordless) {
    panel.append(h('p', { class: 'muted' }, si.NOT_WHILE_PASSWORDLESS));
    return panel;
  }
  if (c.totp) {
    panel.append(
      h('p', {}, 'Two-step sign-in is on. ', h('span', { class: 'muted' }, `${c.recoveryCodesRemaining} recovery codes left.`)),
      act('Turn off', async () => {
        if (!(await confirmDialog('Turn off two-step sign-in?', 'Turn off'))) return false;
        await withFreshSignIn(() => del('/v1/auth/totp'));
        return 'Two-step sign-in is off.';
      }));
    return panel;
  }
  const slot = h('div');
  panel.append(h('p', { class: 'muted' }, 'Ask for a code from an authenticator app after your password.'), slot,
    h('button', { onclick: async (e) => {
      e.currentTarget.hidden = true;
      try {
        const t = await withFreshSignIn(() => post('/v1/auth/totp'));
        slot.replaceChildren(
          h('p', {}, 'Add this key to your authenticator app, then enter the code it shows.'),
          h('p', {}, h('code', { class: 'secret' }, t.secret)),
          h('p', { class: 'small' }, h('a', { href: t.otpauth_uri }, 'Open in an authenticator app on this device')),
          form({}, [
            field('Code', h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, required: true })),
            h('button', { type: 'submit' }, 'Turn on'),
          ], async (v) => {
            const out = await withFreshSignIn(() => post('/v1/auth/totp/confirm', { code: v.code.trim() }));
            await refreshSession();
            slot.replaceChildren(
              h('div', { class: 'notice' }, h('strong', {}, 'Save these recovery codes now.'), ' Each works once if you lose your authenticator. They will not be shown again.'),
              h('ul', { class: 'codes' }, out.recovery_codes.map((code) => h('li', {}, h('code', {}, code)))),
              h('button', { onclick: () => render() }, 'I saved them'));
            return 'Two-step sign-in is on.';
          }));
        slot.querySelector('input[name=code]')?.focus();
      } catch (err) { e.currentTarget.hidden = false; toast(err.message); }
    } }, 'Set up'));
  return panel;
}

function passkeyPart(c) {
  return part('Passkeys',
    c.passkeys.length ? h('ul', { class: 'list' }, c.passkeys.map((k) => h('li', { class: 'row spread' },
      h('div', {}, h('strong', {}, k.label || 'Passkey'), h('div', { class: 'small muted' }, `Added ${dateTime(k.created_at)}`, k.last_used_at ? ` · last used ${dateTime(k.last_used_at)}` : '')),
      act('Remove', async () => {
        if (!(await confirmDialog(`Remove the passkey "${k.label || 'Passkey'}"?`, 'Remove'))) return false;
        await withFreshSignIn(() => del(`/v1/auth/passkeys/${k.id}`));
        return 'Passkey removed.';
      })))) : h('p', { class: 'muted' }, 'No passkeys yet.'),
    passkeysSupported()
      ? form({}, [
        h('div', { class: 'row' }, field('Name', h('input', { name: 'label', maxlength: 80, placeholder: 'Phone' })), h('button', { type: 'submit' }, 'Add a passkey')),
      ], async (v) => {
        const options = await withFreshSignIn(() => post('/v1/auth/passkeys/register/options'));
        await post('/v1/auth/passkeys/register/verify', { response: await createPasskey(options), label: v.label || 'Passkey' });
        await refreshSession(); render();
        return 'Passkey added.';
      })
      : h('p', { class: 'small muted' }, 'This browser does not support passkeys.'));
}

function oidcPart(c) {
  if (!state.instance.oidc && !c.oidc.length) return null;
  return part(si.providerName() ?? 'Identity provider',
    c.oidc.length ? h('ul', { class: 'list' }, c.oidc.map((i) => h('li', { class: 'row spread' },
      h('div', {}, h('strong', {}, i.email ?? 'Linked identity'), h('div', { class: 'small muted' }, i.issuer)),
      act('Unlink', async () => {
        if (!(await confirmDialog('Unlink this identity? You will no longer be able to sign in with it.', 'Unlink'))) return false;
        await withFreshSignIn(() => del(`/v1/auth/oidc/identities/${i.id}`));
        return 'Identity unlinked.';
      })))) : h('p', { class: 'muted' }, 'Not linked.'),
    state.instance.oidc ? act(si.linkButtonText(), async () => {
      const { authorization_url } = await withFreshSignIn(() => post('/v1/auth/oidc/start', { mode: 'link' }));
      location.assign(authorization_url);
      return false;
    }) : null);
}

async function sessionsPanel() {
  const { sessions } = await get('/v1/auth/sessions');
  return h('section', { class: 'panel' },
    h('div', { class: 'row spread' }, h('h2', {}, 'Signed-in devices'),
      sessions.length > 1 ? act('Sign out everywhere else', async () => {
        const r = await post('/v1/auth/sessions/revoke-others');
        return `Signed out ${r.revoked} other ${r.revoked === 1 ? 'session' : 'sessions'}.`;
      }) : null),
    h('ul', { class: 'list' }, sessions.map((s) => h('li', { class: 'row spread' },
      h('div', {}, h('strong', {}, s.user_agent ? shortAgent(s.user_agent) : 'Unknown device'), s.current ? h('span', { class: 'badge accent' }, ' This device') : null,
        h('div', { class: 'small muted' }, `Signed in ${dateTime(s.created_at)} · last active ${dateTime(s.last_seen_at)}`)),
      s.current ? null : act('Sign out', async () => { await del(`/v1/auth/sessions/${s.id}`); return 'Session signed out.'; })))));
}

/** A readable device name from a session's user agent: "Safari on iOS". */
export function shortAgent(ua) {
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}


// ---------- API keys and developer access ----------
/** A modal with a title and a close button. `build(close)` returns the body node (or { el, clear }); `clear` runs when it closes. */
function keyDialog(title, build, { onClose } = {}) {
  const id = `ak-d-${Math.random().toString(36).slice(2, 8)}`;
  const body = h('div', {});
  const d = h('dialog', { class: 'ak-dialog', 'aria-labelledby': id },
    h('div', { class: 'ak-dialog-head' }, h('h2', { id }, title), h('button', { type: 'button', class: 'secondary', 'aria-label': 'Close', onclick: () => d.close() }, 'Close')), body);
  let cleaners = [];
  const show = (built) => { const n = built.el ?? built; cleaners = built.clear ? [built.clear] : []; body.replaceChildren(n); };
  d.addEventListener('close', () => { for (const c of cleaners) c(); body.replaceChildren(); d.remove(); onClose?.(); });
  show(build(() => d.close(), show));
  document.body.append(d); d.showModal();
  return d;
}

function showToken(out, rotated) {
  keyDialog(rotated ? 'New API key' : 'API key created', (close) => ak.tokenView({ token: out.token, name: out.name, rotated, onDone: close }), { onClose: () => render() });
}

function openKeyForm(key, vehicles) {
  keyDialog(key ? 'Edit API key' : 'Create an API key', (close, show) => ak.keyForm({
    key, vehicles, fresh: withFreshSignIn, onCancel: close,
    onSaved: (r) => {
      if (r.kind === 'created') { close(); showToken(r.key, false); } else { toast('API key updated.'); close(); render(); }
    },
  }));
}

function keyItem(k, vehicles) {
  const active = k.status === 'active';
  return h('li', {},
    h('div', { class: 'row' }, h('strong', {}, k.name), h('span', { class: `badge ${active ? 'good' : 'warn'}` }, ak.statusText(k)), h('code', {}, `${k.prefix}…`)),
    h('div', { class: 'ak-key-meta' }, ak.permissionSummary(k)),
    h('div', { class: 'ak-key-meta' }, `Vehicles: ${ak.modeSummary(k, vehicles)}`),
    h('div', { class: 'ak-key-meta' }, ak.datesText(k)),
    h('div', { class: 'ak-key-actions' },
      active ? act('Edit', async () => { openKeyForm(k, vehicles); return false; }) : null,
      active ? act('Rotate', async () => {
        if (!(await confirmDialog(`Rotate “${k.name}”? A new key is made and the current one stops working immediately.`, 'Rotate', false))) return false;
        showToken(await ak.rotateKey(withFreshSignIn, k.id), true);
        return false;
      }) : null,
      act('Activity', async () => { keyDialog(`Activity: ${k.name}`, () => ak.activityView(k, vehicles)); return false; }),
      active
        ? act('Revoke', async () => {
          if (!(await confirmDialog(`Revoke “${k.name}”? Anything using it stops working immediately. This cannot be undone.`, 'Revoke'))) return false;
          await ak.revokeKey(k.id); return 'API key revoked.';
        }, 'danger')
        : act('Remove', async () => {
          if (!(await confirmDialog(`Remove “${k.name}” from the list? Its activity history is kept.`, 'Remove'))) return false;
          await ak.revokeKey(k.id); return 'API key removed.';
        }, 'secondary')));
}

async function apiKeysPanel() {
  let data, vehicles = [];
  try { [data, vehicles] = await Promise.all([ak.listKeys(), ak.listVehicles().catch(() => [])]); } catch (err) {
    return h('section', { class: 'panel', id: 'api-keys' }, h('h2', {}, 'API keys'), h('p', { class: 'error', role: 'alert' }, err.message));
  }
  const active = data.items.filter((k) => k.status === 'active');
  return h('section', { class: 'panel', id: 'api-keys', 'aria-labelledby': 'api-keys-h' },
    h('div', { class: 'row spread' }, h('h2', { id: 'api-keys-h' }, 'API keys'),
      h('div', { class: 'row' },
        active.length ? act('Revoke all', async () => {
          if (!(await confirmDialog(`Revoke all ${active.length} active API keys? Everything using them stops working immediately.`, 'Revoke all'))) return false;
          const r = await ak.revokeAllKeys(); return `${r.revoked} API ${r.revoked === 1 ? 'key' : 'keys'} revoked.`;
        }, 'danger') : null,
        h('button', { type: 'button', disabled: !data.apiKeysEnabled || active.length >= data.maxActiveKeys, onclick: () => openKeyForm(null, vehicles) }, 'Create API key'))),
    h('p', { class: 'muted' }, 'Let a script or another service read or write your data without your password. Each key gets only the access you choose, and you can revoke it at any time. Keys cannot sign in to the app, change your account or manage other keys.'),
    data.apiKeysEnabled ? null : h('div', { class: 'notice', role: 'status' }, ak.DISABLED_TEXT),
    h('p', { class: 'small muted' }, `${active.length} of ${data.maxActiveKeys} active keys.`),
    data.items.length ? h('ul', { class: 'list' }, data.items.map((k) => keyItem(k, vehicles))) : h('p', { class: 'muted' }, 'No API keys yet.'));
}

function developerPanel() {
  return h('section', { class: 'panel', id: 'developer-access', 'aria-labelledby': 'dev-h' },
    h('h2', { id: 'dev-h' }, 'Developer access'),
    h('p', { class: 'muted' }, 'Use an API key with the documented HTTP API. The documentation and the contract are served by this server and match its version.'),
    h('div', { class: 'ak-links' },
      h('a', { href: '#api-keys', onclick: (e) => { e.preventDefault(); document.getElementById('api-keys')?.scrollIntoView(); } }, 'API keys'),
      h('a', { href: '/docs' }, 'Interactive API documentation'),
      h('a', { href: '/openapi.yaml', download: 'driveloom-openapi.yaml' }, 'Download OpenAPI (YAML)')));
}

async function security(query) {
  await refreshSession();
  const account = state.account;
  const { notice, pending } = si.arrival(query);
  const addPassword = account.signInMode === 'any' && !account.credentials.password;
  return h('div', {},
    si.noticeNode(notice),
    addPassword ? h('p', { class: 'notice' }, 'You have no password. You can add one below.') : null,
    signInPanel(account, pending), totpPanel(account.credentials, account.signInMode !== 'any'),
    await sessionsPanel(), await apiKeysPanel(), developerPanel());
}

export async function settingsView(section, query) {
  // Linking and confirming with the identity provider return to #/account?linked=1, ?reauthed=1 or ?error=.
  if (query.get('linked') === '1' || query.get('reauthed') === '1' || query.has('error')) section = 'security';
  if (!SECTIONS.some(([k]) => k === section)) section = 'preferences';
  const body = section === 'security' ? await security(query) : section === 'profile' ? profile() : preferences();
  return h('div', {},
    h('h1', {}, 'Settings'),
    h('nav', { class: 'tabs', 'aria-label': 'Settings sections' }, SECTIONS.map(([k, label, ic]) => h('a', { href: `#/settings/${k}`, 'aria-current': k === section ? 'page' : undefined }, icon(ic), label))),
    body);
}
