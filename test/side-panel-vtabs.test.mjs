// Channel 18 (sidePanelVtabs) unit & integration tests
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { assertCssHygiene, assertFileHygiene } from './helpers/mini-dom.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const VENDOR_DIR = path.join(ROOT, 'vendor', 'side-panel-vtabs');
const {
  buildSidePanelVtabsChannel,
  SIDE_PANEL_VTABS_REMOVE_EXPRESSION,
  createCh18Ch19ChannelBuilders,
  shouldEnableSidePanelVtabs,
  SIDE_PANEL_VTABS_JS_FILES,
  SIDE_PANEL_VTABS_CSS_FILES,
} = require(path.join(ROOT, 'src', 'channels', 'builders-ch18-ch19.cjs'));

const vtabsApi = require(path.join(VENDOR_DIR, 'vtabs-controller.js'));

const CANONICAL_9_LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'fr', 'de', 'tr'];
const NON_CJK_LOCALES = ['en', 'ko', 'es', 'fr', 'de', 'tr'];
const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const BANNED_TERM_RE = /octopath|\u516b\u65b9\u65c5\u4eba/i;
const DOM_SINK_RE = /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/;
const CH18_BUDGET_BYTES = 114_688;

function matchCompound(el, raw) {
  const s = raw.trim();
  if (!s || el.nodeType !== 1) return false;
  if (s === '*') return true;
  let rest = s;
  const idHead = rest.match(/^#([a-zA-Z0-9_-]+)/);
  if (idHead) { if (el.id !== idHead[1]) return false; rest = rest.slice(idHead[0].length); }
  const tagHead = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagHead) { if (el.tagName !== tagHead[0].toUpperCase()) return false; rest = rest.slice(tagHead[0].length); }
  for (const m of rest.matchAll(/#([a-zA-Z0-9_-]+)/g)) if (el.id !== m[1]) return false;
  for (const m of rest.matchAll(/\.([a-zA-Z0-9_-]+)/g)) if (!el.classList.contains(m[1])) return false;
  for (const m of rest.matchAll(/\[([^\]=*^$]+)(?:(\*?=)"([^"]*)")?\]/g)) {
    if (!el.hasAttribute(m[1])) return false;
    if (m[2] === '*=' && m[3] !== undefined && !String(el.getAttribute(m[1]) || '').includes(m[3])) return false;
    else if (m[2] === '=' && m[3] !== undefined && el.getAttribute(m[1]) !== m[3]) return false;
  }
  return true;
}

function matchSelector(el, selList) {
  return String(selList || '').split(',').some((raw) => {
    const parts = raw.trim().split(/\s+/).filter(Boolean);
    if (!parts.length || !matchCompound(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      while (cur && !matchCompound(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
      cur = cur.parentElement;
    }
    return true;
  });
}

function createVtabsTestEnv({
  sheetW = 1400, hostW = 560, dockW = 420, winW = 1440, withTopInsetCluster = false, lang = 'en',
} = {}) {
  const moInstances = new Set();
  const roInstances = new Set();
  const activeTimers = new Set();
  const storeMap = new Map();
  const winListeners = new Map();
  const docListeners = new Map();

  const trackedSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => { activeTimers.delete(id); fn(...args); }, ms);
    activeTimers.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    activeTimers.delete(id);
    clearTimeout(id);
  };

  const notifyAttrMutation = (target, attributeName) => {
    for (const obs of moInstances) {
      if (!obs.active) continue;
      for (const entry of obs.targets) {
        const hit = entry.target === target || (entry.opts.subtree && entry.target.contains(target));
        if (!hit || !entry.opts.attributes) continue;
        if (entry.opts.attributeFilter && !entry.opts.attributeFilter.includes(attributeName)) continue;
        obs.queue.push({ type: 'attributes', target, attributeName });
        break;
      }
    }
  };

  const notifyChildMutation = (target, addedNodes, removedNodes) => {
    for (const obs of moInstances) {
      if (!obs.active) continue;
      for (const entry of obs.targets) {
        const hit = entry.target === target || (entry.opts.subtree && entry.target.contains(target));
        if (!hit || !entry.opts.childList) continue;
        obs.queue.push({ type: 'childList', target, addedNodes, removedNodes });
        break;
      }
    }
  };

  class MockMutationObserver {
    constructor(cb) { this.cb = cb; this.targets = []; this.queue = []; this.active = false; }
    observe(target, opts = {}) { this.targets.push({ target, opts }); this.active = true; moInstances.add(this); }
    disconnect() { this.active = false; this.targets = []; this.queue = []; moInstances.delete(this); }
    takeRecords() { const out = this.queue.slice(); this.queue.length = 0; return out; }
  }

  class MockResizeObserver {
    constructor(cb) { this.cb = cb; this.targets = new Set(); this.active = false; }
    observe(target) { this.targets.add(target); this.active = true; roInstances.add(this); }
    unobserve(target) { this.targets.delete(target); }
    disconnect() { this.active = false; this.targets.clear(); roInstances.delete(this); }
  }

  class MockEvent {
    constructor(type, init = {}) {
      this.type = type;
      if (init && typeof init === 'object') Object.assign(this, init);
    }
  }

  const makeEl = (tag, doc) => {
    const attrs = new Map();
    const cssProps = new Map();
    const listeners = new Map();
    const style = {
      display: '', visibility: '', opacity: '', left: '', top: '', height: '',
      setProperty(k, v) { cssProps.set(String(k), String(v)); },
      getPropertyValue(k) { return cssProps.get(String(k)) || ''; },
      removeProperty(k) { const prev = cssProps.get(String(k)) || ''; cssProps.delete(String(k)); return prev; },
    };
    const el = {
      tagName: String(tag).toUpperCase(), nodeType: 1, ownerDocument: doc,
      parentElement: null, parentNode: null, children: [], hidden: false, disabled: false,
      type: '', _text: '', _boxWidth: 0, _boxHeight: 36, style,
      get childNodes() { return el.children; },
      get firstElementChild() { return el.children[0] || null; },
      get firstChild() { return el.children[0] || null; },
      get id() { return attrs.get('id') || ''; },
      set id(v) { const s = String(v ?? ''); if (s) attrs.set('id', s); else attrs.delete('id'); },
      get className() { return attrs.get('class') || ''; },
      set className(v) { const s = String(v ?? '').trim(); if (s) attrs.set('class', s); else attrs.delete('class'); },
      classList: {
        add(...cs) {
          const set = new Set((attrs.get('class') || '').split(/\s+/).filter(Boolean));
          for (const c of cs) if (c) set.add(String(c));
          attrs.set('class', [...set].join(' '));
        },
        remove(...cs) {
          const drop = new Set(cs.map(String));
          const next = (attrs.get('class') || '').split(/\s+/).filter((x) => x && !drop.has(x)).join(' ');
          if (next) attrs.set('class', next); else attrs.delete('class');
        },
        contains(c) { return (attrs.get('class') || '').split(/\s+/).includes(String(c)); },
      },
      get isConnected() {
        let p = el;
        while (p) { if (p === doc.documentElement) return true; p = p.parentElement; }
        return false;
      },
      get clientWidth() { return el._boxWidth; },
      getBoundingClientRect() {
        return { left: 0, top: 0, width: el._boxWidth, right: el._boxWidth, height: el._boxHeight, bottom: el._boxHeight };
      },
      get textContent() { return el.children.length ? el._text + el.children.map((c) => c.textContent).join('') : el._text; },
      set textContent(v) {
        el._text = String(v ?? '');
        for (const c of el.children) { c.parentElement = null; c.parentNode = null; }
        el.children.length = 0;
      },
      setAttribute(k, v) {
        const key = String(k);
        attrs.set(key, String(v));
        if (key === 'hidden') el.hidden = true;
        notifyAttrMutation(el, key);
      },
      getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
      hasAttribute(k) { return attrs.has(String(k)); },
      removeAttribute(k) {
        const key = String(k);
        attrs.delete(key);
        if (key === 'hidden') el.hidden = false;
        notifyAttrMutation(el, key);
      },
      getAttributeNames() { return Array.from(attrs.keys()); },
      contains(node) {
        let cur = node;
        while (cur) { if (cur === el) return true; cur = cur.parentNode || cur.parentElement; }
        return false;
      },
      appendChild(c) {
        if (c.parentElement) c.parentElement.removeChild(c);
        c.parentElement = el; c.parentNode = el; el.children.push(c);
        notifyChildMutation(el, [c], []);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentElement) c.parentElement.removeChild(c);
        c.parentElement = el; c.parentNode = el;
        const idx = ref ? el.children.indexOf(ref) : -1;
        if (idx >= 0) el.children.splice(idx, 0, c);
        else el.children.push(c);
        notifyChildMutation(el, [c], []);
        return c;
      },
      removeChild(c) {
        const idx = el.children.indexOf(c);
        if (idx >= 0) {
          el.children.splice(idx, 1);
          c.parentElement = null; c.parentNode = null;
          notifyChildMutation(el, [], [c]);
        }
        return c;
      },
      remove() { if (el.parentElement) el.parentElement.removeChild(el); },
      matches(sel) { return matchSelector(el, sel); },
      closest(sel) {
        let cur = el;
        while (cur) { if (matchSelector(cur, sel)) return cur; cur = cur.parentElement; }
        return null;
      },
      querySelector(sel) { return el.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => { for (const c of n.children) { if (matchSelector(c, sel)) out.push(c); walk(c); } };
        walk(el);
        return out;
      },
      addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
      removeEventListener(ev, fn) {
        const list = listeners.get(ev);
        const idx = list ? list.indexOf(fn) : -1;
        if (idx >= 0) list.splice(idx, 1);
      },
      dispatchEvent(ev) {
        const e = ev && typeof ev === 'object' ? ev : { type: String(ev || '') };
        if (!e.target) e.target = el;
        if (!e.preventDefault) e.preventDefault = () => {};
        if (!e.stopPropagation) e.stopPropagation = () => { e._stopped = true; };
        let cur = el;
        while (cur) {
          cur._dispatchSelf?.(e);
          if (!e.bubbles || e._stopped) break;
          cur = cur.parentElement;
        }
        if (e.bubbles && !e._stopped && cur === null) doc.dispatchEvent(e);
        return true;
      },
      _dispatchSelf(e) {
        for (const fn of [...(listeners.get(e.type) || [])]) fn(e);
      },
      click() { if (!el.disabled) el.dispatchEvent({ type: 'click', bubbles: true, target: el }); },
      setPointerCapture() {},
      releasePointerCapture() {},
    };
    return el;
  };

  const doc = {
    title: 'Antigravity', readyState: 'complete', hidden: false, head: null, body: null, documentElement: null,
    createElement(tag) { return makeEl(tag, doc); },
    createElementNS(_ns, tag) { return makeEl(tag, doc); },
    getElementById(id) { return doc.documentElement.querySelector(`#${id}`); },
    querySelector(sel) { return matchSelector(doc.documentElement, sel) ? doc.documentElement : doc.documentElement.querySelector(sel); },
    querySelectorAll(sel) {
      const out = [];
      if (matchSelector(doc.documentElement, sel)) out.push(doc.documentElement);
      return out.concat(doc.documentElement.querySelectorAll(sel));
    },
    addEventListener(ev, fn) { if (!docListeners.has(ev)) docListeners.set(ev, []); docListeners.get(ev).push(fn); },
    removeEventListener(ev, fn) {
      const list = docListeners.get(ev);
      const idx = list ? list.indexOf(fn) : -1;
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const e = ev && typeof ev === 'object' ? ev : { type: String(ev || '') };
      if (!e.preventDefault) e.preventDefault = () => {};
      if (!e.stopPropagation) e.stopPropagation = () => { e._stopped = true; };
      for (const fn of [...(docListeners.get(e.type) || [])]) fn(e);
      return true;
    },
  };

  doc.documentElement = makeEl('html', doc);
  doc.documentElement.setAttribute('data-ag-cs-style', '1');
  doc.documentElement.setAttribute('data-ag-cs-side-panel-vertical-tabs', 'on');
  doc.documentElement.setAttribute('data-ag-cs-lang', lang);
  doc.head = makeEl('head', doc);
  doc.body = makeEl('body', doc);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);

  const shell = makeEl('div', doc);
  shell.className = withTopInsetCluster ? 'agy-shell agy-inset-shell' : 'agy-shell';
  if (withTopInsetCluster) {
    const topBtn = makeEl('button', doc);
    topBtn.setAttribute('data-testid', 'toggle-aux-sidebar');
    shell.appendChild(topBtn);
  }

  const sheet = makeEl('div', doc);
  sheet.className = 'agy-sheet';
  sheet._boxWidth = sheetW;

  const auxSplit = makeEl('div', doc);
  auxSplit.setAttribute('data-testid', 'aux-pane-split');

  const host = makeEl('div', doc);
  host.className = 'side-panel-host';
  host._boxWidth = hostW;

  const strip = makeEl('div', doc);
  strip.setAttribute('data-side-panel-strip', 'true');
  const tabList = makeEl('div', doc);
  tabList.className = 'tab-list';

  const makeTab = (id, label, selected) => {
    const tab = makeEl('div', doc);
    tab.className = 'agy-aux-tab';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('data-tab-id', id);
    tab.setAttribute('aria-selected', selected ? 'true' : 'false');
    const icon = makeEl('svg', doc);
    const span = makeEl('span', doc);
    span.className = 'tab-title';
    span.textContent = label;
    const closeBtn = makeEl('button', doc);
    closeBtn.setAttribute('aria-label', 'Close tab');
    closeBtn.textContent = 'x';
    tab.appendChild(icon);
    tab.appendChild(span);
    tab.appendChild(closeBtn);
    return tab;
  };

  const tab1 = makeTab('doc-1', 'plan.md', true);
  const tab2 = makeTab('doc-2', 'spec.md', false);
  tabList.appendChild(tab1);
  tabList.appendChild(tab2);
  strip.appendChild(tabList);

  const body = makeEl('div', doc);
  body.setAttribute('data-side-panel-body', 'true');
  host.appendChild(strip);
  host.appendChild(body);
  auxSplit.appendChild(host);

  const pinnedDock = makeEl('div', doc);
  pinnedDock.setAttribute('data-testid', 'ag-prism-dock-host');
  pinnedDock.setAttribute('data-dock-layout', 'pinned');
  pinnedDock._boxWidth = dockW;

  sheet.appendChild(auxSplit);
  sheet.appendChild(pinnedDock);
  shell.appendChild(sheet);
  doc.body.appendChild(shell);

  const storage = {
    getItem(k) { return storeMap.has(k) ? storeMap.get(k) : null; },
    setItem(k, v) { storeMap.set(String(k), String(v)); },
    removeItem(k) { storeMap.delete(String(k)); },
    clear() { storeMap.clear(); },
  };

  const win = {
    document: doc, localStorage: storage, innerWidth: winW, navigator: { language: lang },
    location: { href: 'vscode-file://vscode-app/workbench.html', pathname: '/c/conv-1', search: '' },
    MutationObserver: MockMutationObserver, ResizeObserver: MockResizeObserver, Event: MockEvent,
    setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout,
    addEventListener(ev, fn) { if (!winListeners.has(ev)) winListeners.set(ev, []); winListeners.get(ev).push(fn); },
    removeEventListener(ev, fn) {
      const list = winListeners.get(ev);
      const idx = list ? list.indexOf(fn) : -1;
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(ev) {
      const e = ev && typeof ev === 'object' ? ev : { type: String(ev || '') };
      for (const fn of [...(winListeners.get(e.type) || [])]) fn(e);
      return true;
    },
  };
  win.window = win;
  win.self = win;
  win.top = win;

  const flushMutations = () => {
    for (const obs of [...moInstances]) {
      const recs = obs.takeRecords();
      if (recs.length) obs.cb(recs, obs);
    }
  };

  const emitResize = (entries) => {
    const normalized = entries.map(({ target, width }) => {
      target._boxWidth = width;
      return { target, contentRect: { width }, borderBoxSize: [{ inlineSize: width }] };
    });
    for (const obs of [...roInstances]) {
      const relevant = normalized.filter((e) => obs.targets.has(e.target));
      if (relevant.length) obs.cb(relevant, obs);
    }
  };

  const createVmContext = () => vm.createContext({
    window: win, self: win, top: win, document: doc, localStorage: storage,
    navigator: win.navigator, MutationObserver: MockMutationObserver, ResizeObserver: MockResizeObserver,
    Event: MockEvent, URLSearchParams, setTimeout: trackedSetTimeout, clearTimeout: trackedClearTimeout, console,
  });

  return {
    win, doc, storage, shell, sheet, auxSplit, host, strip, tabList, body, tab1, tab2,
    pinnedDock, moInstances, roInstances, activeTimers, makeEl, flushMutations, emitResize, createVmContext, MockEvent,
  };
}

test('Ch18 default off & triple-zero contract + vm runtime budget and sink hygiene', () => {
  assert.equal(shouldEnableSidePanelVtabs({ sidePanelVerticalTabs: 'off' }), false);
  assert.equal(shouldEnableSidePanelVtabs({}), false);
  assert.equal(shouldEnableSidePanelVtabs({ sidePanelVerticalTabs: 'on' }), true);
  assert.equal(shouldEnableSidePanelVtabs({ sidePanelVerticalTabs: true }), true);

  assert.equal(buildSidePanelVtabsChannel({ sidePanelVerticalTabs: 'off' }), '');
  assert.equal(buildSidePanelVtabsChannel({}), '');

  const customBuilders = createCh18Ch19ChannelBuilders({ rootDir: ROOT });
  assert.equal(customBuilders.buildSidePanelVtabsChannel({ sidePanelVerticalTabs: 'off' }), '');
  assert.equal(customBuilders.buildSidePanelVtabsChannel({}), '');

  const expr = buildSidePanelVtabsChannel({ sidePanelVerticalTabs: 'on' }, { noCache: true });
  assert.equal(typeof expr, 'string');
  assert.ok(expr.length > 0, 'enabled Ch18 expression must be non-empty');
  const exprBytes = Buffer.byteLength(expr, 'utf8');
  assert.ok(exprBytes <= CH18_BUDGET_BYTES, `Ch18 payload ${exprBytes} B exceeds ${CH18_BUDGET_BYTES} B budget`);
  assert.equal(/:has\(/.test(expr), false, 'Ch18 compiled payload must have 0 :has(');
  assert.equal(DOM_SINK_RE.test(expr), false, 'Ch18 compiled payload must have 0 innerHTML/outerHTML/insertAdjacentHTML');

  const env = createVtabsTestEnv();
  const ctx = env.createVmContext();
  const res = vm.runInContext(expr, ctx);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'mounted');
  assert.ok(ctx.window.__agPrismSidePanelVtabs, 'window.__agPrismSidePanelVtabs must be mounted');
  assert.equal(vm.runInContext('globalThis.__agPrismSidePanelVtabs', ctx), ctx.window.__agPrismSidePanelVtabs);
  assert.equal(ctx.window.__agPrismSidePanelVtabs.getState().mounted, true);

  const reused = vm.runInContext(expr, ctx);
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);

  vm.runInContext(SIDE_PANEL_VTABS_REMOVE_EXPRESSION, ctx);
});

test('Ch18 CSS hygiene, Law 6 custom-property declarations & .agy-sheet sibling yield rules', () => {
  const layoutPath = path.join(VENDOR_DIR, 'vtabs-layout.css');
  const themePath = path.join(VENDOR_DIR, 'vtabs-theme.css');
  assertFileHygiene([
    ...SIDE_PANEL_VTABS_JS_FILES.map((f) => path.join(VENDOR_DIR, f)),
    ...SIDE_PANEL_VTABS_CSS_FILES.map((f) => path.join(VENDOR_DIR, f)),
  ]);

  const layoutCss = fs.readFileSync(layoutPath, 'utf8');
  const themeCss = fs.readFileSync(themePath, 'utf8');
  assertCssHygiene(layoutCss, 'vtabs-layout.css');
  assertCssHygiene(themeCss, 'vtabs-theme.css');

  for (const [label, css] of [['vtabs-layout.css', layoutCss], ['vtabs-theme.css', themeCss]]) {
    const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const decls = [...noComments.matchAll(/(?:^|[{;}\s])(--[a-zA-Z0-9_-]+)\s*:/g)].map((m) => m[1]);
    assert.ok(decls.length > 0, `${label} should declare at least one CSS custom property`);
    for (const varName of decls) {
      assert.equal(varName.startsWith('--_'), false, `${label} must not declare --_* var: ${varName}`);
      assert.ok(varName.length > 4, `${label} must not declare <=4-char var: ${varName}`);
      assert.ok(varName.slice(2).length > 4, `${label} custom property name too short: ${varName}`);
    }
  }

  const layoutNoComments = layoutCss.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    /aux-pane-split["'\]]*\s*>\s*div:last-child/i.test(layoutNoComments),
    false,
    'vtabs-layout.css must never target [data-testid="aux-pane-split"] > div:last-child'
  );

  const yieldPrefix = 'html[data-ag-cs-style][data-ag-cs-side-panel-vertical-tabs="on"][data-ag-dock-sheet-yield="1"]';
  assert.ok(layoutNoComments.includes(yieldPrefix), 'vtabs-layout.css must contain .agy-sheet sibling yield rule');
  assert.match(
    layoutNoComments,
    /html\[data-ag-cs-style\]\[data-ag-cs-side-panel-vertical-tabs="on"\]\[data-ag-dock-sheet-yield="1"\]\s+\[data-ag-vtabs-host="1"\]\s*\{[^}]*min-width:\s*0\s*!important;[^}]*max-width:\s*100%\s*!important;[^}]*overflow:\s*hidden\s*!important;/
  );
});

