import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const clientSource = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8');

class FakeRow {
  constructor(callId) {
    this.attrs = new Map([['data-chat-call-id', callId]]);
  }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  hasAttribute(name) { return this.attrs.has(name); }
}

function loadClient({ document, MutationObserver } = {}) {
  let exports;
  const reactStub = {
    Fragment: Symbol('Fragment'), createElement() {}, useCallback(fn) { return fn; }, useEffect() {}, useMemo(fn) { return fn(); }, useRef(value) { return { current: value }; }, useState(value) { return [value, () => {}]; },
  };
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { exports = def.factory((name) => name === 'react' ? reactStub : {}); } } },
    document,
    MutationObserver,
    requestAnimationFrame() { return 1; },
    cancelAnimationFrame() {},
    setTimeout, clearTimeout, setInterval, clearInterval,
    console,
  };
  vm.runInNewContext(clientSource, sandbox, { filename: 'client.js' });
  return exports;
}

function makeClientContext({ live = true } = {}) {
  const registrations = new Map();
  const disposers = [];
  let rpcCalls = 0;
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose; },
    locale: { register() { return () => {}; }, bind() { return (key) => key; }, resolveText(reason) { return reason; } },
    uiSession: { registerPendingInteraction() { return () => () => {}; } },
    slots: { inject(name, fn) { fn(); }, register(options, component) { registrations.set(options.name, { options, component }); return () => {}; } },
    remote: { $on() { return () => {}; } },
    sessions: {
      scopeOf() { return 'session-test'; },
      binding(id) { return live && id === 'session-test' ? { session: { id } } : undefined; },
    },
    connection: { rpc: { call: async () => { rpcCalls += 1; return { ok: false, error: { code: 'TEST', message: 'not used' } }; } } },
  };
  return { ctx, registrations, disposers, rpcCalls: () => rpcCalls };
}
test('client exports official-slot plugin and does not throw during registration', () => {
  const exports = loadClient();
  assert.equal(typeof exports.apply, 'function');
  assert.deepEqual(Array.from(exports.inject), ['sessions', 'remote', 'remote.permissionPresets', 'uiSession', 'slots', 'locale', 'connection']);
  const { ctx, registrations } = makeClientContext();
  exports.apply(ctx);
  assert.ok(registrations.has('conversation.input.permission'));
  assert.ok(registrations.has('conversation.composer'));
  assert.equal(typeof registrations.get('conversation.input.permission').options.inject('session-test').revokeTemporary, 'function', 'user revoke RPC is wired through the permission control');
  assert.match(clientSource, /revoke\.action/);
  assert.ok(registrations.get('conversation.input.permission').options.priority < 0, 'must outrank the shipped priority 0 control (lower wins)');
  assert.ok(registrations.get('conversation.composer').options.priority < 0, 'must run before the shipped composer chain entries');
});

test('inactive session stays read-only without RPC, while stale offline recovers and locked never disables the permission control', async () => {
  const exports = loadClient();
  const dead = makeClientContext({ live: false });
  exports.apply(dead.ctx);
  const reg = dead.registrations.get('conversation.input.permission');
  const injected = reg.options.inject('session-test');
  assert.equal(injected.isLive(), false);
  assert.equal(await injected.snapshot(), null);
  assert.equal(await injected.revokeTemporary(), null);
  assert.equal(dead.rpcCalls(), 0, 'idle archived subagent must not hit snapshot/revoke RPC');
  assert.match(clientSource, /setOffline\(true\)/, 'an archived session still takes the read-only offline state');
  assert.doesNotMatch(clientSource, /if \(offline\) return undefined;/, 'offline must not stop the liveness poll forever');
  assert.match(clientSource, /if \(active\) setOffline\(false\);/, 'a live binding clears a stale offline state on the next poll');
  assert.match(clientSource, /setOffline\(false\);[\s\S]{0,220}if \(next === null \|\| next === undefined\)/, 'a successful snapshot also clears offline');
  assert.doesNotMatch(clientSource, /disabled: locked \|\| busy/, 'DSH locked during generation must not grey out this permission control');
  assert.match(clientSource, /disabled: busy,/);
  assert.match(clientSource, /return \/\^\[a-z0-9\]\+\(-\[a-z0-9\]\+\)\*\$\/\.test\(name\) \? titleCaseKebab\(name\) : name/);
});

