import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionGuardService } from '../lib/service.js';
import { PermissionLedger } from '../lib/ledger.js';

const tick = () => new Promise((resolve) => setImmediate(resolve));

class FakeApproval {
  constructor() { this.pending = null; this.resolve = null; this.count = 0; this.policy = 'ask'; }
  effectivePolicy() { return this.policy; }
  request(req) {
    this.count += 1;
    this.pending = req;
    return new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
      req.signal?.addEventListener('abort', () => reject(req.signal.reason), { once: true });
    });
  }
}

function fixture({ mainMode = 'workspace-write', stateFile = null, loadFromDisk = false } = {}) {
  const clock = { now: 10_000 };
  const approval = new FakeApproval();
  const sessions = new Map();
  const agents = new Map();
  const sent = [];
  const main = { id: 'main', session: { id: 'main', header: { origin: undefined }, mode: mainMode, preset: mainMode }, inject(message) { this.injected = [...(this.injected ?? []), message]; }, status: 'idle' };
  main.session.header = { origin: undefined };
  sessions.set('main', main.session);
  agents.set('main', main);
  const ctx = {
    get(name) {
      if (name === 'approval') return approval;
      if (name === 'sessions') return { get: (id) => sessions.get(id) };
      if (name === 'agents') return { get: (id) => agents.get(id) };
      if (name === 'sandboxPolicy') return { resolve: ({ session }) => ({ mode: session.mode ?? 'workspace-write' }) };
      if (name === 'permissionPresets') return { current: (session) => session.preset ?? session.mode, set: (session, preset) => { session.preset = preset; session.mode = preset === 'auto' ? 'danger-full-access' : preset; } };
      if (name === 'subagents') return { sendMessage: async (sender, parentId, content, opts) => { sent.push({ senderId: sender.id, parentId, text: content[0].text, opts }); return 'msg-' + sent.length; } };
      return undefined;
    },
  };
  const ledger = loadFromDisk ? null : new PermissionLedger({ now: () => clock.now });
  const service = new PermissionGuardService(ctx, { ledger, stateFile, now: () => clock.now });
  const exec = (agent = main, id = 'call-' + Math.random()) => ({ agent, callId: id, signal: new AbortController().signal });
  return { clock, approval, sessions, agents, sent, main, ctx, ledger, service, exec };
}

async function approveDirect(f, input, choice, outcome = 'allowed-once') {
  const promise = f.service.request(input, f.exec(f.main));
  await tick();
  const pending = f.service.snapshot('main').pendingUserRequests;
  assert.equal(pending.length, 1, 'the editable browser form is the waiting request');
  assert.equal(f.approval.count, 0, 'permission_request never opens the native two-button approval');
  const id = pending[0].id;
  const record = f.service.getRequest(id);
  assert.ok(record, 'request record is fetchable by the client');
  if (outcome === 'allowed-once') {
    const r = record.request;
    const defaults = r.grantType === 'count' ? { count: r.count } : r.grantType === 'time' ? { minutes: r.minutes, seconds: r.seconds } : {};
    f.service.decideFromUser(id, { approved: true, grantType: r.grantType, ...defaults, ...choice });
  } else if (outcome === 'rejected') {
    f.service.decideFromUser(id, { approved: false });
  } else {
    throw new Error('unsupported outcome in test helper: ' + outcome);
  }
  const result = await promise;
  return { result, id, record };
}

function addChild(f, { id = 'child', mode = 'workspace-write' } = {}) {
  const session = { id, header: { origin: 'subagent', parentSession: 'main', name: id }, mode, preset: mode };
  const agent = { id, session, injected: [], inject(m) { this.injected.push(m); } };
  f.sessions.set(id, session);
  f.agents.set(id, agent);
  return agent;
}

