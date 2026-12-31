// Profile pictures, for both shells: a person's picture laid over their initials,
// and the picker on the profile screen. Imports neither shell; each one passes in
// its own confirmation prompt and classes.
import { put } from './api.js';
import { h, errorBox, showError, toast } from './ui.js';
import { state, refreshSession, render } from './core.js';
import { providerName } from './sign-in.js';

const TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** The largest side of an uploaded picture, in pixels. */
const SIDE = 512;

/**
 * Lay someone's picture over the initials in `span`, which keeps its size. The
 * initials go once the picture has loaded; if it cannot be, the picture goes.
 */
export function withPhoto(span, userId, version, alt = '') {
  if (!version) return span;
  const img = h('img', {
    alt,
    onload: () => span.replaceChildren(img),
    onerror: () => img.remove(),
    src: `/v1/users/${encodeURIComponent(userId)}/avatar?v=${encodeURIComponent(version)}`,
  });
  span.append(img);
  return span;
}

/** A desktop list entry: the person's picture or initial beside `details`. */
export const personCell = (name, userId, version, ...details) => h('div', { class: 'person' },
  withPhoto(h('span', { class: 'avatar', 'aria-hidden': 'true' }, (name?.[0] ?? '?').toUpperCase()), userId, version),
  h('div', { class: 'person-text' }, ...details));

/** The centred square of an image file, at most SIDE pixels, as a JPEG. */
async function cropped(file) {
  if (file.type && !TYPES.includes(file.type)) throw new Error('Choose a JPEG, PNG or WebP image.');
  const unreadable = () => new Error('That image could not be read.');
  // `from-image` turns a phone photo the way its orientation tag says.
  const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }).catch(() => { throw unreadable(); });
  const side = Math.min(bitmap.width, bitmap.height);
  const out = Math.min(SIDE, side);
  const canvas = h('canvas', { width: out, height: out });
  const g = canvas.getContext('2d');
  g.fillStyle = '#ffffff'; // JPEG has no transparency
  g.fillRect(0, 0, out, out);
  g.imageSmoothingQuality = 'high';
  g.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, out, out);
  bitmap.close();
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  if (!blob) throw unreadable();
  return blob;
}

const NONE_FOUND = {
  gravatar: 'No Gravatar found for your email. Initials are shown.',
  provider: 'Your provider has no picture for you. Initials are shown.',
};

function currentSentence({ source, version }) {
  if (source === 'none') return 'Initials are shown.';
  if (!version) return NONE_FOUND[source] ?? 'Initials are shown.';
  return source === 'upload' ? 'Your uploaded picture is shown.'
    : source === 'gravatar' ? 'Your Gravatar picture is shown.'
      : `Your picture from ${providerName() ?? 'your sign-in provider'} is shown.`;
}

function problem(err) {
  if (err.status === 429) return new Error('Too many changes. Try again later.');
  if (err.status === 415) return new Error('Choose a JPEG, PNG or WebP image.');
  if (err.status === 413) return new Error('That image is too large.');
  if (err.code === 'avatar_fetch_failed') return new Error('Could not fetch that picture. Nothing was changed.');
  if (err.code === 'avatar_unavailable') return new Error('Your sign-in provider has not supplied a picture. Nothing was changed.');
  return err; // 422 says why in its detail
}

/**
 * The profile picture picker. Choosing an option only shows what it does; a
 * button under it makes the change. `confirm({ title, text, label })` resolves
 * true to go ahead with deleting an upload.
 */