test('live session uses snapshot RPC and callGuard preserves UNKNOWN_SESSION error code', async () => {
  const exports = loadClient();
  const live = makeClientContext();
  exports.apply(live.ctx);
  const reg = live.registrations.get('conversation.input.permission');
  const injected = reg.options.inject('session-test');
  assert.equal(injected.isLive(), true);
  await assert.rejects(injected.snapshot(), (error) => { assert.equal(error.code, 'TEST'); return true; });
  assert.equal(live.rpcCalls(), 1);
});

test('snapshot usage records decorate the exact rendered call rows and clear stale marks', () => {
  const rows = ['call-count', 'call-once', 'call-timer', 'unrelated-call'].map((id) => new FakeRow(id));
  const fakeDocument = {
    body: {},
    querySelectorAll(selector) {
      if (selector === '[data-chat-call-id]') return rows;
      if (selector === '[data-permission-guard-temp-use]') return rows.filter((row) => row.hasAttribute('data-permission-guard-temp-use'));
      return [];
    },
  };
  const exports = loadClient({ document: fakeDocument, MutationObserver: class { observe() {} disconnect() {} } });
  try {
    const { ctx, registrations, disposers } = makeClientContext();
    exports.apply(ctx);
    const reg = registrations.get('conversation.input.permission');
    const injected = reg.options.inject('session-test');
    injected.markSnapshotUses([
      { seq: 1, ownerId: 'session-test', useId: 'call-count', kind: 'count', remainingAfter: 2, target: 'danger-full-access', flash: true },
      { seq: 2, ownerId: 'session-test', useId: 'call-once', kind: 'once', target: 'workspace-write', flash: true },
      { seq: 3, ownerId: 'session-test', useId: 'call-timer', kind: 'time', remainingMsAfter: 1500, target: 'read-only', flash: true },
      { seq: 4, ownerId: 'other-session', useId: 'unrelated-call', kind: 'count', remainingAfter: 1, flash: true },
    ]);
    assert.equal(rows[0].getAttribute('data-permission-guard-temp-use'), 'count');
    assert.equal(rows[0].getAttribute('data-permission-guard-temp-label'), '临时权限 · 剩 2 次');
    assert.equal(rows[0].getAttribute('data-permission-guard-temp-mode'), 'danger-full-access');
    assert.equal(rows[1].getAttribute('data-permission-guard-temp-mode'), 'workspace-write');
    assert.equal(rows[2].getAttribute('data-permission-guard-temp-mode'), 'read-only');
    assert.equal(rows[1].getAttribute('data-permission-guard-temp-use'), 'once');
    assert.equal(rows[1].getAttribute('data-permission-guard-temp-label'), '临时权限 · 一次性');
    assert.equal(rows[2].getAttribute('data-permission-guard-temp-use'), 'time');
    assert.equal(rows[2].getAttribute('data-permission-guard-temp-label'), '临时权限 · 剩 00:02');
    assert.equal(rows[3].getAttribute('data-permission-guard-temp-use'), null, 'the same callId in another session is not marked');

    injected.markSnapshotUses([
      { seq: 5, ownerId: 'session-test', useId: 'call-timer', kind: 'count', remainingAfter: 0, flash: true },
    ]);
    assert.equal(rows[0].getAttribute('data-permission-guard-temp-use'), null, 'marks for calls outside this snapshot are cleared');
    assert.equal(rows[1].getAttribute('data-permission-guard-temp-label'), null);
    assert.equal(rows[2].getAttribute('data-permission-guard-temp-use'), 'count');
    assert.equal(rows[2].getAttribute('data-permission-guard-temp-label'), '临时权限 · 本次用完');

    injected.markSnapshotUses([]);
    assert.equal(rows.filter((row) => row.hasAttribute('data-permission-guard-temp-use')).length, 0);
    for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* none */ } }
  } finally { /* sandboxed globals die with this test */ }
});