test('Ch18 Grill-Me .agy-sheet pinned dock yield auto-collapse & lossless user state restore', () => {
  const env = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420, winW: 1440 });
  const ctl = vtabsApi.createSidePanelVerticalTabsController({
    win: env.win, doc: env.doc, storage: env.storage, cssText: '/* test */',
  });

  let st = ctl.sync({ sidePanelVerticalTabs: 'on' });
  assert.equal(st.active, true);
  assert.equal(st.mounted, true);
  assert.equal(st.collapsed, false);
  assert.equal(st.autoCollapsed, false);
  assert.equal(st.dockYieldAutoCollapsed, false);
  assert.equal(st.effectiveWidth, 180);
  assert.equal(env.host.style.getPropertyValue('--ag-vtabs-w'), '180px');

  st = ctl.setExpandedWidth(240);
  assert.equal(st.expandedWidth, 240);
  assert.equal(st.effectiveWidth, 240);
  assert.equal(st.userCollapsed, false);
  assert.equal(env.host.style.getPropertyValue('--ag-vtabs-w'), '240px');
  assert.equal(env.strip.style.getPropertyValue('--ag-vtabs-w'), '240px');

  // Pure .agy-sheet sibling squeeze (hostW still 560 >= 420, sheetW=1100 - dockW=420 < 880) via MO
  env.sheet._boxWidth = 1100;
  env.doc.documentElement.setAttribute('data-ag-dock-sheet-yield', '1');
  env.flushMutations();
  st = ctl.getState();
  assert.equal(st.autoCollapsed, true);
  assert.equal(st.dockYieldAutoCollapsed, true);
  assert.equal(st.collapsed, true);
  assert.equal(st.effectiveWidth, 42);
  assert.equal(st.expandedWidth, 240, 'userExpandedWidth must not be overwritten');
  assert.equal(st.userCollapsed, false, 'userCollapsed must not be overwritten');

  // Also verify squeezed hostW=360 + refresh()/sync() stay consistent
  env.emitResize([{ target: env.sheet, width: 1100 }, { target: env.host, width: 360 }]);
  st = ctl.getState();
  assert.equal(st.autoCollapsed, true);
  assert.equal(st.dockYieldAutoCollapsed, true);
  assert.equal(st.collapsed, true);
  assert.equal(st.effectiveWidth, 42);
  assert.equal(st.expandedWidth, 240, 'userExpandedWidth must not be overwritten');
  assert.equal(st.userCollapsed, false, 'userCollapsed must not be overwritten');
  assert.equal(env.host.style.getPropertyValue('--ag-vtabs-w'), '42px');
  assert.equal(env.strip.style.getPropertyValue('--ag-vtabs-w'), '42px');
  assert.equal(env.host.getAttribute('data-ag-vtabs-auto-collapsed'), '1');
  assert.equal(env.host.getAttribute('data-ag-vtabs-dock-yield'), '1');
  assert.equal(env.strip.getAttribute('data-ag-vtabs-auto-collapsed'), '1');
  assert.equal(env.strip.getAttribute('data-ag-vtabs-dock-yield'), '1');
  assert.equal(env.storage.getItem(vtabsApi.STORAGE_WIDTH_KEY), '240');

  st = ctl.refresh();
  assert.equal(st.autoCollapsed, true);
  assert.equal(st.dockYieldAutoCollapsed, true);
  assert.equal(st.effectiveWidth, 42);
  assert.equal(st.expandedWidth, 240);
  assert.equal(st.userCollapsed, false);
  st = ctl.sync({ sidePanelVerticalTabs: 'on' });
  assert.equal(st.autoCollapsed, true);
  assert.equal(st.dockYieldAutoCollapsed, true);
  assert.equal(st.effectiveWidth, 42);

  // Remove dock yield and restore wide layout -> lossless restore to 240px
  env.sheet._boxWidth = 1400;
  env.emitResize([{ target: env.sheet, width: 1400 }, { target: env.host, width: 560 }]);
  env.doc.documentElement.removeAttribute('data-ag-dock-sheet-yield');
  env.flushMutations();

  st = ctl.getState();
  assert.equal(st.autoCollapsed, false);
  assert.equal(st.dockYieldAutoCollapsed, false);
  assert.equal(st.collapsed, false);
  assert.equal(st.userCollapsed, false);
  assert.equal(st.effectiveWidth, 240);
  assert.equal(env.host.style.getPropertyValue('--ag-vtabs-w'), '240px');
  assert.equal(env.host.hasAttribute('data-ag-vtabs-auto-collapsed'), false);
  assert.equal(env.host.hasAttribute('data-ag-vtabs-dock-yield'), false);

  // When userCollapsed === true before dock yield, removing yield keeps userCollapsed === true (42px)
  st = ctl.setCollapsed(true);
  assert.equal(st.userCollapsed, true);
  assert.equal(st.collapsed, true);
  assert.equal(st.effectiveWidth, 42);

  env.sheet._boxWidth = 1100;
  env.emitResize([{ target: env.sheet, width: 1100 }, { target: env.host, width: 360 }]);
  env.doc.documentElement.setAttribute('data-ag-dock-sheet-yield', '1');
  env.flushMutations();
  st = ctl.getState();
  assert.equal(st.autoCollapsed, true);
  assert.equal(st.dockYieldAutoCollapsed, true);
  assert.equal(st.userCollapsed, true);
  assert.equal(st.effectiveWidth, 42);

  env.sheet._boxWidth = 1400;
  env.emitResize([{ target: env.sheet, width: 1400 }, { target: env.host, width: 560 }]);
  env.doc.documentElement.removeAttribute('data-ag-dock-sheet-yield');
  env.flushMutations();
  st = ctl.getState();
  assert.equal(st.autoCollapsed, false);
  assert.equal(st.dockYieldAutoCollapsed, false);
  assert.equal(st.userCollapsed, true);
  assert.equal(st.collapsed, true);
  assert.equal(st.effectiveWidth, 42);
  assert.equal(env.host.style.getPropertyValue('--ag-vtabs-w'), '42px');

  ctl.destroy();
});