test('permission_request: user approval uses actual edited type/amount; count only drops on real escalations', async () => {
  const f = fixture();
  const requestPromise = f.service.request({ targetMode: 'danger-full-access', grantType: 'once', reason: 'Change a system setting outside the workspace' }, f.exec(f.main, 'req-1'));
  await tick();
  assert.equal(f.approval.count, 0, 'the plugin request does not use the native approval card');
  const pending = f.service.snapshot('main').pendingUserRequests;
  assert.equal(pending.length, 1);
  const id = pending[0].id;
  assert.equal(f.service.getRequest(id).relation, 'upgrade');
  // The model asked once; the user overrides it to 3 uses.
  f.service.decideFromUser(id, { approved: true, grantType: 'count', count: 3 });
  const result = await requestPromise;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'count');
  assert.equal(result.grant.remaining, 3);
  assert.match(result.message, /Permission request APPROVED/);
  assert.equal(f.service.snapshot('main').temporary.remaining, 3);
  assert.equal(f.sessions.get('main').mode, 'workspace-write', 'temporary grants do not mutate native baseline');

  // In-boundary work is not routed through claimEscalation at all.
  const reason = 'escalate sandbox to danger-full-access: system setting';
  const used = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'native-1', toolName: 'pwsh' });
  assert.equal(used.approved, true);
  assert.equal(used.kind, 'count');
  assert.equal(used.flash, true);
  assert.equal(used.remaining, 2);
  const snap = f.service.snapshot('main');
  assert.equal(snap.temporary.remaining, 2);
  assert.equal(snap.recentUses.at(-1).useId, 'native-1');
  assert.equal(snap.recentUses.at(-1).toolName, 'pwsh');
  assert.equal(snap.recentUses.at(-1).kind, 'count');
  assert.equal(snap.recentUses.at(-1).uses, 1);
  assert.equal(snap.recentUses.at(-1).total, 3);
  assert.equal(snap.recentUses.at(-1).remainingAfter, 2);
  assert.equal(snap.recentUses.at(-1).flash, true);
  const notices = f.service.drainNotices('main');
  assert.deepEqual(notices, [], 'an ordinary charged use is silent; remaining quota stays visible in the UI instead');
});

test('count warnings: one threshold/last-use reminder with top-up invitation, then silence on ordinary uses and a restored notice at exhaustion', async () => {
  const f = fixture();
  const result = (await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 5, reason: 'r' }, {})).result;
  assert.equal(result.ok, true);
  const reason = 'escalate sandbox to danger-full-access: x';
  for (let i = 1; i <= 4; i += 1) {
    const used = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'u' + i });
    assert.equal(used.approved, true);
  }
  const warn = f.service.drainNotices('main').join('\n');
  assert.match(warn, /1 of 5 temporary privileged uses remain \(20% or less of the original quota\)/);
  assert.match(warn, /only ONE temporary privileged use remains/);
  assert.equal((warn.match(/call permission_request again to request additional quota/g) ?? []).length, 2, 'both threshold and last-use sentences invite a top-up');
  assert.equal(warn.match(/^\[permission-guard\]/g)?.length, 1, 'one context message carries both sentences');
  assert.equal(f.service.snapshot('main').temporary.remaining, 1);
  const last = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'u5' });
  assert.equal(last.approved, true);
  assert.equal(last.effectiveMode, 'workspace-write');
  assert.equal(last.remaining, 0);
  assert.equal(f.service.snapshot('main').temporary, null);
  const ended = f.service.drainNotices('main').join('\n');
  assert.match(ended, /temporary permission quota is exhausted and has ended/);
  assert.match(ended, /original standing permission is restored/);
  assert.equal(f.service.drainNotices('main').length, 0, 'the end notice appears once, not on every later call');
  const denied = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'u6' });
  assert.equal(denied.approved, false);
  assert.equal(f.service.snapshot('main').effectiveMode, 'workspace-write');
});

test('one-shot pure ticket does not raise effective mode and is spent only by the first escalation', async () => {
  const f = fixture();
  const { result } = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'once', reason: 'one privileged write' }, {});
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'once');
  assert.equal(f.service.snapshot('main').effectiveMode, 'workspace-write');
  assert.equal(f.service.snapshot('main').onceTickets.length, 1);
  const reason = 'escalate sandbox to danger-full-access: write';
  const one = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'o1' });
  assert.equal(one.approved, true);
  assert.equal(one.kind, 'once');
  assert.equal(one.flash, true, 'one-shot use also flashes and is marked in the transcript');
  assert.equal(f.service.snapshot('main').onceTickets.length, 0);
  assert.equal(f.service.claimEscalation({ sessionId: 'main', reason, callId: 'o2' }).approved, false);
});

test('permanent and downgrade approvals switch the native preset; no warning logic lives in the host', async () => {
  const f = fixture();
  const perm = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'system-wide changes permanently' }, { grantType: 'permanent' });
  assert.equal(perm.result.ok, true);
  assert.equal(perm.result.kind, 'permanent');
  assert.equal(f.sessions.get('main').mode, 'danger-full-access');
  assert.equal(f.service.snapshot('main').baseMode, 'danger-full-access');
  assert.equal(f.service.snapshot('main').temporary, null);

  const lower = await approveDirect(f, { targetMode: 'workspace-write', grantType: 'permanent', reason: 'I no longer need full access' }, {});
  assert.equal(lower.result.ok, true);
  assert.equal(lower.result.kind, 'downgrade');
  assert.equal(f.sessions.get('main').mode, 'workspace-write');
  assert.equal(f.service.snapshot('main').baseMode, 'workspace-write');
});