export function picturePicker({ initials, avatarClass, buttonClass = '', confirm }) {
  const account = state.account;
  const current = account.avatar ?? { source: 'none', version: null, providerAvailable: false };
  const provider = providerName();
  const options = [
    ['none', 'Initials'],
    ['upload', 'Upload a picture'],
    ['gravatar', 'Gravatar'],
    current.providerAvailable ? ['provider', `Picture from ${provider ?? 'your sign-in provider'}`] : null,
  ].filter(Boolean);

  const preview = withPhoto(h('span', { class: `${avatarClass} pic-avatar` }, h('span', { 'aria-hidden': 'true' }, initials)),
    account.id, current.version, 'Your profile picture');
  const box = errorBox();
  const detail = h('div', { class: 'pic-detail' });
  const radios = h('fieldset', {}, h('legend', {}, 'Picture'), options.map(([value, label]) => {
    const id = `pic-${value}`;
    return h('label', { class: 'si-mode', for: id },
      h('input', { type: 'radio', name: 'picture', id, value, checked: value === current.source, onchange: () => show(value) }),
      h('span', {}, label));
  }));
  const root = h('div', { class: 'pic', dataset: { pic: '' } },
    h('div', { class: 'pic-head' }, preview, h('p', { class: 'pic-status' }, currentSentence(current))),
    radios, box, detail);

  const button = (label, onclick, cls = '') => h('button', { type: 'button', class: `${cls} ${buttonClass}`.trim(), onclick }, label);
  const note = (text) => h('p', { class: 'si-hint pic-note' }, text);

  /** Make a change, then redraw so every place that shows the picture follows. */
  async function save(change, done) {
    box.hidden = true;
    if (navigator.onLine === false) { showError(box, new Error('You’re offline. Saving needs a connection; try again when you’re back online.')); return; }
    const pressed = document.activeElement;
    const controls = [...root.querySelectorAll('button, input')];
    controls.forEach((c) => { c.disabled = true; });
    let result;
    try { result = await change(); } catch (err) {
      controls.forEach((c) => { c.disabled = false; });
      showError(box, problem(err));
      pressed?.focus?.();
      // What the page shows is out of date.
      if (err.status === 409) { await refreshSession(); if (root.isConnected) { await render(); toast(problem(err).message); } }
      return;
    }
    await refreshSession();
    if (root.isConnected) {
      // A name being typed below survives the redraw.
      const typed = document.querySelector('input[name=display_name]')?.value;
      await render();
      const name = document.querySelector('input[name=display_name]');
      if (name && typed !== undefined) name.value = typed;
      (document.querySelector('[data-pic] input:checked') ?? document.querySelector('[data-pic] input'))?.focus({ preventScroll: true });
    }
    toast(done(result));
  }

  const replacing = async (label, title) => current.source !== 'upload'
    || confirm({ title, text: 'Your uploaded picture will be deleted.', label });

  const choose = async (source, label, title, done) => {
    if (!(await replacing(label, title))) return;
    await save(() => put('/v1/auth/avatar', { source }), done);
  };
  const fetched = (none) => (r) => (r.version ? 'Profile picture saved.' : none);
  const removeButton = (label) => button(label, () => choose('none', label, 'Remove your picture?', () => 'Initials are shown.'), 'danger');

  function uploadDetail() {
    const shown = h('div', { class: 'pic-new', 'aria-live': 'polite' });
    let blob = null, turn = 0;
    const submit = button('Save picture', async () => {
      if (!blob || !(await replacing('Replace picture', 'Replace your picture?'))) return;
      await save(() => put('/v1/auth/avatar/image', blob), () => 'Profile picture saved.');
    });
    submit.hidden = true;
    const file = h('input', { type: 'file', id: 'pic-file', accept: TYPES.join(','), onchange: async () => {
      const mine = ++turn;
      blob = null; submit.hidden = true; box.hidden = true; shown.replaceChildren();
      if (!file.files[0]) return;
      let next;
      try { next = await cropped(file.files[0]); } catch (err) { if (mine === turn) showError(box, err); return; }
      if (mine !== turn) return;
      blob = next;
      const url = URL.createObjectURL(blob);
      shown.replaceChildren(h('img', { alt: 'Preview of your new picture', onload: () => URL.revokeObjectURL(url), src: url }));
      submit.hidden = false;
      submit.scrollIntoView({ block: 'center' }); // on a phone it starts below the fold
    } });
    return [
      note('Shown to friends, people you share vehicles with, and administrators.'),
      h('div', { class: 'field' }, h('label', { for: 'pic-file' }, 'Choose a picture'), file),
      shown,
      h('div', { class: 'row' }, submit, current.source === 'upload' ? removeButton('Remove picture') : null),
    ];
  }

  function show(value) {
    box.hidden = true;
    const same = value === current.source;
    let content = [];
    if (value === 'upload') content = uploadDetail();
    else if (value === 'gravatar') {
      content = [
        h('div', { class: 'notice' }, h('p', {}, 'If you turn this on, this server sends a scrambled form (hash) of your email address to Gravatar to look for your picture. Your browser never contacts Gravatar.')),
        h('div', { class: 'row' }, button(same ? 'Check Gravatar again' : 'Use Gravatar',
          () => choose('gravatar', 'Use Gravatar', 'Use Gravatar instead?', fetched(NONE_FOUND.gravatar)), same ? 'secondary' : '')),
      ];
    } else if (value === 'provider') {
      content = [
        note('This may be a generated initials image.'),
        h('div', { class: 'row' }, button(same ? 'Check again' : 'Use this picture',
          () => choose('provider', 'Use this picture', `Use your picture from ${provider ?? 'your sign-in provider'} instead?`, fetched(NONE_FOUND.provider)), same ? 'secondary' : '')),
      ];
    } else if (!same) {
      content = [h('div', { class: 'row' }, current.source === 'upload' ? removeButton('Remove picture') : button('Use initials', () => choose('none', 'Use initials', '', () => 'Initials are shown.')))];
    }
    detail.replaceChildren(...content);
  }

  if (options.some(([value]) => value === current.source)) show(current.source);
  return root;
}
