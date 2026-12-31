// "About DriveLoom": who made it, where the source is, the licence and which
// build is running. A dialog, so it opens over whatever is on screen, signed in
// or not. The phone shell presents the same body in its own bottom sheet.
import { get } from './api.js';
import { h } from './ui.js';

/**
 * Where this instance's source code can be obtained. If you modify DriveLoom
 * and let others use it over a network, point this at your own modified source
 * (AGPL-3.0, section 13), and keep the credit to the original author. The
 * licence and commit links below are built from it.
 */
export const SOURCE_URL = 'https://github.com/Aulteran/DriveLoom';

const external = (href, label) => h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, label, h('span', { class: 'vh' }, ' (opens in a new tab)'));
const fact = (term, ...value) => h('div', {}, h('dt', {}, term), h('dd', {}, ...value));

function build({ commit, build_date: date }) {
  if (!commit) return 'Development build';
  return [external(`${SOURCE_URL}/commit/${commit}`, commit.slice(0, 7)), date ? ` · built ${date.slice(0, 10)}` : null];
}

/** The dialog's content. The running version is fetched and filled in when it arrives. */
export function aboutBody() {
  const running = h('dl', { class: 'about-facts', 'aria-live': 'polite' }, fact('Build', 'Loading…'));
  get('/v1/version', { quiet: true }).then(
    (v) => running.replaceChildren(fact('Build', build(v)), fact('API version', v.api)),
    // Not being able to ask is not the same as being a development build.
    () => running.replaceChildren(fact('Build', 'Unavailable. The server could not be reached.')));
  return h('div', { class: 'about' },
    h('p', {}, 'DriveLoom is free and open-source software, made by Aadil Hussain.'),
    h('dl', { class: 'about-facts' },
      fact('Source code', external(SOURCE_URL, SOURCE_URL.replace(/^https:\/\//, ''))),
      fact('License', external(`${SOURCE_URL}/blob/HEAD/LICENSE`, 'AGPL-3.0'))),
    running);
}

function dialog() {
  const d = h('dialog', { class: 'about-dialog', 'aria-labelledby': 'about-title' },
    h('h2', { id: 'about-title' }, 'About DriveLoom'),
    aboutBody(),
    h('div', { class: 'row' }, h('button', { type: 'button', class: 'secondary', onclick: () => d.close() }, 'Close')));
  const leave = () => d.close();
  addEventListener('hashchange', leave);
  d.addEventListener('close', () => { removeEventListener('hashchange', leave); d.remove(); });
  document.body.append(d);
  d.showModal();
}

let present = dialog;
/** A shell with its own modal pattern registers it here. */
export function setAboutPresenter(fn) { present = fn; }
export const openAbout = () => present();

/** The footer link: a button, because it opens a dialog rather than going somewhere. */
export const aboutLink = () => h('button', { type: 'button', class: 'about-link', 'aria-haspopup': 'dialog', onclick: openAbout }, 'About DriveLoom');