test('reject, cancelled and unavailable outcomes never grant anything; already-at-base is a no-op', async () => {
  const f = fixture();
  const same = await f.service.request({ targetMode: 'workspace-write', grantType: 'count', count: 2, reason: 'r' }, f.exec());
  assert.equal(same.ok, false);
  assert.equal(same.status, 'already-at-base');
  assert.equal(f.approval.pending, null);

  const rej = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'r' }, {}, 'rejected');
  assert.equal(rej.result.ok, false);
  assert.equal(rej.result.status, 'rejected');
  assert.equal(f.service.snapshot('main').temporary, null);
  const cancelled = new AbortController();
  const pp = f.service.request({ targetMode: 'danger-full-access', grantType: 'once', reason: 'again' }, { agent: f.main, callId: 'cancelled-call', signal: cancelled.signal });
  await tick();
  assert.equal(f.service.snapshot('main').pendingUserRequests.length, 1);
  cancelled.abort();
  assert.equal((await pp).status, 'cancelled');
  assert.equal(f.service.snapshot('main').temporary, null);
});

test('timed grant only ticks during assistant-stream activity; threshold and last-30s reminders invite a top-up and expiry reports restored permission', async () => {
  const f = fixture();
  const { result } = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'time', minutes: 2, seconds: 0, reason: 'time-boxed maintenance' }, { grantType: 'time', minutes: 1, seconds: 40 });
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'time');
  assert.equal(f.ledger.get('main').grants[0].totalMs, 100_000);
  const snap0 = f.service.snapshot('main');
  assert.equal(snap0.temporary.remainingMs, 100_000);
  assert.equal(snap0.temporary.modelActive, false);

  // Wall time while waiting/idle is free.
  f.clock.now += 1_000_000;
  assert.equal(f.service.snapshot('main').temporary.presentRemainingMs, 100_000);

  f.service.onAssistantFrame(f.main, { type: 'start', attemptId: 'a1' });
  f.clock.now += 40_000;
  const live = f.service.snapshot('main');
  assert.equal(live.temporary.remainingMs, 100_000);
  assert.equal(live.temporary.presentRemainingMs, 60_000);
  // A native escalation during the timed grant is automatically approved and flagged, but consumes no time itself.
  assert.equal(f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: x', callId: 't1' }).approved, true);
  assert.equal(f.service.snapshot('main').temporary.used ?? f.service.snapshot('main').temporary.uses, 1);
  assert.equal(f.service.snapshot('main').recentUses.at(-1).flash, true);
  f.clock.now += 45_000; // 85 seconds used, 15 left
  f.service.onAssistantFrame(f.main, { type: 'end', attemptId: 'a1' });
  const injected = f.main.injected.map((m) => m.content[0].text).join('\n');
  assert.match(injected, /20% or less of its original quota remaining/);
  assert.match(injected, /15 seconds or less/);
  assert.equal((injected.match(/call permission_request again to request additional quota/g) ?? []).length, 2, 'both the 20% and final-30-second reminders invite a top-up');
  const injectedAtThreshold = f.main.injected.length;
  assert.equal(f.service.snapshot('main').temporary.remainingMs, 15_000);

  f.clock.now += 500_000; // idle again: free
  assert.equal(f.service.snapshot('main').temporary.remainingMs, 15_000);
  f.service.onAssistantFrame(f.main, { type: 'start', attemptId: 'a2' });
  f.clock.now += 15_000;
  f.service.onAssistantFrame(f.main, { type: 'end', attemptId: 'a2' });
  assert.equal(f.service.snapshot('main').temporary, null);
  assert.equal(f.service.snapshot('main').effectiveMode, 'workspace-write');
  assert.equal(f.main.injected.length, injectedAtThreshold + 1, 'expiry adds exactly one final notice');
  const expired = f.main.injected.at(-1).content[0].text;
  assert.match(expired, /temporary permission quota is exhausted and has ended/);
  assert.match(expired, /original standing permission is restored/);
  assert.equal(f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: x', callId: 't2' }).approved, false);
});

test('model self-revokes only unused count/time; wrong denial decisions do not clear it', async () => {
  const f = fixture();
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 4, reason: 'r' }, {});
  f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: x', callId: 'one' });
  assert.equal(f.service.snapshot('main').temporary.remaining, 3);
  const revoked = f.service.relinquish(f.exec());
  assert.equal(revoked.ok, true);
  assert.match(revoked.message, /discarded 3 unused uses/);
  assert.equal(f.service.snapshot('main').temporary, null);
  assert.equal(f.service.snapshot('main').effectiveMode, 'workspace-write');
  assert.equal(f.service.relinquish(f.exec()).status, 'nothing-to-revoke');
});