test('Ch18 sash drag, snap-collapse, double-click reset, toggle button & auto-collapse guard', () => {
  const env = createVtabsTestEnv({ sheetW: 1600, hostW: 720, dockW: 420, winW: 1600 });
  const ctl = vtabsApi.createSidePanelVerticalTabsController({
    win: env.win, doc: env.doc, storage: env.storage, cssText: '/* test */',
  });
  ctl.sync({ sidePanelVerticalTabs: 'on' });

  // setExpandedWidth clamping (120..320) & NaN ignore
  assert.equal(ctl.setExpandedWidth(240).expandedWidth, 240);
  assert.equal(ctl.getState().effectiveWidth, 240);
  assert.equal(ctl.setExpandedWidth(60).expandedWidth, 120);
  assert.equal(ctl.getState().effectiveWidth, 120);
  assert.equal(ctl.setExpandedWidth(500).expandedWidth, 320);
  assert.equal(ctl.getState().effectiveWidth, 320);
  assert.equal(ctl.setExpandedWidth(Number.NaN).expandedWidth, 320);
  assert.equal(ctl.setExpandedWidth(180).expandedWidth, 180);

  // setCollapsed / toggleCollapsed / toggle button click
  const toggleBtn = env.doc.querySelector('.ag-cs-vtabs-toggle');
  assert.ok(toggleBtn, 'toggle button must be mounted');
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');

  let st = ctl.setCollapsed(true);
  assert.equal(st.collapsed, true);
  assert.equal(st.userCollapsed, true);
  assert.equal(st.effectiveWidth, 42);
  assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');

  st = ctl.setCollapsed(false);
  assert.equal(st.collapsed, false);
  assert.equal(st.userCollapsed, false);
  assert.equal(st.effectiveWidth, 180);

  toggleBtn.click();
  assert.equal(ctl.getState().collapsed, true);
  assert.equal(ctl.toggleCollapsed().collapsed, false);

  // Sash drag resize (180 -> 250)
  const sash = env.doc.querySelector('.ag-cs-vtabs-sash');
  assert.ok(sash, 'sash handle must be mounted');
  sash.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 500, pointerId: 1 });
  assert.equal(ctl.getState().dragging, true);
  assert.equal(env.host.getAttribute('data-ag-vtabs-dragging'), '1');

  env.win.dispatchEvent({ type: 'pointermove', clientX: 430, pointerId: 1, pointerType: 'mouse', buttons: 1 });
  assert.equal(ctl.getState().effectiveWidth, 250);
  env.win.dispatchEvent({ type: 'pointerup', clientX: 430, pointerId: 1 });
  assert.equal(ctl.getState().dragging, false);
  assert.equal(ctl.getState().expandedWidth, 250);
  assert.equal(env.host.hasAttribute('data-ag-vtabs-dragging'), false);
  assert.equal(env.storage.getItem(vtabsApi.STORAGE_WIDTH_KEY), '250');

  // Sash snap-collapse when dragged below 88px (250 + (430 - 610) = 70 < 88)
  sash.dispatchEvent({ type: 'pointerdown', button: 0, clientX: 430, pointerId: 2 });
  env.win.dispatchEvent({ type: 'pointermove', clientX: 610, pointerId: 2, pointerType: 'mouse', buttons: 1 });
  env.win.dispatchEvent({ type: 'pointerup', clientX: 610, pointerId: 2 });
  st = ctl.getState();
  assert.equal(st.userCollapsed, true);
  assert.equal(st.collapsed, true);
  assert.equal(st.effectiveWidth, 42);
  assert.equal(st.expandedWidth, 250, 'snap-collapse must preserve previous userExpandedWidth');

  // Sash double-click resets to 180px expanded
  sash.dispatchEvent({ type: 'dblclick' });
  st = ctl.getState();
  assert.equal(st.userCollapsed, false);
  assert.equal(st.collapsed, false);
  assert.equal(st.expandedWidth, 180);
  assert.equal(st.effectiveWidth, 180);
  assert.equal(env.host.style.getPropertyValue('--ag-vtabs-w'), '180px');

  // Blocked manual toggle while autoCollapsed === true
  env.emitResize([{ target: env.host, width: 380 }]);
  st = ctl.getState();
  assert.equal(st.autoCollapsed, true);
  assert.equal(st.collapsed, true);
  assert.equal(st.userCollapsed, false);
  assert.equal(toggleBtn.getAttribute('aria-disabled'), 'true');

  toggleBtn.click();
  assert.equal(ctl.getState().userCollapsed, false);
  assert.equal(ctl.getState().collapsed, true);
  assert.equal(ctl.toggleCollapsed().userCollapsed, false);
  assert.equal(ctl.setCollapsed(true).userCollapsed, false);
  assert.equal(ctl.setCollapsed(false).collapsed, true);

  ctl.destroy();
});

test('Ch18 9-locale i18n completeness, 0 CJK in non-CJK, 0 yue dict & 0 forbidden terms', () => {
  const { VTABS_I18N, normalizeLang } = vtabsApi;
  assert.deepEqual(Object.keys(VTABS_I18N).sort(), [...CANONICAL_9_LOCALES].sort());
  assert.equal(Object.prototype.hasOwnProperty.call(VTABS_I18N, 'yue'), false);
  assert.equal(normalizeLang('yue'), 'zh-CN');
  assert.equal(normalizeLang('yue-HK'), 'zh-CN');
  assert.equal(normalizeLang('zh-yue'), 'zh-CN');
  assert.equal(normalizeLang('cantonese'), 'zh-CN');
  assert.equal(normalizeLang('zh-HK'), 'zh-TW');
  assert.equal(normalizeLang('zh-CN'), 'zh-CN');
  assert.equal(normalizeLang('ja-JP'), 'ja');
  assert.equal(normalizeLang('ko-KR'), 'ko');
  assert.equal(normalizeLang('tr-TR'), 'tr');
  assert.equal(normalizeLang('auto'), '');

  for (const locale of CANONICAL_9_LOCALES) {
    const pack = VTABS_I18N[locale];
    assert.ok(pack && typeof pack === 'object', `missing pack for ${locale}`);
    assert.equal(typeof pack.collapse, 'string');
    assert.equal(typeof pack.expand, 'string');
    assert.ok(pack.collapse.trim().length > 0, `${locale}.collapse must be non-empty`);
    assert.ok(pack.expand.trim().length > 0, `${locale}.expand must be non-empty`);
    assert.notEqual(pack.collapse, pack.expand, `${locale} collapse/expand labels must differ`);
    assert.equal(BANNED_TERM_RE.test(`${pack.collapse} ${pack.expand}`), false, `${locale} has banned term`);
    if (NON_CJK_LOCALES.includes(locale)) {
      assert.equal(CJK_RE.test(pack.collapse), false, `${locale}.collapse must have 0 CJK chars`);
      assert.equal(CJK_RE.test(pack.expand), false, `${locale}.expand must have 0 CJK chars`);
    }
  }

  for (const name of [...SIDE_PANEL_VTABS_JS_FILES, ...SIDE_PANEL_VTABS_CSS_FILES]) {
    const content = fs.readFileSync(path.join(VENDOR_DIR, name), 'utf8');
    assert.equal(BANNED_TERM_RE.test(content), false, `${name} must not contain forbidden terms`);
  }
});

