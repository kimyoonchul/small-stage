/** Small DOM helpers. Everything that inserts text does it as text, never as HTML. */

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child != null && child !== false) node.append(child);
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** <svg><use href="#i-name"></svg> for one of the symbols defined in index.html. */
export function icon(name, className = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', `icon ${className}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

export function setIcon(svg, name) {
  const use = svg && svg.querySelector('use');
  if (use) use.setAttribute('href', `#i-${name}`);
}

const TOAST_FADE = 400; // ms: a little longer than the fade in css/base.css
let toastTimer = 0;
export function toast(message, ms = 2800) {
  const node = $('#toast');
  if (!node) return;
  node.textContent = message;
  node.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.classList.remove('is-on');
    // Faded out it is still in the page, where a screen reader would come across an old message.
    toastTimer = setTimeout(() => (node.textContent = ''), TOAST_FADE);
  }, ms);
}

/** Takes the message away before its time is up: what it says is no longer so. */
export function hideToast() {
  const node = $('#toast');
  if (!node) return;
  node.classList.remove('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.textContent = ''), TOAST_FADE);
}

/** On screen and able to have the focus. A control that is switched off or invisible still has its box. */
const canHold = (node) =>
  node.getClientRects().length > 0 &&
  !node.disabled &&
  // (two names for one option: the first browsers with this method know only the second)
  node.checkVisibility?.({ visibilityProperty: true, checkVisibilityCSS: true }) !== false;

/** Moves the focus to the first of these that is on screen (a layout may hide some of them). */
export function focusFirstShown(nodes) {
  for (const node of nodes) {
    if (!node || !canHold(node)) continue;
    node.focus({ preventScroll: true });
    if (document.activeElement === node) return;
  }
}

/**
 * True right after a change of screen that took the focused control with it. The browser would
 * drop the focus to the top of the page, and someone on a keyboard would have to start over.
 * It may do so in the middle of the change already: a caller that does more than hide a thing
 * notes what had the focus before it starts, and passes that.
 */
export function focusIsGone(held = document.activeElement) {
  const now = document.activeElement;
  if (now && now !== document.body && canHold(now)) return false; // it has moved on
  return Boolean(held && held !== document.body && !canHold(held));
}

/** On a dialog that had to be opened without showModal(): no top layer and no ::backdrop there. */
const FALLBACK_CLASS = 'is-fallback';

export function openDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.showModal === 'function') {
    if (!dialog.open) dialog.showModal();
  } else {
    // Old browsers without <dialog>: the class lets the CSS give the box its own veil.
    dialog.setAttribute('open', '');
    dialog.classList.add(FALLBACK_CLASS);
  }
}

export function closeDialog(dialog) {
  if (!dialog) return;
  if (typeof dialog.close === 'function') {
    if (dialog.open) dialog.close();
  } else {
    dialog.removeAttribute('open');
    dialog.classList.remove(FALLBACK_CLASS);
  }
}

/** Close on a click outside the panel and on any [data-close] control. */
export function wireDialog(dialog) {
  if (!dialog) return;
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  for (const button of $$('[data-close]', dialog)) button.addEventListener('click', () => closeDialog(dialog));
}

export const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

export const prefersReducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Controls that take typed keys for themselves. A slider, a checkbox or a radio button is not
 * one of them: after the seek bar has been dragged it keeps the focus, and Space must still
 * play, pause or tap.
 */
const TYPING =
  'input:not([type=range]):not([type=button]):not([type=checkbox]):not([type=radio]), textarea, select, [contenteditable=""], [contenteditable="true"]';

/** True when a key press belongs to a control the user is typing in. */
export function isTypingTarget(target) {
  if (!target || !target.closest) return false;
  return Boolean(target.closest(TYPING));
}