test('manual switch clears temporary quota and sets the new standing baseline', async () => {
  const f = fixture();
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 3, reason: 'r' }, {});
  const snap = await f.service.manualSwitch('main', 'read-only');
  assert.equal(f.sessions.get('main').mode, 'read-only');
  assert.equal(snap.baseMode, 'read-only');
  assert.equal(snap.temporary, null);
  assert.equal(f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: x' }).approved, false);
});

test('persistent ledger survives restart without charging idle downtime', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-test-'));
  const file = path.join(dir, 'ledger.json');
  try {
    const f = fixture({ stateFile: file });
    await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'time', minutes: 1, seconds: 0, reason: 'r' }, {});
    f.service.onAssistantFrame(f.main, { type: 'start', attemptId: 's' });
    f.clock.now += 20_000;
    f.service.onAssistantFrame(f.main, { type: 'end', attemptId: 's' });
    assert.equal(f.service.snapshot('main').temporary.remainingMs, 40_000);
    const f2 = fixture({ stateFile: file, loadFromDisk: true });
    f2.clock.now += 9_999_999;
    assert.equal(f2.service.snapshot('main').temporary.remainingMs, 40_000);
    assert.equal(f2.service.snapshot('main').temporary.modelActive, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('subagent requests go to the direct parent; parent within standing authority approves and rejects', async () => {
  const f = fixture({ mainMode: 'danger-full-access' });
  const child = addChild(f);
  const childPromise = f.service.request({ targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'edit a system file from the child' }, f.exec(child, 'child-call-1'));
  await tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].parentId, 'main');
  const id = /requestId: (pg-[^\n]+)/.exec(f.sent[0].text)[1];
  assert.match(f.sent[0].text, /You are the parent agent/);
  assert.equal(f.service.getRequest(id).state, 'waiting_parent');
  // A stranger can never review it.
  const stranger = { id: 'stranger', session: { id: 'stranger', header: {} } };
  const forbidden = await f.service.review(stranger, { requestId: id, decision: 'approve' }, f.exec(stranger, 's'));
  assert.equal(forbidden.status, 'forbidden');

  const reviewed = await f.service.review(f.main, { requestId: id, decision: 'approve' }, f.exec(f.main, 'review-1'));
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.status, 'approved');
  const result = await childPromise;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'count');
  assert.equal(result.grant.remaining, 2);
  assert.equal(f.service.snapshot('child').effectiveMode, 'danger-full-access');
  assert.equal(f.sessions.get('child').mode, 'workspace-write');
  assert.equal(f.service.snapshot('main').temporary, null, 'parent full baseline is not charged');
  const used = f.service.claimEscalation({ sessionId: 'child', reason: 'escalate sandbox to danger-full-access: file', callId: 'child-native-1' });
  assert.equal(used.approved, true);
  assert.equal(used.remaining, 1);

  const forbiddenOnce = await f.service.request({ targetMode: 'danger-full-access', grantType: 'once', reason: 'another system change' }, f.exec(child, 'child-call-once'));
  assert.equal(forbiddenOnce.ok, false);
  assert.equal(forbiddenOnce.status, 'increase-required');
  assert.equal(f.sent.length, 1, 'once is rejected before any parent review while a count grant is active');
  const second = f.service.request({ targetMode: 'danger-full-access', grantType: 'count', count: 1, reason: 'one more privileged operation' }, f.exec(child, 'child-call-2'));
  await tick();
  assert.match(f.sent[1].text, /quota TOP-UP/);
  assert.equal(f.service.getRequest(/requestId: (pg-[^\n]+)/.exec(f.sent[1].text)[1]).topUp, true);
  assert.equal(f.service.getRequest(/requestId: (pg-[^\n]+)/.exec(f.sent[1].text)[1]).topUpKind, 'count');
  const id2 = /requestId: (pg-[^\n]+)/.exec(f.sent[1].text)[1];
  const rejected = await f.service.review(f.main, { requestId: id2, decision: 'reject' }, f.exec(f.main, 'review-2'));
  assert.equal(rejected.ok, true);
  assert.equal(rejected.status, 'rejected');
  const denied = await second;
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 'rejected');
  assert.equal(f.service.snapshot('child').temporary.remaining, 1, 'rejection did not consume existing quota');
});