test('Ch18 100% zero-residue teardown via SIDE_PANEL_VTABS_REMOVE_EXPRESSION & destroy()', () => {
  const env = createVtabsTestEnv({
    sheetW: 1100, hostW: 360, dockW: 420, winW: 1440, withTopInsetCluster: true,
  });
  env.doc.documentElement.setAttribute('data-ag-dock-sheet-yield', '1');

  const expr = buildSidePanelVtabsChannel({ sidePanelVerticalTabs: 'on' }, { noCache: true });
  const ctx = env.createVmContext();
  const mounted = vm.runInContext(expr, ctx);
  assert.equal(mounted.ok, true);
  assert.equal(mounted.status, 'mounted');

  // Pre-teardown sanity: verify style, owned chrome, ordinal chips, attrs, and inline vars exist
  assert.ok(env.doc.getElementById('ag-prism-side-panel-vtabs-css'), 'style tag must exist before teardown');
  assert.ok(env.doc.querySelector('.ag-cs-vtabs-head'), 'head chrome must exist before teardown');
  assert.ok(env.doc.querySelector('.ag-cs-vtabs-toggle'), 'toggle chrome must exist before teardown');
  assert.ok(env.doc.querySelector('.ag-cs-vtabs-sash'), 'sash chrome must exist before teardown');
  assert.ok(env.doc.querySelector('.ag-cs-vtabs-glide-bar'), 'glide bar must exist before teardown');
  assert.equal(env.doc.querySelectorAll('.ag-cs-vtabs-ord').length, 2, '2 doc tabs must have ordinal chips');
  assert.equal(env.host.getAttribute('data-ag-vtabs-host'), '1');
  assert.equal(env.host.getAttribute('data-ag-vtabs-dock-yield'), '1');
  assert.ok(env.host.style.getPropertyValue('--ag-vtabs-w'), '--ag-vtabs-w must exist before teardown');
  assert.ok(env.strip.style.getPropertyValue('--ag-vtabs-top-inset'), '--ag-vtabs-top-inset must exist before teardown');
  assert.equal(env.tab1.getAttribute('data-ag-vtabs-title'), '1');
  assert.equal(env.tab1.getAttribute('title'), 'plan.md');

  // Execute remove expression
  const removed = vm.runInContext(SIDE_PANEL_VTABS_REMOVE_EXPRESSION, ctx);
  assert.deepEqual({ ...removed }, { ok: true, status: 'off' });

  assert.equal(env.doc.getElementById('ag-prism-side-panel-vtabs-css'), null);
  assert.equal(
    env.doc.querySelectorAll(
      '.ag-cs-vtabs-head, .ag-cs-vtabs-toggle, .ag-cs-vtabs-sash, .ag-cs-vtabs-glide-bar, .ag-cs-vtabs-ord, [data-ag-owned="1"]'
    ).length,
    0
  );
  assert.equal(env.doc.documentElement.hasAttribute('data-ag-cs-side-panel-vertical-tabs'), false);
  assert.equal(env.tab1.hasAttribute('title'), false);
  assert.equal(ctx.window.__agPrismSidePanelVtabs, undefined);
  assert.equal(vm.runInContext('globalThis.__agPrismSidePanelVtabs', ctx), undefined);
  assert.equal(ctx.window.__agPrismSidePanelVtabsCss, undefined);
  assert.equal(vm.runInContext('globalThis.__agPrismSidePanelVtabsCss', ctx), undefined);

  for (const node of env.doc.querySelectorAll('*')) {
    for (const attr of node.getAttributeNames()) {
      assert.equal(attr.startsWith('data-ag-vtabs-'), false, `residual vtabs attr ${attr} on <${node.tagName}>`);
    }
    assert.equal(node.style.getPropertyValue('--ag-vtabs-w'), '', `residual --ag-vtabs-w on <${node.tagName}>`);
    assert.equal(node.style.getPropertyValue('--ag-vtabs-top-inset'), '', `residual --ag-vtabs-top-inset on <${node.tagName}>`);
  }
  assert.equal(env.moInstances.size, 0, 'all MutationObservers must be disconnected');
  assert.equal(env.roInstances.size, 0, 'all ResizeObservers must be disconnected');

  // Direct controller.destroy() cleanup & inertness after destroy
  const env2 = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420 });
  const ctl2 = vtabsApi.createSidePanelVerticalTabsController({
    win: env2.win, doc: env2.doc, storage: env2.storage, cssText: '/* direct */',
  });
  assert.equal(ctl2.sync({ sidePanelVerticalTabs: 'on' }).mounted, true);
  ctl2.destroy();
  assert.equal(ctl2.getState().mounted, false);
  assert.equal(ctl2.getState().active, false);
  assert.equal(ctl2.sync({ sidePanelVerticalTabs: 'on' }).mounted, false);
  assert.equal(env2.doc.getElementById('ag-prism-side-panel-vtabs-css'), null);
  assert.equal(env2.moInstances.size, 0);
  assert.equal(env2.roInstances.size, 0);
});

test('Ch18 vtabs-fiber enforces read-only peek(), zero Redux subscribe, extractUnsubFn===null circuit breaker, rAF throttling & host-selectors.cjs registration', () => {
  const fiberSrc = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-fiber.js'), 'utf8');
  assert.equal(/agentMgr\s*\.\s*subscribe/.test(fiberSrc), false, 'vtabs-fiber.js must NEVER invoke host agentMgr.subscribe()');
  assert.equal(
    /(?:reduxStore|targetStore)\s*\.\s*subscribe/.test(fiberSrc),
    false,
    'vtabs-fiber.js must NEVER invoke host reduxStore.subscribe() / targetStore.subscribe()'
  );
  assert.equal(/\.\s*subscribe\s*\(/.test(fiberSrc), false, 'vtabs-fiber.js must NEVER call .subscribe() on any host store or manager');

  const hostSelectors = require(path.join(ROOT, 'src', 'compat', 'host-selectors.cjs'));
  assert.equal(hostSelectors.HOST_SELECTOR_CONTRACTS.length, 13);
  for (const k of ['sidePanelBody', 'sidePanelStrip', 'sidePanelMobileLayout', 'auxDrawerPopup', 'auxDrawerBackdrop', 'sideQuestionConversation', 'statusLoadingSpinner', 'inputCancelButton']) {
    assert.equal(typeof hostSelectors.HOST_INTERACTION_SELECTORS[k], 'string', `HOST_INTERACTION_SELECTORS.${k} must exist`);
  }

  const initFiber = require(path.join(VENDOR_DIR, 'vtabs-fiber.js'));
  const ns = {
    REDUX_MISS_COOLDOWN_MS: 2500,
    safe: (fn) => { try { return fn(); } catch { return undefined; } },
    isFn: (v) => typeof v === 'function',
    ga: (el, k) => el?.getAttribute?.(k) ?? null,
    qs: (r, s) => r?.querySelector?.(s) || null,
    qa: (r, s) => r?.querySelectorAll?.(s) || [],
    isTreeVisible: () => true,
    isOwnNode: () => false,
    getTabId: () => '',
  };
  initFiber(ns);

  // 1) agentMgr without subscribe() still passes isAgentStateMgr; detectBtwRunning reads peek() only
  let subscribeCalled = 0;
  let onDidChangeCalls = 0;
  const prov = {
    getState: () => ({ status: 2 }),
    onDidChange: () => { onDidChangeCalls += 1; return { notUnsub: true }; }, // invalid unsub -> trips circuit breaker
  };
  const agentMgr = {
    getAgentStates: () => ({}),
    peek: (id) => (id === 'sq-1' ? prov : null),
    subscribe: () => { subscribeCalled += 1; return () => {}; },
  };
  assert.equal(ns.isAgentStateMgr({ getAgentStates: () => ({}), peek: () => null }), true);
  assert.deepEqual(ns.detectBtwRunning(null, null, null, false, null, null, agentMgr, 'sq-1', null), { running: true, scope: 'tab' });

  // 2) Zero reduxStore.subscribe() calls & extractUnsubFn === null hard circuit breaker on onDidChange
  let reduxSubCalls = 0;
  let syncCount = 0;
  const rafQueue = [];
  const win = {
    requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    cancelAnimationFrame: () => {},
    setTimeout: (cb) => { rafQueue.push(cb); return rafQueue.length; },
    clearTimeout: () => {},
  };
  const curSnap = { sidePanelV2: { a: 1 }, sidePanel: null, sideQuestion: null, multiConvoLayout: null };
  const reduxStore = {
    getState: () => curSnap,
    subscribe: () => {
      reduxSubCalls += 1;
      return () => {};
    },
  };
  const mgr = ns.createHostSubscriptionManager({
    doc: { defaultView: win },
    win,
    isActive: () => true,
    getBoundStrip: () => ({}),
    scheduleSync: () => { syncCount += 1; },
  });
  const sqSet = new Set(['sq-1']);
  for (let i = 0; i < 4; i++) mgr.syncBtwLiveSubscriptions(agentMgr, reduxStore, curSnap, sqSet);
  assert.equal(subscribeCalled, 0, 'Must perform 0 agentMgr.subscribe() calls');
  assert.equal(reduxSubCalls, 0, 'Must perform 0 reduxStore.subscribe() calls');
  assert.equal(onDidChangeCalls, 1, 'Invalid onDidChange unsub must trip circuit breaker after 1st attempt');
  assert.deepEqual(mgr.isSubscriptionCircuitBroken(), { agentDidChangeUnsupported: true, reduxSubUnsupported: false });

  // 3) After invalidate() with valid prov.onDidChange unsub, burst notifications coalesce via rAF throttle
  mgr.invalidate();
  assert.deepEqual(mgr.isSubscriptionCircuitBroken(), { agentDidChangeUnsupported: false, reduxSubUnsupported: false });
  let didChangeCb = null;
  let unsubCalled = 0;
  const validProv = {
    getState: () => ({ status: 2 }),
    onDidChange: (cb) => {
      didChangeCb = cb;
      return () => { unsubCalled += 1; };
    },
  };
  const validAgentMgr = {
    getAgentStates: () => ({}),
    peek: (id) => (id === 'sq-1' ? validProv : null),
    subscribe: () => { subscribeCalled += 1; return () => {}; },
  };
  mgr.syncBtwLiveSubscriptions(validAgentMgr, reduxStore, curSnap, sqSet);
  assert.equal(subscribeCalled, 0, 'Must perform 0 agentMgr.subscribe() calls');
  assert.equal(reduxSubCalls, 0, 'Must perform 0 reduxStore.subscribe() calls even with active BTW tab');
  assert.equal(mgr.hasActiveSubscriptions(), true);
  assert.equal(typeof didChangeCb, 'function', 'Valid prov.onDidChange must register callback');
  for (let i = 0; i < 15; i++) didChangeCb();
  assert.equal(syncCount, 0, 'Burst prov.onDidChange notifications must coalesce until rAF/timer flushes');
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(syncCount, 1, 'Coalesced burst must trigger only 1 scheduleSync');
  mgr.teardownAll();
  assert.equal(unsubCalled, 1, 'teardownAll must invoke provider unsubscribe');
  assert.equal(mgr.hasActiveSubscriptions(), false);
});

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, timeoutMs = 1500, stepMs = 15) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleepMs(stepMs);
  }
  return Boolean(pred());
}
const normCssText = (s) => String(s || '').replace(/\s+/g, ' ').trim();
function parseCssRuleList(cssText) {
  const noComments = String(cssText || '').replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const m of noComments.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    const prelude = normCssText(m[1]);
    const body = normCssText(m[2]);
    const selectors = prelude.split(',').map((s) => s.trim()).filter(Boolean);
    out.push({ prelude, selectors, body });
  }
  return out;
}

