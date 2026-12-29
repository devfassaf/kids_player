// ui/dom.js — the tiny DOM helpers that the parent's remote tab (ui/remotepanel.js) and the settings' device block
// (ui/settingsdevices.js) share (v1.4.0). One set of DOM rules for both, so the two views cannot drift apart, and neither
// has to import the other: remotepanel.js is mounted by app.js alone, and the device block must not depend on it.
//
// LAYER: ui. It imports NOTHING. Every text goes in as a text node (textContent): a device's name, a video's title and a
// child's message are never markup on a parent's screen.

/** Builds an element: `class` → className, `text` → textContent, `data` → dataset, anything else → an attribute. A null,
 *  undefined or false value is skipped; `true` is an empty attribute; kids may hold falsy entries (they are skipped). */
export function h(tag, props, kids) {
  const n = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k === 'data') { for (const [dk, dv] of Object.entries(v)) n.dataset[dk] = dv; }
      else n.setAttribute(k, v === true ? '' : String(v));
    }
  }
  if (kids) { for (const kid of [].concat(kids)) { if (kid) n.append(kid); } }
  return n;
}

export function setText(n, t) {
  const s = t === null || t === undefined ? '' : String(t);
  if (n.textContent !== s) n.textContent = s;
}

/** A { text, kind } answer from remotelogic into a .form-msg line. null (or undefined) clears the line. */
export function setMsg(n, t) {
  setText(n, t && t.text);
  const cls = 'form-msg rc-line' + (t && t.kind ? ' ' + t.kind : '');
  if (n.className !== cls) n.className = cls;
}

export const msgLine = () => h('div', { class: 'form-msg rc-line', role: 'status' });
export const showIf = (n, on) => n.classList.toggle('hidden', !on);