test('parent escalation reaches the editable user form and approval resolves the blocked child', async () => {
  const f = fixture({ mainMode: 'danger-full-access' });
  const child = addChild(f);
  const childPromise = f.service.request({ targetMode: 'danger-full-access', grantType: 'time', minutes: 2, seconds: 30, reason: 'long-running external cleanup' }, f.exec(child, 'child-escalate'));
  await tick();
  const id = /requestId: (pg-[^\n]+)/.exec(f.sent[0].text)[1];
  const reviewPromise = f.service.review(f.main, { requestId: id, decision: 'escalate_to_user' }, f.exec(f.main, 'parent-escalate'));
  await tick();
  assert.equal(f.service.getRequest(id).state, 'waiting_user');
  const pendingForUser = f.service.snapshot('main').pendingUserRequests;
  assert.equal(pendingForUser.length, 1);
  assert.equal(pendingForUser[0].id, id);
  assert.equal(f.service.getRequest(id).ownerId, 'child', 'the grant still belongs to the child');
  assert.equal(f.service.getRequest(id).transport, 'client');
  // The human changes the requested timed grant to two uses instead.
  f.service.decideFromUser(id, { approved: true, grantType: 'count', count: 2 });
  const reviewed = await reviewPromise;
  assert.equal(reviewed.ok, true);
  assert.equal(reviewed.status, 'approved');
  const result = await childPromise;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'count');
  assert.equal(result.grant.remaining, 2);
  assert.equal(f.service.snapshot('child').temporary.kind, 'count');
});

test('parent self-approval above its baseline is limited to its own temporary quota and deducted', async () => {
  const f = fixture();
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 3, reason: 'parent needs full access for several system operations' }, {});
  const child = addChild(f);
  const childPromise = f.service.request({ targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'child needs privileged install twice' }, f.exec(child, 'c1'));
  await tick();
  const id = /requestId: (pg-[^\n]+)/.exec(f.sent[0].text)[1];
  const approved = await f.service.review(f.main, { requestId: id, decision: 'approve' }, f.exec(f.main, 'r1'));
  assert.equal(approved.ok, true);
  assert.equal(approved.status, 'approved');
  const result = await childPromise;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'count');
  assert.equal(result.grant.remaining, 2);
  assert.equal(f.service.snapshot('main').temporary.remaining, 1, 'two uses were debited from parent');
  assert.equal(f.service.snapshot('child').temporary.remaining, 2);
  assert.match(f.service.drainNotices('main').join('\n'), /Allocated 2 uses of your Full access count quota/);

  const tooBig = f.service.request({ targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'needs more than parent has left' }, f.exec(child, 'c2'));
  await tick();
  const id2 = /requestId: (pg-[^\n]+)/.exec(f.sent[1].text)[1];
  const cannot = await f.service.review(f.main, { requestId: id2, decision: 'approve' }, f.exec(f.main, 'r2'));
  assert.equal(cannot.ok, false);
  assert.equal(cannot.status, 'requires_escalation');
  assert.equal(f.service.getRequest(id2).state, 'waiting_parent', 'child remains waiting so the parent can escalate or reject');
  assert.equal(f.service.snapshot('main').temporary.remaining, 1);
  // Parent chooses to escalate; the child already holds count quota, so this is a top-up and the user grants only one additional use instead of two.
  const esc = f.service.review(f.main, { requestId: id2, decision: 'escalate_to_user' }, f.exec(f.main, 'r3'));
  await tick();
  assert.equal(f.service.snapshot('main').pendingUserRequests[0].id, id2);
  f.service.decideFromUser(id2, { approved: true, grantType: 'count', count: 1 });
  const escResult = await esc;
  assert.equal(escResult.ok, true);
  const childResult = await tooBig;
  assert.equal(childResult.ok, true);
  assert.equal(childResult.kind, 'count');
  assert.equal(childResult.merged, true);
  assert.equal(childResult.grant.total, 3, 'one additional use was added to the child\'s original two');
  assert.equal(childResult.grant.remaining, 3, 'the child\'s untouched remainder was preserved');
  assert.equal(f.service.snapshot('main').temporary.remaining, 1, 'user-granted escalation does not debit parent');
});