test('Ch18 Item 1 — Collapsed pinned tabs: all DOM/9-locale patterns, pure vs mixed wrappers, monogram fallback, SVG close guard & 3-theme corner pip CSSOM', async () => {
  const env = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420, lang: 'en' });
  const { doc, makeEl, tabList } = env;
  const mkSvg = (cls = '', attrs = {}) => {
    const s = makeEl('svg', doc);
    if (cls) s.className = cls;
    for (const [k, v] of Object.entries(attrs)) s.setAttribute(k, v);
    return s;
  };
  const mkBtn = (attrs = {}, svgCls = '') => {
    const b = makeEl('button', doc);
    b.type = 'button';
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'text') b.textContent = v;
      else b.setAttribute(k, v);
    }
    if (svgCls) b.appendChild(mkSvg(svgCls));
    return b;
  };
  const mkSpan = (text, cls = '') => {
    const sp = makeEl('span', doc);
    if (cls) sp.className = cls;
    sp.textContent = text;
    return sp;
  };

  while (tabList.children.length) tabList.removeChild(tabList.children[0]);

  // (a) Direct Unpin button
  const tabDirect = makeEl('div', doc);
  tabDirect.className = 'agy-aux-tab';
  tabDirect.setAttribute('aria-selected', 'true');
  const directTrig = mkBtn({ 'data-tab-id': 'pin-direct', 'aria-selected': 'true' });
  directTrig.appendChild(mkSvg('lucide-file-text'));
  directTrig.appendChild(mkSpan('Artifact: pin-spec.md'));
  const directUnpin = mkBtn({ 'aria-label': 'Unpin tab' }, 'lucide-pin');
  tabDirect.appendChild(directTrig);
  tabDirect.appendChild(directUnpin);
  tabList.appendChild(tabDirect);

  // (b1) Pure action wrapper around Turkish "Sabitlemeyi kaldır" + (b2) mixed wrapper containing label + aux btn
  const tabPureWrap = makeEl('div', doc);
  tabPureWrap.className = 'agy-aux-tab';
  tabPureWrap.setAttribute('aria-selected', 'false');
  const pureTrig = mkBtn({ 'data-tab-id': 'pin-tr' });
  pureTrig.appendChild(mkSvg('lucide-terminal'));
  pureTrig.appendChild(mkSpan('Terminal: vitest'));
  const pureOuter = makeEl('div', doc);
  pureOuter.className = 'shrink-0 pin-wrap';
  const pureInner = makeEl('span', doc);
  pureInner.className = 'inner-pin';
  const trUnpin = mkBtn({ 'aria-label': 'Sabitlemeyi kaldır' }, 'lucide-pin-off');
  pureInner.appendChild(trUnpin);
  pureOuter.appendChild(pureInner);
  tabPureWrap.appendChild(pureTrig);
  tabPureWrap.appendChild(pureOuter);
  tabList.appendChild(tabPureWrap);

  const tabMixed = makeEl('div', doc);
  tabMixed.className = 'agy-aux-tab';
  tabMixed.setAttribute('aria-selected', 'false');
  const mixedRow = makeEl('div', doc);
  mixedRow.className = 'mixed-row';
  const mixedTrig = mkBtn({ 'data-tab-id': 'mixed-1' });
  mixedTrig.appendChild(mkSvg('lucide-file'));
  mixedTrig.appendChild(mkSpan('Mixed Wrapper'));
  const mixedAux = mkBtn({ 'aria-label': 'More actions' }, 'lucide-more-horizontal');
  const mixedClose = mkBtn({ 'aria-label': 'Close Tab' }, 'lucide-x');
  mixedRow.appendChild(mixedTrig);
  mixedRow.appendChild(mixedAux);
  mixedRow.appendChild(mixedClose);
  tabMixed.appendChild(mixedRow);
  tabList.appendChild(tabMixed);

  // (c) Before-trigger pin + close dual buttons (pin MUST NOT get data-ag-vtabs-close="1")
  const tabDual = makeEl('div', doc);
  tabDual.className = 'agy-aux-tab';
  tabDual.setAttribute('aria-selected', 'false');
  const dualPin = mkBtn({ 'aria-label': '取消固定标签页' }, 'lucide-pin');
  const dualTrig = mkBtn({ 'data-tab-id': 'dual-pin' });
  dualTrig.appendChild(mkSvg('lucide-git-diff'));
  dualTrig.appendChild(mkSpan('Diff: app.ts'));
  const dualClose = mkBtn({ 'aria-label': 'Close Tab' }, 'lucide-x');
  tabDual.appendChild(dualPin);
  tabDual.appendChild(dualTrig);
  tabDual.appendChild(dualClose);
  tabList.appendChild(tabDual);

  // (d) Inner <svg class="lucide-pin"> hint ONLY (icon button missing aria-label must NOT be hijacked as close button!)
  const tabSvgHint = makeEl('div', doc);
  tabSvgHint.className = 'agy-aux-tab';
  tabSvgHint.setAttribute('aria-selected', 'false');
  const svgHintTrig = mkBtn({ 'data-tab-id': 'svg-hint-only' });
  svgHintTrig.appendChild(mkSvg('lucide-file'));
  svgHintTrig.appendChild(mkSpan('Icon Hint Tab'));
  const svgHintPin = mkBtn({}, 'lucide-pin');
  tabSvgHint.appendChild(svgHintTrig);
  tabSvgHint.appendChild(svgHintPin);
  tabList.appendChild(tabSvgHint);

  // (e) VS Code sticky/tab-actions/codicon-pinned
  const tabSticky = makeEl('div', doc);
  tabSticky.className = 'tab sticky sticky-compact';
  tabSticky.setAttribute('role', 'tab');
  tabSticky.setAttribute('data-tab-id', 'sticky-1');
  tabSticky.setAttribute('aria-selected', 'false');
  tabSticky.appendChild(mkSvg('file-icon'));
  tabSticky.appendChild(mkSpan('Sticky Tab', 'label-name'));
  const stickyActions = makeEl('div', doc);
  stickyActions.className = 'tab-actions';
  stickyActions.appendChild(mkBtn({ class: 'codicon codicon-pinned', 'aria-label': 'Pinned' }, 'codicon-pinned-svg'));
  tabSticky.appendChild(stickyActions);
  tabList.appendChild(tabSticky);

  // (f) False-positive guards: hover-only Pin tab in .agy-hover-actions + explicit aria-pressed="false"
  const tabHoverFp = makeEl('div', doc);
  tabHoverFp.className = 'agy-aux-tab';
  tabHoverFp.setAttribute('aria-selected', 'false');
  const fpTrig1 = mkBtn({ 'data-tab-id': 'fp-hover' });
  fpTrig1.appendChild(mkSvg('lucide-file'));
  fpTrig1.appendChild(mkSpan('Hover Pin FP'));
  const fpHoverWrap = makeEl('div', doc);
  fpHoverWrap.className = 'agy-hover-actions';
  fpHoverWrap.appendChild(mkBtn({ 'aria-label': 'Pin tab' }, 'lucide-pin'));
  fpHoverWrap.appendChild(mkBtn({ 'aria-label': 'Close Tab' }, 'lucide-x'));
  tabHoverFp.appendChild(fpTrig1);
  tabHoverFp.appendChild(fpHoverWrap);
  tabList.appendChild(tabHoverFp);

  const tabUnpressedFp = makeEl('div', doc);
  tabUnpressedFp.className = 'agy-aux-tab';
  tabUnpressedFp.setAttribute('aria-selected', 'false');
  const fpTrig2 = mkBtn({ 'data-tab-id': 'fp-unpressed' });
  fpTrig2.appendChild(mkSvg('lucide-file'));
  fpTrig2.appendChild(mkSpan('Explicit Unpressed'));
  const fpUnpressedBtn = mkBtn({ 'aria-label': 'Pin tab', 'aria-pressed': 'false' }, 'lucide-pin');
  tabUnpressedFp.appendChild(fpTrig2);
  tabUnpressedFp.appendChild(fpUnpressedBtn);
  tabList.appendChild(tabUnpressedFp);

  // (g) Icon-less pinned tab -> data-ag-vtabs-no-icon="1", zero icon-hijack on pin svg, no "Unpin Terminal" pollution in title/cat
  const tabNoIcon = makeEl('div', doc);
  tabNoIcon.className = 'agy-aux-tab';
  tabNoIcon.setAttribute('aria-selected', 'false');
  const noIconTrig = mkBtn({ 'data-tab-id': 'noicon-pin' });
  noIconTrig.appendChild(mkSpan('Notes Overview'));
  const noIconPin = mkBtn({ 'aria-label': 'Unpin Terminal', title: 'Unpin Terminal' }, 'lucide-pin icon-terminal');
  tabNoIcon.appendChild(noIconTrig);
  tabNoIcon.appendChild(noIconPin);
  tabList.appendChild(tabNoIcon);

  // (h) All remaining canonical 9-locale unpin strings + reactive MO data-pinned / aria-pressed
  for (const [idx, lbl] of ['取消置頂分頁', '固定解除', '고정 해제', 'Desfijar pestaña', 'Désépingler l’onglet', 'Tab lösen'].entries()) {
    const t = makeEl('div', doc);
    t.className = 'agy-aux-tab';
    t.setAttribute('aria-selected', 'false');
    const trig = mkBtn({ 'data-tab-id': `loc-${idx}` });
    trig.appendChild(mkSvg('lucide-file'));
    trig.appendChild(mkSpan(`Loc ${idx}`));
    t.appendChild(trig);
    t.appendChild(mkBtn({ 'aria-label': lbl }, 'lucide-pin'));
    tabList.appendChild(t);
  }

  const tabMoPin = makeEl('div', doc);
  tabMoPin.className = 'agy-aux-tab';
  tabMoPin.setAttribute('aria-selected', 'false');
  const moTrig = mkBtn({ 'data-tab-id': 'mo-pin-tab' });
  moTrig.appendChild(mkSvg('lucide-file'));
  moTrig.appendChild(mkSpan('Dynamic Pin Tab'));
  tabMoPin.appendChild(moTrig);
  tabList.appendChild(tabMoPin);

  const ctl = vtabsApi.createSidePanelVerticalTabsController({ win: env.win, doc, storage: env.storage, cssText: '/* test */' });
  ctl.sync({ sidePanelVerticalTabs: 'on' });

  // Direct + Turkish wrapper + mixed + dual + svg-hint + sticky + false-positive + iconless assertions
  assert.equal(tabDirect.getAttribute('data-ag-vtabs-pinned'), '1');
  assert.equal(directUnpin.getAttribute('data-ag-vtabs-action'), '1');
  assert.equal(directUnpin.hasAttribute('data-ag-vtabs-close'), false);

  assert.equal(tabPureWrap.getAttribute('data-ag-vtabs-pinned'), '1', 'Turkish Sabitlemeyi kaldır must stamp pinned');
  assert.equal(trUnpin.getAttribute('data-ag-vtabs-action'), '1');
  assert.equal(pureInner.getAttribute('data-ag-vtabs-action'), '1');
  assert.equal(pureOuter.getAttribute('data-ag-vtabs-action'), '1');

  assert.equal(mixedRow.hasAttribute('data-ag-vtabs-action'), false, 'Mixed wrapper containing label MUST NOT get action attr');
  assert.equal(mixedAux.getAttribute('data-ag-vtabs-action'), '1');
  assert.equal(mixedClose.getAttribute('data-ag-vtabs-close'), '1');

  assert.equal(tabDual.getAttribute('data-ag-vtabs-pinned'), '1');
  assert.equal(dualPin.getAttribute('data-ag-vtabs-action'), '1');
  assert.equal(dualPin.hasAttribute('data-ag-vtabs-close'), false, 'Dual-button pin must NEVER get data-ag-vtabs-close');
  assert.equal(dualClose.getAttribute('data-ag-vtabs-close'), '1');

  assert.equal(svgHintPin.hasAttribute('data-ag-vtabs-close'), false, 'Button whose inner <svg> is lucide-pin MUST NOT be hijacked as close');
  assert.equal(svgHintPin.getAttribute('data-ag-vtabs-action'), '1');

  assert.equal(tabSticky.getAttribute('data-ag-vtabs-pinned'), '1');
  assert.equal(tabHoverFp.hasAttribute('data-ag-vtabs-pinned'), false, 'Hover-only Pin tab in .agy-hover-actions must NOT mark pinned');
  assert.equal(tabUnpressedFp.hasAttribute('data-ag-vtabs-pinned'), false, 'aria-pressed="false" Pin tab must NOT mark pinned');

  assert.equal(tabNoIcon.getAttribute('data-ag-vtabs-pinned'), '1');
  assert.equal(tabNoIcon.getAttribute('data-ag-vtabs-no-icon'), '1', 'Icon-less pinned tab must fall back to monogram');
  assert.equal(noIconPin.hasAttribute('data-ag-vtabs-icon'), false);
  assert.equal(tabNoIcon.getAttribute('title'), 'Notes Overview', 'Unpin button label must not leak into monogram title');
  assert.notEqual(tabNoIcon.getAttribute('data-ag-vtabs-cat'), 'term', 'Unpin Terminal icon must not hijack category');

  // Verify MO reactivity on data-pinned / aria-pressed & all 9-locale pinned tabs
  const localePinnedTabs = [...tabList.children].filter((t) => t.querySelector('[data-tab-id]')?.getAttribute('data-tab-id')?.startsWith('loc-'));
  assert.equal(localePinnedTabs.length, 6, 'all 6 additional locale unpin tabs must exist');
  for (const t of localePinnedTabs) assert.equal(t.getAttribute('data-ag-vtabs-pinned'), '1', 'Every canonical locale unpin pattern must mark pinned');

  assert.equal(tabMoPin.hasAttribute('data-ag-vtabs-pinned'), false);
  tabMoPin.setAttribute('data-pinned', 'true');
  env.flushMutations();
  await sleepMs(15);
  assert.equal(tabMoPin.getAttribute('data-ag-vtabs-pinned'), '1', 'MAIN_MO_ATTRS data-pinned mutation must sync pinned state');

  tabMoPin.removeAttribute('data-pinned');
  env.flushMutations();
  await sleepMs(15);
  assert.equal(tabMoPin.hasAttribute('data-ag-vtabs-pinned'), false);

  moTrig.setAttribute('aria-pressed', 'true');
  env.flushMutations();
  await sleepMs(15);
  assert.equal(tabMoPin.getAttribute('data-ag-vtabs-pinned'), '1', 'MAIN_MO_ATTRS aria-pressed mutation must sync pinned state');

  // Expanded mode preserves native pin/unpin clickability
  let unpinClicks = 0;
  directUnpin.addEventListener('click', () => { unpinClicks += 1; });
  ctl.setCollapsed(false);
  directUnpin.click();
  assert.equal(unpinClicks, 1, 'Expanded mode native Unpin button must stay clickable');

  // CSSOM checks: collapsed action hiding + Dark/Light/Mono 6x6 corner pinned pip
  const layoutCss = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-layout.css'), 'utf8');
  const themeCss = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-theme.css'), 'utf8');
  const themeRules = parseCssRuleList(themeCss);
  const collapsedActionHideRule = themeRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-collapsed="1"]:not([data-ag-vtabs-hover-expanded="1"])') &&
    r.prelude.includes('[data-ag-vtabs-action="1"]') &&
    r.body.includes('display: none !important')
  );
  assert.ok(collapsedActionHideRule, 'vtabs-theme.css must hide [data-ag-vtabs-action="1"] and .tab-actions/.agy-hover-actions in collapsed mode');

  const pipDarkRule = themeRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-tab="1"][data-ag-vtabs-pinned="1"]') &&
    !r.prelude.includes('[data-ag-cs-theme="light"]') &&
    !r.prelude.includes('[data-ag-cs-accent="mono"]') &&
    r.body.includes('background-size: 6px 6px !important') &&
    r.body.includes('linear-gradient(135deg, transparent 50%')
  );
  assert.ok(pipDarkRule, 'Dark theme must style 6x6px corner pinned pip');

  const pipLightRule = themeRules.find((r) =>
    r.prelude.includes('[data-ag-cs-theme="light"]') &&
    r.prelude.includes('[data-ag-vtabs-tab="1"][data-ag-vtabs-pinned="1"]') &&
    r.body.includes('linear-gradient(135deg, transparent 50%')
  );
  assert.ok(pipLightRule && pipLightRule.prelude.includes('.theme-light'), 'Light theme (.theme-light & [data-ag-cs-theme="light"]) must style corner pinned pip');

  const pipMonoRule = themeRules.find((r) =>
    r.prelude.includes('[data-ag-cs-accent="mono"]') &&
    r.prelude.includes('[data-ag-vtabs-tab="1"][data-ag-vtabs-pinned="1"]') &&
    r.body.includes('linear-gradient(135deg, transparent 50%')
  );
  assert.ok(pipMonoRule, 'Mono accent must style corner pinned pip');
  assert.equal(/:has\(/.test(layoutCss + themeCss), false);

  ctl.destroy();
  assert.equal(env.activeTimers.size, 0);
});

