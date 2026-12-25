// node --test tests/
// js/ui.js: which elements keep their own keys, and the sheet fallback for browsers without <dialog>.
import test from 'node:test';
import assert from 'node:assert/strict';
import { isTypingTarget, openDialog, closeDialog } from '../js/ui.js';

/**
 * Just enough of a selector engine for the lists ui.js uses: tag names, [attr], [attr=value]
 * and :not(...) around those, separated by commas.
 */
function matchesOne(node, selector) {
  let rest = selector.trim();
  const tag = /^[a-z]+/i.exec(rest);
  if (tag) {
    if (node.tagName !== tag[0].toUpperCase()) return false;
    rest = rest.slice(tag[0].length);
  }
  while (rest) {
    const not = /^:not\(([^()]*)\)/.exec(rest);
    const attr = /^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest);
    if (not) {
      if (matchesOne(node, not[1])) return false;
      rest = rest.slice(not[0].length);
    } else if (attr) {
      const has = Object.prototype.hasOwnProperty.call(node.attrs, attr[1]);
      const want = attr[2] ?? attr[3] ?? attr[4];
      if (!has || (want !== undefined && node.attrs[attr[1]] !== want)) return false;
      rest = rest.slice(attr[0].length);
    } else {
      throw new Error(`the test's selector matcher cannot read "${rest}"`);
    }
  }
  return true;
}

function node(tag, attrs = {}, parent = null) {
  return {
    tagName: tag.toUpperCase(),
    attrs,
    parent,
    closest(selector) {
      const list = selector.split(',');
      for (let at = this; at; at = at.parent) if (list.some((one) => matchesOne(at, one))) return at;
      return null;
    },
  };
}

test('a text field keeps its keys', () => {
  assert.equal(isTypingTarget(node('input')), true, 'an input without a type is a text field');
  for (const type of ['text', 'search', 'number', 'email', 'url', 'tel', 'password']) {
    assert.equal(isTypingTarget(node('input', { type })), true, `input type=${type}`);
  }
  assert.equal(isTypingTarget(node('textarea')), true);
  assert.equal(isTypingTarget(node('select')), true);
});

test('the seek bar is not a typing target, so Space and Backspace still work after it was used', () => {
  assert.equal(isTypingTarget(node('input', { type: 'range' })), false);
});

test('inputs that take no text are not typing targets', () => {
  for (const type of ['checkbox', 'radio', 'button']) {
    assert.equal(isTypingTarget(node('input', { type })), false, `input type=${type}`);
  }
});

test('editable text keeps its keys, also from an element inside it', () => {
  const plain = node('div', { contenteditable: '' });
  const explicit = node('div', { contenteditable: 'true' });
  assert.equal(isTypingTarget(plain), true);
  assert.equal(isTypingTarget(explicit), true);
  assert.equal(isTypingTarget(node('b', {}, explicit)), true);
  assert.equal(isTypingTarget(node('div', { contenteditable: 'false' })), false, 'contenteditable="false" is not editable');
});

test('buttons, links, the page itself and non-elements are not typing targets', () => {
  assert.equal(isTypingTarget(node('button')), false);
  assert.equal(isTypingTarget(node('a', { href: '#/' })), false);
  assert.equal(isTypingTarget(node('body')), false);
  assert.equal(isTypingTarget(null), false);
  assert.equal(isTypingTarget({}), false, 'a target without closest(), such as the document');
});

/** A dialog element the way ui.js uses it; `modern` gives it showModal() and close(). */
function dialog(modern) {
  const classes = new Set();
  const d = {
    attrs: {},
    open: false,
    calls: [],
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute(name, value) {
      this.attrs[name] = value;
    },
    removeAttribute(name) {
      delete this.attrs[name];
    },
  };
  if (modern) {
    d.showModal = () => {
      d.calls.push('showModal');
      d.open = true;
    };
    d.close = () => {
      d.calls.push('close');
      d.open = false;
    };
  }
  return d;
}

test('without showModal a sheet is opened by attribute and marked, so the CSS can lift it above the page', () => {
  const sheet = dialog(false);
  openDialog(sheet);
  assert.equal(sheet.attrs.open, '');
  assert.equal(sheet.classList.contains('is-fallback'), true);
  closeDialog(sheet);
  assert.equal('open' in sheet.attrs, false);
  assert.equal(sheet.classList.contains('is-fallback'), false);
});

test('with showModal the browser does the work and the sheet is not marked', () => {
  const sheet = dialog(true);
  openDialog(sheet);
  openDialog(sheet); // already open: showModal() would throw a second time
  assert.deepEqual(sheet.calls, ['showModal']);
  assert.equal(sheet.classList.contains('is-fallback'), false);
  closeDialog(sheet);
  closeDialog(sheet);
  assert.deepEqual(sheet.calls, ['showModal', 'close']);
});