test('approval policy never: Full access self-downgrade still reaches the user through the plugin snapshot transport', async () => {
  const f = fixture({ mainMode: 'danger-full-access' });
  f.approval.policy = 'never';
  const pending = f.service.request({ targetMode: 'workspace-write', grantType: 'permanent', reason: 'Stop modifying files outside the workspace' }, f.exec(f.main, 'downgrade-1'));
  await tick();
  assert.equal(f.approval.count, 0, 'native approval.request is never called under the never policy');
  const before = f.service.snapshot('main');
  assert.equal(before.pendingUserRequests.length, 1);
  const id = before.pendingUserRequests[0].id;
  assert.equal(id, f.service.getRequest(id).id);
  assert.equal(f.service.getRequest(id).transport, 'client');
  assert.equal(f.service.getRequest(id).relation, 'downgrade');
  f.service.decideFromUser(id, { approved: true });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.status, 'approved');
  assert.equal(result.kind, 'downgrade');
  assert.equal(f.main.session.preset, 'workspace-write');
  assert.equal(f.service.snapshot('main').baseMode, 'workspace-write');
  assert.equal(f.service.snapshot('main').pendingUserRequests.length, 0);
});

test('approval policy never: rejecting or aborting a client-transport request changes no permission', async () => {
  const f = fixture({ mainMode: 'danger-full-access' });
  f.approval.policy = 'never';
  const rejected = f.service.request({ targetMode: 'read-only', grantType: 'permanent', reason: 'Try a lower permission' }, f.exec(f.main, 'downgrade-2'));
  await tick();
  const first = f.service.snapshot('main').pendingUserRequests[0].id;
  f.service.decideFromUser(first, { approved: false });
  const r1 = await rejected;
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 'rejected');
  assert.equal(f.service.snapshot('main').baseMode, 'danger-full-access');
  assert.equal(f.main.session.preset, 'danger-full-access');

  const controller = new AbortController();
  const aborted = f.service.request({ targetMode: 'workspace-write', grantType: 'permanent', reason: 'Downgrade but cancel' }, { agent: f.main, callId: 'downgrade-3', signal: controller.signal });
  await tick();
  assert.equal(f.service.snapshot('main').pendingUserRequests.length, 1);
  controller.abort();
  const r2 = await aborted;
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 'cancelled');
  assert.equal(f.service.snapshot('main').baseMode, 'danger-full-access');
  assert.equal(f.service.snapshot('main').pendingUserRequests.length, 0);
  assert.equal(f.approval.count, 0);
});

test('one-shot redemption records its exact callId and flash without a success notice, and usage history survives a restart', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-uses-'));
  const file = path.join(dir, 'ledger.json');
  try {
    const f = fixture({ stateFile: file });
    const approved = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'once', reason: 'single system query' }, {});
    assert.equal(approved.result.ok, true);
    const used = f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: query', callId: 'tool-call-exact-id', toolName: 'pwsh' });
    assert.equal(used.approved, true);
    assert.equal(used.kind, 'once');
    assert.equal(used.flash, true, 'one-shot redemption also flashes the permission button');
    const entry = f.service.snapshot('main').recentUses.at(-1);
    assert.equal(entry.useId, 'tool-call-exact-id');
    assert.equal(entry.toolName, 'pwsh');
    assert.equal(entry.kind, 'once');
    assert.equal(entry.flash, true);
    assert.equal(entry.uses, 1);
    assert.deepEqual(f.service.drainNotices('main'), [], 'the yellow transcript mark is the feedback; no per-use context receipt is injected');
    const f2 = fixture({ stateFile: file, loadFromDisk: true });
    assert.equal(f2.service.useSequence, entry.seq);
    assert.deepEqual(f2.service.snapshot('main').recentUses, [entry], 'marks can be repainted after reload for the same callId');
    assert.equal(f2.service.snapshot('main').onceTickets.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('denial guidance asks once without a grant, then retries the exact call only when a temporary grant is active', async () => {
  const f = fixture();
  f.service.snapshot('main');
  const base = { kind: 'denied', mode: 'workspace-write', text: '[base sandbox guidance]' };
  assert.equal(f.service.guidanceFor('main', base), base, 'without a grant use the model-facing permission_request instruction unchanged');
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'run two outside commands' }, {});
  const guided = f.service.guidanceFor('main', base).text;
  assert.match(guided, /already have a pre-approved temporary grant/);
  assert.match(guided, /sandbox_permissions="danger-full-access"/);
  assert.match(guided, /consume one use atomically/);
  assert.doesNotMatch(guided, /permission_request exactly once/);
  f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: first', callId: 'guided-1', toolName: 'pwsh' });
  assert.match(f.service.guidanceFor('main', base).text, /1 of 2 danger-full-access uses remain/);
  f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: final', callId: 'guided-2', toolName: 'pwsh' });
  assert.equal(f.service.guidanceFor('main', base), base, 'exhausted grant restores the normal ask-once guidance');
});