test('Ch18 Item 2 — Independent Hover Auto-Expand toggle button (.ag-cs-vtabs-hover-btn), default OFF, 9-locale i18n, storage persistence & cross-window sync', () => {
  const { VTABS_I18N, STORAGE_HOVER_EXPAND_KEY } = vtabsApi;
  assert.equal(STORAGE_HOVER_EXPAND_KEY, 'ag-prism:side-panel-vtabs-hover-expand');

  for (const locale of CANONICAL_9_LOCALES) {
    const pack = VTABS_I18N[locale];
    assert.equal(typeof pack.hoverExpandOn, 'string');
    assert.equal(typeof pack.hoverExpandOff, 'string');
    assert.ok(pack.hoverExpandOn.trim().length > 0, `${locale}.hoverExpandOn must be non-empty`);
    assert.ok(pack.hoverExpandOff.trim().length > 0, `${locale}.hoverExpandOff must be non-empty`);
    assert.notEqual(pack.hoverExpandOn, pack.hoverExpandOff, `${locale} hoverExpandOn/Off must differ`);
    assert.equal(BANNED_TERM_RE.test(`${pack.hoverExpandOn} ${pack.hoverExpandOff}`), false);
    if (NON_CJK_LOCALES.includes(locale)) {
      assert.equal(CJK_RE.test(pack.hoverExpandOn), false, `${locale}.hoverExpandOn must have 0 CJK chars`);
      assert.equal(CJK_RE.test(pack.hoverExpandOff), false, `${locale}.hoverExpandOff must have 0 CJK chars`);
    }
  }

  const layoutRules = parseCssRuleList(fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-layout.css'), 'utf8'));
  const themeRules = parseCssRuleList(fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-theme.css'), 'utf8'));
  const headRowRule = layoutRules.find((r) => r.prelude.endsWith('.ag-cs-vtabs-head') && r.body.includes('flex-direction: row !important'));
  const headColRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-collapsed="1"]:not([data-ag-vtabs-hover-expanded="1"]) .ag-cs-vtabs-head') &&
    r.body.includes('flex-direction: column !important')
  );
  assert.ok(headRowRule, '.ag-cs-vtabs-head must align horizontally when expanded/hover-expanded');
  assert.ok(headColRule, '.ag-cs-vtabs-head must stack vertically in 42px collapsed mode');

  const pressedLayoutRule = layoutRules.find((r) => r.prelude.includes('.ag-cs-vtabs-hover-btn[aria-pressed="true"]'));
  const pressedLightRule = themeRules.find((r) => r.prelude.includes('.ag-cs-vtabs-hover-btn[aria-pressed="true"]') && r.prelude.includes('[data-ag-cs-theme="light"]'));
  const pressedMonoRule = themeRules.find((r) => r.prelude.includes('.ag-cs-vtabs-hover-btn[aria-pressed="true"]') && r.prelude.includes('[data-ag-cs-accent="mono"]'));
  assert.ok(pressedLayoutRule && pressedLightRule && pressedMonoRule, 'Hover button [aria-pressed="true"] must have Dark/Light/Mono active styling');

  const env = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420, lang: 'en' });
  const ctl = vtabsApi.createSidePanelVerticalTabsController({ win: env.win, doc: env.doc, storage: env.storage, cssText: '/* test */' });
  let st = ctl.sync({ sidePanelVerticalTabs: 'on', language: 'en' });
  assert.equal(st.hoverAutoExpand, false, 'hoverAutoExpand must default OFF');
  assert.equal(env.storage.getItem(STORAGE_HOVER_EXPAND_KEY), null);

  const head = env.doc.querySelector('.ag-cs-vtabs-head');
  const hoverBtn = head.querySelector('.ag-cs-vtabs-hover-btn');
  assert.ok(hoverBtn, '.ag-cs-vtabs-hover-btn must mount inside .ag-cs-vtabs-head');
  assert.equal(hoverBtn.getAttribute('data-ag-owned'), '1');
  assert.equal(hoverBtn.getAttribute('aria-pressed'), 'false');
  assert.equal(hoverBtn.getAttribute('title'), VTABS_I18N.en.hoverExpandOff);

  hoverBtn.click();
  st = ctl.getState();
  assert.equal(st.hoverAutoExpand, true);
  assert.equal(hoverBtn.getAttribute('aria-pressed'), 'true');
  assert.equal(hoverBtn.getAttribute('title'), VTABS_I18N.en.hoverExpandOn);
  assert.equal(env.storage.getItem(STORAGE_HOVER_EXPAND_KEY), '1');

  // Reload reusing same storage keeps hoverAutoExpand ON
  ctl.destroy();
  const ctlReloaded = vtabsApi.createSidePanelVerticalTabsController({ win: env.win, doc: env.doc, storage: env.storage, cssText: '/* test */' });
  st = ctlReloaded.sync({ sidePanelVerticalTabs: 'on', language: 'zh-CN' });
  assert.equal(st.hoverAutoExpand, true);
  const hoverBtn2 = env.doc.querySelector('.ag-cs-vtabs-hover-btn');
  assert.equal(hoverBtn2.getAttribute('aria-pressed'), 'true');
  assert.equal(hoverBtn2.getAttribute('title'), VTABS_I18N['zh-CN'].hoverExpandOn);

  // Cross-window storage event sync toggles hoverAutoExpand off & updates button chrome
  env.storage.setItem(STORAGE_HOVER_EXPAND_KEY, '0');
  env.win.dispatchEvent(new env.MockEvent('storage', { key: STORAGE_HOVER_EXPAND_KEY, newValue: '0', storageArea: env.storage }));
  assert.equal(ctlReloaded.getState().hoverAutoExpand, false);
  assert.equal(hoverBtn2.getAttribute('aria-pressed'), 'false');

  ctlReloaded.destroy();
  assert.equal(env.activeTimers.size, 0);
});