test('time inputs render before their unit suffixes, and top-up mode offers no once button', () => {
  const exports = loadClient();
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const tt = (key) => ({ 'req.minutes': '分', 'req.seconds': '秒' }[key] ?? key);
  const tree = exports.__test.buildTimeFields(h, tt, { minutesStr: '1', secondsStr: '30', busy: false, onMinutesChange() {}, onSecondsChange() {} });
  assert.equal(tree.type, 'div');
  assert.equal(tree.children.length, 2);
  const [minutes, seconds] = tree.children;
  for (const [field, value, unit] of [[minutes, '1', '分'], [seconds, '30', '秒']]) {
    assert.equal(field.type, 'label');
    assert.deepEqual(field.children.map((child) => child.type), ['input', 'span'], 'input comes first, unit suffix comes after');
    assert.equal(field.children[0].props.value, value);
    assert.equal(field.children[0].props['aria-label'], unit, 'accessible name names the unit even though the visual suffix is after the input');
    assert.equal(field.children[0].props.inputMode, 'numeric');
    assert.equal(field.children[1].children[0], unit);
  }
  assert.match(clientSource, /'req.requestedTopUp': '模型申请追加：\{summary\}'/);
  assert.match(clientSource, /'req.requestedTopUp': 'Model requested additional quota: \{summary\}'/);
  assert.match(clientSource, /record\.topUp === true \? record\.topUpKind : null/);
  assert.match(clientSource, /topUpKind === 'count' \? \['count', 'permanent'\] : topUpKind === 'time' \? \['time', 'permanent'\] : \['once', 'count', 'time', 'permanent'\]/);
  assert.match(clientSource, /'req\.topUpHint': '这是额度追加：批准后会累加到当前剩余额度和总额度，不会覆盖原有额度；追加模式下不能选「仅此一次」/);
});

test('collapsed PTC root mirrors the yellow temporary-use icon from hidden subcalls and removes it when expanded', () => {
  const root = new FakeRow('call-root');
  const unrelated = new FakeRow('call-root-other');
  let rows = [root, unrelated];
  const fakeDocument = {
    body: {},
    querySelectorAll(selector) {
      if (selector === '[data-chat-call-id]') return rows;
      if (selector === '[data-permission-guard-temp-use]') return rows.filter((row) => row.hasAttribute('data-permission-guard-temp-use'));
      return [];
    },
  };
  const exports = loadClient({ document: fakeDocument, MutationObserver: class { observe() {} disconnect() {} } });
  const { ctx, registrations, disposers } = makeClientContext();
  exports.apply(ctx);
  try {
    const injected = registrations.get('conversation.input.permission').options.inject('session-test');
    const uses = [
      { seq: 10, ownerId: 'session-test', useId: 'call-root:ptc:1', kind: 'count', remainingAfter: 2, target: 'workspace-write', flash: true },
      { seq: 11, ownerId: 'session-test', useId: 'call-root:ptc:2', kind: 'count', remainingAfter: 1, target: 'danger-full-access', flash: true },
    ];
    injected.markSnapshotUses(uses);
    assert.equal(root.getAttribute('data-permission-guard-temp-use'), 'count', 'the collapsed root carries the outer icon marker');
    assert.equal(root.getAttribute('data-permission-guard-temp-mode'), 'danger-full-access', 'multiple hidden uses use the most privileged icon');
    assert.equal(root.getAttribute('data-permission-guard-temp-label'), '临时权限 · 剩 1 次', 'the latest hidden use supplies the diagnostic label');
    assert.equal(unrelated.getAttribute('data-permission-guard-temp-use'), null, 'a different root with a similar prefix is not decorated');

    // Expanding mounts the two real subcall rows. Only those inner rows should
    // carry icons; the outer row returns to its untouched appearance.
    const first = new FakeRow('call-root:ptc:1');
    const second = new FakeRow('call-root:ptc:2');
    rows = [root, unrelated, first, second];
    injected.markSnapshotUses(uses);
    assert.equal(root.getAttribute('data-permission-guard-temp-use'), null, 'outer icon is cleared when the inner rows are visible');
    assert.equal(first.getAttribute('data-permission-guard-temp-use'), 'count');
    assert.equal(first.getAttribute('data-permission-guard-temp-mode'), 'workspace-write');
    assert.equal(second.getAttribute('data-permission-guard-temp-use'), 'count');
    assert.equal(second.getAttribute('data-permission-guard-temp-mode'), 'danger-full-access');

    // Collapsing unmounts the subcall rows again: the mirror returns.
    rows = [root, unrelated];
    injected.markSnapshotUses(uses);
    assert.equal(root.getAttribute('data-permission-guard-temp-use'), 'count');
    assert.equal(root.getAttribute('data-permission-guard-temp-mode'), 'danger-full-access');

    // A fresh snapshot without charged uses clears the collapsed outer marker too.
    injected.markSnapshotUses([]);
    assert.equal(root.hasAttribute('data-permission-guard-temp-use'), false);
    assert.equal(root.hasAttribute('data-permission-guard-temp-label'), false);
    assert.equal(root.hasAttribute('data-permission-guard-temp-mode'), false);
  } finally {
    for (const dispose of disposers.reverse()) { try { dispose(); } catch { /* none */ } }
  }
});