test('user-facing cancel revokes every active temporary grant (count/once/time) without changing baseline or a permanent preset', async () => {
  const f = fixture();
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'once', reason: 'once for user cancel' }, {});
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 3, reason: 'count for user cancel' }, {});
  let snap = f.service.snapshot('main');
  assert.equal(snap.temporary.kind, 'count');
  assert.equal(snap.temporary.remaining, 3);
  assert.equal(snap.onceTickets.length, 1);
  const first = f.service.revokeTemporaryForUser('main');
  assert.equal(first.ok, true);
  assert.equal(first.status, 'revoked');
  assert.deepEqual(first.revoked.map((g) => g.kind).sort(), ['count', 'once']);
  assert.equal(first.effectiveBefore, 'danger-full-access');
  assert.equal(first.effectiveAfter, 'workspace-write');
  snap = f.service.snapshot('main');
  assert.equal(snap.temporary, null);
  assert.equal(snap.onceTickets.length, 0);
  assert.equal(snap.baseMode, 'workspace-write');
  assert.equal(snap.effectiveMode, 'workspace-write');
  assert.equal(first.snapshot.temporary, null);
  assert.equal(f.service.claimEscalation({ sessionId: 'main', reason: 'escalate sandbox to danger-full-access: after cancel', callId: 'after-user-cancel' }).approved, false);
  const again = f.service.revokeTemporaryForUser('main');
  assert.equal(again.ok, false);
  assert.equal(again.status, 'nothing-to-revoke');
  // Timed quota follows the same immediate path.
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'time', minutes: 1, seconds: 0, reason: 'time for user cancel' }, {});
  assert.equal(f.service.snapshot('main').temporary.kind, 'time');
  const timed = f.service.revokeTemporaryForUser('main');
  assert.equal(timed.ok, true);
  assert.equal(timed.revoked[0].kind, 'time');
  assert.equal(f.service.snapshot('main').temporary, null);
  // A permanent preset is not a temporary grant and must not be touched.
  await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'permanent', reason: 'permanent stays' }, {});
  const permanent = f.service.revokeTemporaryForUser('main');
  assert.equal(permanent.ok, false);
  assert.equal(f.service.snapshot('main').baseMode, 'danger-full-access');
});

test('count top-up uses the same tool, adds to remaining/total, forbids once, and is invited again at the 20% reminder', async () => {
  const f = fixture();
  const initial = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'count', count: 2, reason: 'two outside edits' }, {});
  assert.equal(initial.result.ok, true);
  const reason = 'escalate sandbox to danger-full-access: top-up';
  const firstUse = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'topup-use-1' });
  assert.equal(firstUse.approved, true);
  assert.equal(firstUse.remaining, 1);
  const lastUseReminder = f.service.drainNotices('main').join('\n');
  assert.match(lastUseReminder, /only ONE temporary privileged use remains/);
  assert.match(lastUseReminder, /call permission_request again to request additional quota/);

  const wrongKind = await f.service.request({ targetMode: 'danger-full-access', grantType: 'time', minutes: 1, seconds: 0, reason: 'try to switch kind' }, f.exec(f.main, 'topup-wrong-kind'));
  assert.equal(wrongKind.ok, false);
  assert.equal(wrongKind.status, 'increase-must-match');
  assert.equal(f.service.snapshot('main').pendingUserRequests.length, 0);
  const topupPromise = f.service.request({ targetMode: 'danger-full-access', grantType: 'count', count: 3, reason: 'three more outside edits' }, f.exec(f.main, 'topup-request'));
  await tick();
  const pending = f.service.snapshot('main').pendingUserRequests[0];
  assert.ok(pending);
  assert.equal(pending.topUpKind, 'count');
  const record = f.service.getRequest(pending.id);
  assert.equal(record.topUp, true);
  assert.equal(record.topUpKind, 'count');
  assert.equal(record.temporary.remaining, 1);
  assert.equal(record.relation, 'upgrade');
  assert.throws(() => f.service.decideFromUser(pending.id, { approved: true, grantType: 'once' }), (error) => error.code === 'TOPUP_INVALID_TYPE' && /one-shot/i.test(error.message));
  assert.equal(f.service.getRequest(pending.id).state, 'waiting_user', 'forbidden once choice leaves the top-up pending');
  f.service.decideFromUser(pending.id, { approved: true, grantType: 'count', count: 3 });
  const added = await topupPromise;
  assert.equal(added.ok, true);
  assert.equal(added.kind, 'count');
  assert.equal(added.merged, true);
  assert.equal(added.grant.total, 5);
  assert.equal(added.grant.remaining, 4);
  assert.match(added.message, /Quota ADDED/);
  assert.match(added.message, /not overwritten/);
  assert.match(added.message, /4 of 5 uses remain/);
  assert.equal(f.service.snapshot('main').temporary.uses, 1);
  assert.equal(f.service.drainNotices('main').length, 0);

  const secondUse = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'topup-use-2' });
  assert.equal(secondUse.remaining, 3);
  assert.equal(secondUse.message, '', 'ordinary use of topped-up quota is silent');
  const thirdUse = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'topup-use-3' });
  assert.equal(thirdUse.remaining, 2);
  assert.equal(thirdUse.message, '');
  assert.equal(f.service.drainNotices('main').length, 0);
  const fourthUse = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'topup-use-4' });
  assert.equal(fourthUse.remaining, 1);
  const threshold = f.service.drainNotices('main');
  assert.equal(threshold.length, 1, 'one context reminder at the threshold');
  assert.match(threshold[0], /1 of 5 temporary privileged uses remain \(20% or less of the original quota\)/);
  assert.match(threshold[0], /only ONE temporary privileged use remains/);
  assert.equal((threshold[0].match(/call permission_request again to request additional quota/g) ?? []).length, 2);
  const lastUse = f.service.claimEscalation({ sessionId: 'main', reason, callId: 'topup-use-5' });
  assert.equal(lastUse.remaining, 0);
  const ended = f.service.drainNotices('main');
  assert.equal(ended.length, 1);
  assert.match(ended[0], /exhausted and has ended/);
  assert.match(ended[0], /original standing permission is restored/);
  assert.equal(f.service.snapshot('main').temporary, null);
  assert.equal(f.service.snapshot('main').effectiveMode, 'workspace-write');
});