test('Ch18 Item 3 — Collapsed active non-pinned hover-to-reveal native close + 350ms cooldown, cascade guard, pinned immunity & 0 :has( CSSOM', async () => {
  const layoutCss = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-layout.css'), 'utf8');
  assert.equal(/:has\(/.test(layoutCss), false, 'vtabs-layout.css must maintain 0 :has(');
  const layoutRules = parseCssRuleList(layoutCss);

  // Verify 0-:has( CSSOM contracts for centered absolute overlay close button reveal
  const closeWrapRevealRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-collapsed="1"]:not([data-ag-vtabs-hover-expanded="1"])') &&
    r.prelude.includes('[data-ag-vtabs-active="1"][data-ag-vtabs-close-ready="1"]:not([data-ag-vtabs-pinned="1"])') &&
    r.prelude.endsWith('[data-ag-vtabs-close-wrap="1"]')
  );
  assert.ok(closeWrapRevealRule, 'CSS must define centered [data-ag-vtabs-close-wrap="1"] reveal for active ready non-pinned collapsed tabs');
  assert.ok(closeWrapRevealRule.body.includes('position: absolute !important') && closeWrapRevealRule.body.includes('inset: 0 !important') && closeWrapRevealRule.body.includes('z-index: 12 !important') && closeWrapRevealRule.body.includes('display: flex !important'));

  const directCloseCenterRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-active="1"][data-ag-vtabs-close-ready="1"]:not([data-ag-vtabs-pinned="1"])') &&
    r.prelude.endsWith('> [data-ag-vtabs-close="1"]')
  );
  assert.ok(directCloseCenterRule && directCloseCenterRule.body.includes('left: 50% !important') && directCloseCenterRule.body.includes('top: 50% !important'));

  const hideNonWrapAuxRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-close-ready="1"]') &&
    r.prelude.includes('[data-ag-vtabs-action="1"]:not([data-ag-vtabs-close-wrap="1"])') &&
    r.body.includes('display: none !important')
  );
  assert.ok(hideNonWrapAuxRule, 'Non-close-wrapper [data-ag-vtabs-action="1"] must remain hidden during active hover close reveal');

  const fadeIconLabelRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-active="1"][data-ag-vtabs-close-ready="1"]:not([data-ag-vtabs-pinned="1"])') &&
    r.body.includes('opacity: 0 !important') &&
    r.body.includes('pointer-events: none !important')
  );
  assert.ok(fadeIconLabelRule, 'Underlying icon and label must fade out during in-place close reveal');

  const env = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420, lang: 'en' });
  const { doc, makeEl, tabList, tab1, tab2 } = env;
  // Wrap tab1 closeBtn inside .agy-hover-actions + aux pin sibling
  const tab1Close = tab1.querySelector('button');
  tab1.removeChild(tab1Close);
  const hoverWrap1 = makeEl('div', doc);
  hoverWrap1.className = 'agy-hover-actions';
  const auxBtn1 = makeEl('button', doc);
  auxBtn1.type = 'button';
  auxBtn1.setAttribute('aria-label', 'Pin tab');
  auxBtn1.appendChild(makeEl('svg', doc));
  hoverWrap1.appendChild(auxBtn1);
  hoverWrap1.appendChild(tab1Close);
  tab1.appendChild(hoverWrap1);

  // Add tab3 (closable neighbor) + tabPinned (active/clickable pinned) + tabNoClose (no close button)
  const makeClosableTab = (id, label, isPinned) => {
    const t = makeEl('div', doc);
    t.className = 'agy-aux-tab';
    t.setAttribute('role', 'tab');
    t.setAttribute('data-tab-id', id);
    t.setAttribute('aria-selected', 'false');
    t.appendChild(makeEl('svg', doc));
    const sp = makeEl('span', doc);
    sp.className = 'tab-title';
    sp.textContent = label;
    t.appendChild(sp);
    if (isPinned) {
      const p = makeEl('button', doc);
      p.type = 'button';
      p.setAttribute('aria-label', 'Unpin tab');
      p.appendChild(makeEl('svg', doc));
      t.appendChild(p);
    }
    const c = makeEl('button', doc);
    c.type = 'button';
    c.setAttribute('aria-label', 'Close Tab');
    c.textContent = 'x';
    t.appendChild(c);
    tabList.appendChild(t);
    return { tab: t, closeBtn: c };
  };

  const tab3Obj = makeClosableTab('doc-3', 'notes.md', false);
  const pinnedObj = makeClosableTab('pin-doc', 'Pinned Spec', true);
  const noCloseTab = makeEl('div', doc);
  noCloseTab.className = 'agy-aux-tab';
  noCloseTab.setAttribute('role', 'tab');
  noCloseTab.setAttribute('data-tab-id', 'no-close');
  noCloseTab.setAttribute('aria-selected', 'false');
  noCloseTab.appendChild(makeEl('svg', doc));
  const ncSpan = makeEl('span', doc);
  ncSpan.textContent = 'Readonly';
  noCloseTab.appendChild(ncSpan);
  tabList.appendChild(noCloseTab);

  const setActive = (target) => {
    for (const t of [tab1, tab2, tab3Obj.tab, pinnedObj.tab, noCloseTab]) {
      t.setAttribute('aria-selected', t === target ? 'true' : 'false');
    }
  };

  let closed = [];
  tab1Close.addEventListener('click', (ev) => { ev.stopPropagation(); closed.push('doc-1'); });
  tab3Obj.closeBtn.addEventListener('click', (ev) => { ev.stopPropagation(); closed.push('doc-3'); });

  const ctl = vtabsApi.createSidePanelVerticalTabsController({ win: env.win, doc, storage: env.storage, cssText: layoutCss });
  ctl.sync({ sidePanelVerticalTabs: 'on' });
  ctl.setCollapsed(true);

  // Initial active tab settles close-ready immediately + wrapper stamped
  assert.equal(tab1.getAttribute('data-ag-vtabs-close-ready'), '1', 'Initial active tab settles close-ready immediately');
  assert.equal(hoverWrap1.getAttribute('data-ag-vtabs-close-wrap'), '1', '.agy-hover-actions wrapping closeBtn gets close-wrap');
  assert.equal(auxBtn1.getAttribute('data-ag-vtabs-action'), '1');
  assert.equal(tab2.hasAttribute('data-ag-vtabs-close-ready'), false, 'Inactive tab must NOT get close-ready');
  assert.equal(pinnedObj.tab.getAttribute('data-ag-vtabs-pinned'), '1');
  assert.equal(pinnedObj.closeBtn.parentElement.querySelector('[data-ag-vtabs-close-wrap]'), null, 'Pinned tab must NOT stamp close-wrap');

  // Direct native close click works
  tab1Close.click();
  assert.deepEqual(closed, ['doc-1']);

  // Switching to tab2 strips close-ready for 350ms cooldown
  setActive(tab2);
  env.flushMutations();
  await waitUntil(() => !tab1.hasAttribute('data-ag-vtabs-close-ready'), 500);
  assert.equal(tab1.hasAttribute('data-ag-vtabs-close-ready'), false);
  assert.equal(tab2.hasAttribute('data-ag-vtabs-close-ready'), false, 'Newly activated tab must withhold close-ready for 350ms');

  // Cascade switch to tab3 at ~160ms resets cooldown timer (200ms after second switch is STILL cooling!)
  await sleepMs(160);
  setActive(tab3Obj.tab);
  env.flushMutations();
  await sleepMs(150);
  assert.equal(tab3Obj.tab.hasAttribute('data-ag-vtabs-close-ready'), false, 'Cascade switch must reset 350ms cooldown');

  await waitUntil(() => tab3Obj.tab.getAttribute('data-ag-vtabs-close-ready') === '1', 1500);
  assert.equal(tab3Obj.tab.getAttribute('data-ag-vtabs-close-ready'), '1', 'After >= 350ms elapsed, active tab gets close-ready="1"');
  tab3Obj.closeBtn.click();
  assert.deepEqual(closed, ['doc-1', 'doc-3']);

  // Pinned active tab & tab without closeBtn NEVER get close-ready even after 380ms
  setActive(pinnedObj.tab);
  env.flushMutations();
  await sleepMs(380);
  assert.equal(pinnedObj.tab.hasAttribute('data-ag-vtabs-close-ready'), false, 'Pinned active tab MUST NEVER reveal close');

  setActive(noCloseTab);
  env.flushMutations();
  await sleepMs(380);
  assert.equal(noCloseTab.hasAttribute('data-ag-vtabs-close-ready'), false, 'Active tab without closeBtn MUST NOT get close-ready');

  ctl.destroy();
  assert.equal(env.activeTimers.size, 0);
});

test('Ch18 Item 4 — Unified layout-push Hover Auto-Expand (--ag-vtabs-w, 0 negative margin overlay), bounce guard, locks, <420px & dock yield 50% clamp, Hole resize', async () => {
  const layoutCss = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-layout.css'), 'utf8');
  const layoutRules = parseCssRuleList(layoutCss);
  assert.equal(/margin-left:\s*calc\(/i.test(layoutCss), false, 'Unified layout push must contain ZERO negative margin-left overlay rules');
  const unifiedPushVarRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-host="1"]') &&
    r.prelude.includes('[data-ag-vtabs-strip="1"]') &&
    r.prelude.includes('[data-ag-vtabs-top-cluster="1"]') &&
    r.prelude.includes('[data-ag-vtabs-hover-expanded="1"]') &&
    r.body.includes('--ag-vtabs-w: var(--ag-vtabs-hover-w, 180px) !important')
  );
  assert.ok(unifiedPushVarRule, 'Hover-expanded mode must push --ag-vtabs-w via --ag-vtabs-hover-w across host, strip, and top-cluster');

  const sashHoverHideRule = layoutRules.find((r) =>
    r.prelude.includes('[data-ag-vtabs-hover-expanded="1"]') &&
    r.prelude.includes('.ag-cs-vtabs-sash') &&
    r.body.includes('pointer-events: none !important') &&
    r.body.includes('opacity: 0 !important')
  );
  assert.ok(sashHoverHideRule, '.ag-cs-vtabs-sash must be hidden & non-interactive while hover-expanded');

  const env = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420, lang: 'en' });
  const { win, doc, host, strip, MockEvent } = env;
  const ctl = vtabsApi.createSidePanelVerticalTabsController({ win, doc, storage: env.storage, cssText: layoutCss });
  ctl.sync({ sidePanelVerticalTabs: 'on', language: 'en' });
  ctl.setExpandedWidth(240);
  ctl.setCollapsed(true);

  // Hover Auto-Expand disabled by default -> hover never expands
  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false, pointerType: 'mouse' }));
  await sleepMs(260);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Disabled toggle must keep rail at 42px on hover');
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));

  // Enable hoverAutoExpand -> 220ms enter/leave timers + unified --ag-vtabs-w layout push
  const hoverBtn = doc.querySelector('.ag-cs-vtabs-hover-btn');
  const toggleBtn = doc.querySelector('.ag-cs-vtabs-toggle');
  hoverBtn.click();
  assert.equal(ctl.getState().hoverAutoExpand, true);

  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await sleepMs(90);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Must wait 220ms before hover-expanding');
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await sleepMs(180);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Quick pointerleave < 220ms must cancel hover-expand');

  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1');
  assert.equal(strip.getAttribute('data-ag-vtabs-hover-expanded'), '1');
  assert.equal(host.style.getPropertyValue('--ag-vtabs-w'), '240px', 'Unified layout push must drive host --ag-vtabs-w to 240px');
  assert.equal(host.style.getPropertyValue('--ag-vtabs-hover-w'), '240px');

  // Re-enter within 220ms cancels collapse; full leave restores 42px
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await sleepMs(90);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', 'Hover collapse must wait 220ms');
  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await sleepMs(180);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', 'Re-entering within 220ms cancels collapse');

  // Manual collapse bounce guard (while cursor is still inside strip):
  // 1st click toggle pins permanently expanded & clears hover-expanded; 2nd click collapses back while cursor inside -> MUST NOT bounce back open!
  toggleBtn.click();
  assert.equal(ctl.getState().collapsed, false);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false);
  toggleBtn.click();
  assert.equal(ctl.getState().userCollapsed, true);
  assert.equal(ctl.getState().hoverExpanded, false);
  await sleepMs(280);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Manual collapse while pointerInside must suppress re-expand bounce until pointerleave');

  // Pointerleave resets suppressUntilLeave; re-enter expands again
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1');

  // Locks: dragstart/dragend, contextmenu/Escape + outside pointerdown, Tab focusin vs stale mouse focusin, window.blur
  strip.dispatchEvent(new MockEvent('dragstart', { bubbles: true }));
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await sleepMs(280);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', 'dragstart holds hover open across pointerleave');
  strip.dispatchEvent(new MockEvent('dragend', { bubbles: true }));
  await waitUntil(() => !host.hasAttribute('data-ag-vtabs-hover-expanded'), 1500);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'dragend releases lock');

  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  strip.dispatchEvent(new MockEvent('contextmenu', { bubbles: true }));
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await sleepMs(280);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', 'contextmenu holds hover open');
  doc.dispatchEvent(new MockEvent('keydown', { key: 'Escape' }));
  await waitUntil(() => !host.hasAttribute('data-ag-vtabs-hover-expanded'), 1500);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Escape clears contextmenu lock');

  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  strip.dispatchEvent(new MockEvent('contextmenu', { bubbles: true }));
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  doc.body.dispatchEvent(new MockEvent('pointerdown', { bubbles: true }));
  await waitUntil(() => !host.hasAttribute('data-ag-vtabs-hover-expanded'), 1500);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Outside pointerdown clears contextmenu lock');

  await sleepMs(220); // Total >= 440ms since Escape -> mouse focusin must NOT expand
  env.tab1.dispatchEvent(new MockEvent('focusin', { bubbles: true }));
  await sleepMs(280);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'Mouse-click focusin must NOT hover-expand or lock');
  env.tab1.dispatchEvent(new MockEvent('focusout', { bubbles: true, relatedTarget: doc.body }));

  doc.dispatchEvent(new MockEvent('keydown', { key: 'Tab' }));
  env.tab1.dispatchEvent(new MockEvent('focusin', { bubbles: true }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', 'Keyboard Tab focusin expands & holds');
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await sleepMs(280);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1');
  env.tab1.dispatchEvent(new MockEvent('focusout', { bubbles: true, relatedTarget: doc.body }));
  await waitUntil(() => !host.hasAttribute('data-ag-vtabs-hover-expanded'), 1500);
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false);

  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1');
  win.dispatchEvent(new MockEvent('blur'));
  assert.equal(host.hasAttribute('data-ag-vtabs-hover-expanded'), false, 'window.blur clears hover-expand immediately');

  // < 420px narrow auto-collapse still permits hover-expand clamped <= 50% (floor 140px)
  env.emitResize([{ target: host, width: 340 }]);
  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', '<420px auto-collapsed allows hover-expand');
  assert.equal(host.style.getPropertyValue('--ag-vtabs-w'), '170px', '340px panel clamps hover push to <= 50% (170px)');

  env.emitResize([{ target: host, width: 240 }]);
  assert.equal(host.style.getPropertyValue('--ag-vtabs-w'), '140px', 'Dynamic shrink during hover-expand enforces 140px floor');
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await waitUntil(() => !host.hasAttribute('data-ag-vtabs-hover-expanded'), 1500);

  // Prism Dock squeeze (data-ag-dock-sheet-yield="1", sheetW=1100, hostW=560) allows hover-expand clamped <= 50% (280px)
  ctl.setExpandedWidth(300);
  env.sheet._boxWidth = 1100;
  env.emitResize([{ target: env.sheet, width: 1100 }, { target: host, width: 560 }]);
  doc.documentElement.setAttribute('data-ag-dock-sheet-yield', '1');
  env.flushMutations();
  await waitUntil(() => ctl.getState().dockYieldAutoCollapsed === true, 1000);
  assert.equal(ctl.getState().dockYieldAutoCollapsed, true);
  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1', 'dockYieldAutoCollapsed permits hover-expand');
  assert.equal(host.style.getPropertyValue('--ag-vtabs-w'), '280px', 'dockSqueezed 560px clamps hover push to 50% (280px)');
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await waitUntil(() => !host.hasAttribute('data-ag-vtabs-hover-expanded'), 1500);
  doc.documentElement.removeAttribute('data-ag-dock-sheet-yield');
  env.emitResize([{ target: env.sheet, width: 1600 }, { target: host, width: 720 }]);
  env.flushMutations();
  await waitUntil(() => ctl.getState().dockYieldAutoCollapsed === false, 1000);

  // Browser Hole hover enter & leave dispatch hole window resize cleanly
  let holeResizes = 0;
  const onWinResize = () => { holeResizes += 1; };
  win.addEventListener('resize', onWinResize);
  host.setAttribute('data-has-browser-hole', 'true');
  env.flushMutations();
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hole') === '1', 1000);
  await sleepMs(60); // drain any initial hole-entry resize before snapshotting baseline
  const baseResizes = holeResizes;

  strip.dispatchEvent(new MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => host.getAttribute('data-ag-vtabs-hover-expanded') === '1' && holeResizes >= baseResizes + 1, 1500);
  assert.equal(host.getAttribute('data-ag-vtabs-hole'), '1');
  assert.equal(host.getAttribute('data-ag-vtabs-hover-expanded'), '1');
  assert.equal(host.style.getPropertyValue('--ag-vtabs-w'), '300px');
  assert.ok(holeResizes >= baseResizes + 1, 'Browser Hole hover enter must dispatch resize');

  const afterEnter = holeResizes;
  strip.dispatchEvent(new MockEvent('pointerleave', { bubbles: false }));
  await waitUntil(() => host.style.getPropertyValue('--ag-vtabs-w') === '42px' && holeResizes >= afterEnter + 1, 1500);
  assert.equal(host.style.getPropertyValue('--ag-vtabs-w'), '42px');
  assert.ok(holeResizes >= afterEnter + 1, 'Browser Hole hover leave must dispatch resize');
  win.removeEventListener('resize', onWinResize);

  ctl.destroy();
  assert.equal(env.activeTimers.size, 0);
});

test('Ch18 Item 5 — Top-right cluster Plan B (stamp-only sibling, 42px vertical stack 72px vs row 40px, 3-theme CSSOM) & 37-attr teardown parity', async () => {
  // 1) Lockstep 37-attr SSOT check: ALL_MARK_ATTRS (36) + owned (1) === SIDE_PANEL_VTABS_ATTRS (37)
  const buildersSrc = fs.readFileSync(path.join(ROOT, 'src', 'channels', 'builders-ch18-ch19.cjs'), 'utf8');
  const mAttrs = buildersSrc.match(/const SIDE_PANEL_VTABS_ATTRS = Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(mAttrs, 'SIDE_PANEL_VTABS_ATTRS must exist in builders-ch18-ch19.cjs');
  const registryAttrs = [...mAttrs[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.equal(vtabsApi.ALL_MARK_ATTRS.length, 36, 'ALL_MARK_ATTRS must have 36 entries');
  assert.equal(registryAttrs.length, 37, 'SIDE_PANEL_VTABS_ATTRS must have 37 entries');
  assert.deepEqual(new Set([...vtabsApi.ALL_MARK_ATTRS, 'data-ag-vtabs-owned']), new Set(registryAttrs));

  for (const attr of registryAttrs) {
    assert.ok(SIDE_PANEL_VTABS_REMOVE_EXPRESSION.includes(attr), `SIDE_PANEL_VTABS_REMOVE_EXPRESSION must clean ${attr}`);
  }
  assert.ok(SIDE_PANEL_VTABS_REMOVE_EXPRESSION.includes('--ag-vtabs-hover-w'));
  assert.ok(SIDE_PANEL_VTABS_REMOVE_EXPRESSION.includes('.ag-cs-vtabs-hover-btn'));

  // 2) Top-cluster CSSOM parity (Dark / Light / Mono, fade hidden, stack vs row)
  const layoutCss = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-layout.css'), 'utf8');
  const themeCss = fs.readFileSync(path.join(VENDOR_DIR, 'vtabs-theme.css'), 'utf8');
  const layoutRules = parseCssRuleList(layoutCss);
  const themeRules = parseCssRuleList(themeCss);
  assert.ok(layoutRules.some((r) => r.prelude.includes('[data-ag-vtabs-top-cluster="1"] [data-testid="right-cluster-fade"]') && r.body.includes('display: none !important')));
  assert.ok(layoutRules.some((r) => r.prelude.includes('[data-ag-vtabs-top-cluster="1"][data-ag-vtabs-collapsed="1"]:not([data-ag-vtabs-hover-expanded="1"])') && r.body.includes('flex-direction: column !important')));
  assert.ok(layoutRules.some((r) => r.prelude.includes('[data-ag-vtabs-top-cluster="1"]:is(:not([data-ag-vtabs-collapsed="1"]), [data-ag-vtabs-hover-expanded="1"])') && r.body.includes('flex-direction: row !important')));
  assert.ok(layoutRules.some((r) => r.prelude.includes('[data-ag-vtabs-top-cluster="1"]:not([data-has-browser-hole="true"]):not([data-ag-vtabs-hole="1"])') && r.body.includes('border-left: 1px solid var(--ag-cs-border-1) !important')));
  assert.ok(themeRules.some((r) => r.prelude.includes('[data-ag-cs-theme="light"]') && r.prelude.includes('[data-ag-vtabs-top-cluster]') && r.prelude.includes('.theme-light')));

  // 3) Live sibling cluster under .agy-inset-shell (0 reparenting!)
  const env = createVtabsTestEnv({ sheetW: 1400, hostW: 560, dockW: 420, lang: 'en' });
  const { win, doc, makeEl, shell, host, strip } = env;
  shell.className = 'agy-shell agy-inset-shell';

  const clusterEl = makeEl('div', doc);
  clusterEl.className = 'host-top-cluster bg-[var(--shell-canvas)]';
  const fadeEl = makeEl('div', doc);
  fadeEl.setAttribute('data-testid', 'right-cluster-fade');
  const innerRow = makeEl('div', doc);
  const btnMax = makeEl('button', doc);
  btnMax.setAttribute('data-testid', 'toggle-maximize-pane');
  const btnAux = makeEl('button', doc);
  btnAux.setAttribute('data-testid', 'toggle-aux-sidebar');
  innerRow.appendChild(btnMax);
  innerRow.appendChild(btnAux);
  clusterEl.appendChild(fadeEl);
  clusterEl.appendChild(innerRow);
  shell.appendChild(clusterEl);

  const ctl = vtabsApi.createSidePanelVerticalTabsController({ win, doc, storage: env.storage, cssText: '/* test */' });
  ctl.sync({ sidePanelVerticalTabs: 'on' });
  ctl.setExpandedWidth(240);
  ctl.setCollapsed(true);

  assert.equal(clusterEl.parentElement, shell, 'Top cluster MUST stay in original parent (0 reparenting)');
  assert.equal(clusterEl.getAttribute('data-ag-vtabs-top-cluster'), '1');
  assert.equal(clusterEl.getAttribute('data-ag-vtabs-collapsed'), '1');
  assert.equal(clusterEl.hasAttribute('data-ag-vtabs-hover-expanded'), false);
  assert.equal(clusterEl.style.getPropertyValue('--ag-vtabs-w'), '42px');
  assert.equal(strip.style.getPropertyValue('--ag-vtabs-top-inset'), '72px', 'Collapsed 2-button cluster must set --ag-vtabs-top-inset: 72px');

  // Hide 1 button -> drops back to single-row inset
  btnMax.setAttribute('hidden', '');
  env.flushMutations();
  await waitUntil(() => strip.style.getPropertyValue('--ag-vtabs-top-inset') === 'var(--titlebar-row-height, var(--strip-row-height, 40px))', 1000);
  assert.equal(strip.style.getPropertyValue('--ag-vtabs-top-inset'), 'var(--titlebar-row-height, var(--strip-row-height, 40px))', '1 visible button uses single-row top-inset');

  // Restore 2nd button -> back to 72px; hover-expand -> horizontal single-row inset + mirrored attr/--ag-vtabs-w
  btnMax.removeAttribute('hidden');
  env.flushMutations();
  await waitUntil(() => strip.style.getPropertyValue('--ag-vtabs-top-inset') === '72px', 1000);
  assert.equal(strip.style.getPropertyValue('--ag-vtabs-top-inset'), '72px');

  doc.querySelector('.ag-cs-vtabs-hover-btn').click();
  strip.dispatchEvent(new env.MockEvent('pointerenter', { bubbles: false }));
  await waitUntil(() => clusterEl.getAttribute('data-ag-vtabs-hover-expanded') === '1', 1500);
  assert.equal(clusterEl.getAttribute('data-ag-vtabs-hover-expanded'), '1');
  assert.equal(clusterEl.style.getPropertyValue('--ag-vtabs-w'), '240px');
  assert.equal(clusterEl.style.getPropertyValue('--ag-vtabs-hover-w'), '240px');
  assert.equal(strip.style.getPropertyValue('--ag-vtabs-top-inset'), 'var(--titlebar-row-height, var(--strip-row-height, 40px))', 'Hover-expanded returns cluster to single horizontal row');

  // Full ctl.destroy() cleanup while hover-expanded + cluster are live
  ctl.destroy();
  for (const node of doc.querySelectorAll('*')) {
    for (const attr of node.getAttributeNames()) {
      assert.equal(attr.startsWith('data-ag-vtabs-'), false, `ctl.destroy() left residual attr ${attr}`);
    }
    assert.equal(node.style.getPropertyValue('--ag-vtabs-w'), '');
    assert.equal(node.style.getPropertyValue('--ag-vtabs-hover-w'), '');
    assert.equal(node.style.getPropertyValue('--ag-vtabs-top-inset'), '');
  }
  assert.equal(doc.querySelectorAll('.ag-cs-vtabs-hover-btn, [data-ag-owned="1"]').length, 0);
  assert.equal(env.activeTimers.size, 0);
  assert.equal(env.moInstances.size, 0);
  assert.equal(env.roInstances.size, 0);

  // Standalone SIDE_PANEL_VTABS_REMOVE_EXPRESSION scrubs ALL 37 attrs + hover-btn + --ag-vtabs-hover-w
  const remEnv = createVtabsTestEnv({ lang: 'en', withTopInsetCluster: true });
  const rCluster = remEnv.makeEl('div', remEnv.doc);
  for (const a of registryAttrs) remEnv.host.setAttribute(a, '1');
  rCluster.setAttribute('data-ag-vtabs-top-cluster', '1');
  rCluster.style.setProperty('--ag-vtabs-w', '240px');
  rCluster.style.setProperty('--ag-vtabs-hover-w', '240px');
  rCluster.style.setProperty('--ag-vtabs-top-inset', '72px');
  remEnv.shell.appendChild(rCluster);
  const orphanHoverBtn = remEnv.makeEl('button', remEnv.doc);
  orphanHoverBtn.className = 'ag-cs-vtabs-hover-btn';
  remEnv.strip.appendChild(orphanHoverBtn);

  const vmCtx = remEnv.createVmContext();
  const remRes = vm.runInContext(SIDE_PANEL_VTABS_REMOVE_EXPRESSION, vmCtx);
  assert.deepEqual({ ...remRes }, { ok: true, status: 'off' });
  assert.equal(remEnv.doc.querySelector('.ag-cs-vtabs-hover-btn'), null);
  for (const node of remEnv.doc.querySelectorAll('*')) {
    for (const a of node.getAttributeNames()) assert.equal(a.startsWith('data-ag-vtabs-'), false);
    assert.equal(node.style.getPropertyValue('--ag-vtabs-hover-w'), '');
    assert.equal(node.style.getPropertyValue('--ag-vtabs-w'), '');
    assert.equal(node.style.getPropertyValue('--ag-vtabs-top-inset'), '');
  }

  // PR #325 / #324 memo: Ch18 CSS must NEVER declare app-region / -webkit-app-region on top-cluster or wrappers (preserves native Windows titlebar drag)
  assert.equal(/app-region/i.test(layoutCss), false, 'vtabs-layout.css must never declare app-region / -webkit-app-region');
  assert.equal(/app-region/i.test(themeCss), false, 'vtabs-theme.css must never declare app-region / -webkit-app-region');
});