test('time top-up adds active milliseconds to the existing grant instead of overwriting and re-arms its safeguards', async () => {
  const f = fixture();
  const initial = await approveDirect(f, { targetMode: 'danger-full-access', grantType: 'time', minutes: 1, seconds: 40, reason: 'timed outside work' }, {});
  assert.equal(initial.result.ok, true);
  f.service.onAssistantFrame(f.main, { type: 'start', attemptId: 'time-topup-a' });
  f.clock.now += 70_000;
  f.service.onAssistantFrame(f.main, { type: 'end', attemptId: 'time-topup-a' });
  assert.equal(f.main.injected.length, 1, 'last-30-seconds warning is delivered once');
  assert.match(f.main.injected[0].content[0].text, /30 seconds or less/);
  assert.match(f.main.injected[0].content[0].text, /call permission_request again to request additional quota/);
  f.service.onAssistantFrame(f.main, { type: 'start', attemptId: 'time-topup-b' });
  f.clock.now += 10_000;
  f.service.onAssistantFrame(f.main, { type: 'end', attemptId: 'time-topup-b' });
  assert.equal(f.main.injected.length, 2, 'the 20% crossing adds one new reminder, not a per-use stream');
  assert.match(f.main.injected[1].content[0].text, /20% or less of its original quota remaining/);
  assert.match(f.main.injected[1].content[0].text, /call permission_request again to request additional quota/);
  assert.equal(f.service.snapshot('main').temporary.remainingMs, 20_000);

  const topupPromise = f.service.request({ targetMode: 'danger-full-access', grantType: 'time', minutes: 1, seconds: 0, reason: 'more thinking time' }, f.exec(f.main, 'time-topup-request'));
  await tick();
  const pending = f.service.snapshot('main').pendingUserRequests[0];
  assert.ok(pending);
  assert.equal(f.service.getRequest(pending.id).topUp, true);
  assert.equal(f.service.getRequest(pending.id).topUpKind, 'time');
  // The user may edit the increment; the model asked for 60s, the user grants 90s.
  f.service.decideFromUser(pending.id, { approved: true, grantType: 'time', minutes: 1, seconds: 30 });
  const added = await topupPromise;
  assert.equal(added.ok, true);
  assert.equal(added.kind, 'time');
  assert.equal(added.merged, true);
  assert.equal(added.grant.totalMs, 190_000);
  assert.equal(added.grant.remainingMs, 110_000);
  assert.equal(added.grant.id, initial.result.grant.id, 'the existing timed grant is extended, not replaced');
  assert.match(added.message, /Quota ADDED/);
  assert.match(added.message, /01:30 of additional active model time/);
  assert.match(added.message, /not overwritten/);
  assert.equal(f.service.snapshot('main').temporary.kind, 'time');
  assert.equal(f.service.snapshot('main').temporary.remainingMs, 110_000);
  assert.equal(f.service.snapshot('main').effectiveMode, 'danger-full-access');
  assert.equal(f.service.drainNotices('main').length, 0);
});
