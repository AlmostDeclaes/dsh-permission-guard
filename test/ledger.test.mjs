import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionLedger, LedgerError, normalizeMode, isWider } from '../lib/ledger.js';

function fixture(baseMode = 'workspace-write', start = 1_000) {
  const clock = { now: start };
  const ledger = new PermissionLedger({ now: () => clock.now });
  ledger.ensure('main', { baseMode });
  return { ledger, clock };
}

test('mode ordering and normalization', () => {
  assert.equal(normalizeMode('auto'), 'danger-full-access');
  assert.equal(isWider('workspace-write', 'read-only'), true);
  assert.equal(isWider('read-only', 'workspace-write'), false);
  assert.equal(isWider('danger-full-access', 'danger-full-access'), false);
  assert.throws(() => normalizeMode('root'), LedgerError);
});

test('count grant raises effective mode, only confirmed privileged operations cost one', () => {
  const { ledger, clock } = fixture();
  const added = ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 5 });
  assert.equal(added.merged, false);
  assert.equal(ledger.effectiveMode('main'), 'danger-full-access');
  assert.equal(ledger.snapshot('main').temporary.remaining, 5);

  // Reading/writing inside the original workspace boundary never calls consume.
  assert.equal(ledger.snapshot('main').temporary.remaining, 5);

  clock.now += 100;
  const used = ledger.consume('main', { needed: 'danger-full-access', useId: 'call-1' });
  assert.equal(used.charged, true);
  assert.equal(used.flash, true);
  assert.equal(used.grant.remaining, 4);
  assert.equal(used.effectiveAfter, 'danger-full-access');
  assert.deepEqual(used.warnings, []);
  assert.equal(ledger.snapshot('main').temporary.uses, 1);
  // Uses two and three have not crossed 80% yet.
  ledger.consume('main', { needed: 'danger-full-access' });
  ledger.consume('main', { needed: 'danger-full-access' });
  assert.equal(ledger.snapshot('main').temporary.remaining, 2);
  // Use four of five: exactly 80% consumed and only one remains.
  const warn = ledger.consume('main', { needed: 'danger-full-access' });
  assert.deepEqual(warn.warnings.map((warning) => warning.kind), ['count80', 'countLast']);
  assert.equal(warn.grant.remaining, 1);
});

test('consume ignores operations that fit the original boundary even while a grant is live', () => {
  const { ledger } = fixture('read-only');
  ledger.addGrant('main', { kind: 'count', target: 'workspace-write', total: 3 });
  // A read that still fits read-only is not an escalation.
  const read = ledger.consume('main', { needed: 'read-only' });
  assert.equal(read.charged, false);
  assert.equal(read.reason, 'within-base');
  assert.equal(ledger.snapshot('main').temporary.remaining, 3);
  // A workspace mutation crosses read-only and uses the workspace grant.
  const write = ledger.consume('main', { needed: 'workspace-write' });
  assert.equal(write.charged, true);
  assert.equal(write.grant.target, 'workspace-write');
  assert.equal(ledger.snapshot('main').temporary.remaining, 2);
});

test('count exhaustion restores the baseline and warns without charging twice for a duplicate use id', () => {
  const { ledger } = fixture('read-only');
  ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 2 });
  const first = ledger.consume('main', { needed: 'danger-full-access', useId: 'x' });
  assert.deepEqual(first.warnings.map((warning) => warning.kind), ['countLast']);
  const duplicate = ledger.consume('main', { needed: 'danger-full-access', useId: 'x' });
  assert.equal(duplicate.duplicate, true);
  assert.equal(ledger.snapshot('main').temporary.remaining, 1);
  const last = ledger.consume('main', { needed: 'danger-full-access', useId: 'y' });
  assert.equal(last.grant.remaining, 0);
  assert.equal(last.grant.status, 'exhausted');
  assert.deepEqual(last.warnings.map((warning) => warning.kind), ['exhausted']);
  assert.equal(last.effectiveBefore, 'danger-full-access');
  assert.equal(last.effectiveAfter, 'read-only');
  assert.equal(ledger.snapshot('main').temporary, null);
});

test('one-shot grants are tickets for the next over-boundary operation, not a standing mode switch', () => {
  const { ledger } = fixture('workspace-write');
  const added = ledger.addGrant('main', { kind: 'once', target: 'danger-full-access', total: 1 });
  assert.equal(added.effectiveAfter, 'workspace-write');
  assert.equal(ledger.snapshot('main').onceTickets.length, 1);
  // In-boundary work does not consume the ticket.
  assert.equal(ledger.consume('main', { needed: 'workspace-write' }).charged, false);
  assert.equal(ledger.snapshot('main').onceTickets.length, 1);
  // The first out-of-boundary operation redeems it and leaves no standing grant.
  const used = ledger.consume('main', { needed: 'danger-full-access', useId: 'once-use' });
  assert.equal(used.charged, true);
  assert.equal(used.grant.kind, 'once');
  assert.equal(used.flash, true);
  assert.equal(used.effectiveAfter, 'workspace-write');
  assert.equal(ledger.snapshot('main').onceTickets.length, 0);
  assert.equal(ledger.consume('main', { needed: 'danger-full-access' }).charged, false);
});

test('one-shot total of one cannot stand in for a count grant at a wider required target than it owns', () => {
  const { ledger } = fixture('read-only');
  ledger.addGrant('main', { kind: 'once', target: 'workspace-write', total: 1 });
  const no = ledger.consume('main', { needed: 'danger-full-access' });
  assert.equal(no.charged, false);
  assert.equal(ledger.snapshot('main').onceTickets.length, 1);
});

test('time decrements only while model is active, warns at 80 percent and final 30 seconds, then expires', () => {
  const { ledger, clock } = fixture('workspace-write', 0);
  ledger.addGrant('main', { kind: 'time', target: 'danger-full-access', total: 100_000 });
  // Model is not running: wall time passes for free.
  clock.now = 500_000;
  assert.equal(ledger.tickModelActive('main').warnings.length, 0);
  assert.equal(ledger.snapshot('main').temporary.remainingMs, 100_000);

  ledger.setModelActive('main', true, clock.now);
  clock.now += 50_000;
  let tick = ledger.tickModelActive('main', clock.now);
  assert.equal(tick.warnings.length, 0);
  assert.equal(ledger.snapshot('main').temporary.remainingMs, 50_000);
  // A privileged operation under a timed grant flashes but time controls expiry.
  const use = ledger.consume('main', { needed: 'danger-full-access' });
  assert.equal(use.charged, true);
  assert.equal(use.flash, true);
  assert.equal(ledger.snapshot('main').temporary.remainingMs, 50_000);

  clock.now += 30_000; // used 80/100 seconds -> 20 seconds remain
  tick = ledger.tickModelActive('main', clock.now);
  assert.deepEqual(tick.warnings.map((warning) => warning.kind), ['time80', 'time30']);
  assert.equal(ledger.snapshot('main').temporary.remainingMs, 20_000);

  // Tool execution/waiting is not charged: clock stopped.
  const stopped = ledger.setModelActive('main', false, clock.now);
  assert.equal(stopped.changed, false);
  clock.now += 1_000_000;
  assert.equal(ledger.snapshot('main').temporary.remainingMs, 20_000);
  assert.equal(ledger.snapshot('main').temporary.presentRemainingMs, 20_000);

  ledger.setModelActive('main', true, clock.now);
  clock.now += 20_000;
  tick = ledger.tickModelActive('main', clock.now);
  assert.equal(ledger.effectiveMode('main'), 'workspace-write');
  assert.ok(tick.warnings.some((warning) => warning.kind === 'exhausted'));
  assert.equal(ledger.snapshot('main').temporary, null);
  ledger.setModelActive('main', false, clock.now);
});

test('short timed grant emits the final-30-second reminder immediately without double warning', () => {
  const { ledger } = fixture('read-only', 0);
  const added = ledger.addGrant('main', { kind: 'time', target: 'workspace-write', total: 20_000 });
  assert.deepEqual(added.warnings.map((warning) => warning.kind), ['time30']);
  ledger.setModelActive('main', true, 0);
  const tick = ledger.tickModelActive('main', 5_000);
  assert.equal(tick.warnings.length, 0);
});

test('snapshot projects the live timed remainder while running, and persistence never charges downtime', () => {
  const { ledger, clock } = fixture('workspace-write', 0);
  ledger.addGrant('main', { kind: 'time', target: 'danger-full-access', total: 60_000 });
  ledger.setModelActive('main', true, 0);
  clock.now = 25_000;
  assert.equal(ledger.snapshot('main').temporary.remainingMs, 60_000); // not yet ticked
  assert.equal(ledger.snapshot('main').temporary.presentRemainingMs, 35_000);
  assert.equal(ledger.snapshot('main').temporary.modelActive, true);
  const saved = ledger.toJSON();
  assert.equal(saved.owners[0].modelActiveAt, null);
  clock.now = 10_000_000;
  const restored = PermissionLedger.fromJSON(saved, { now: () => clock.now });
  assert.equal(restored.snapshot('main').temporary.remainingMs, 60_000);
  assert.equal(restored.snapshot('main').temporary.modelActive, false);
  restored.setModelActive('main', true, clock.now);
  clock.now += 10_000;
  assert.equal(restored.setModelActive('main', false, clock.now).warnings.length, 0);
  assert.equal(restored.snapshot('main').temporary.remainingMs, 50_000);
});

test('same kind and target extend; a conflicting package supersedes unused balance', () => {
  const { ledger } = fixture('read-only', 0);
  ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 2 });
  const merged = ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 3, now: 1 });
  assert.equal(merged.merged, true);
  assert.equal(merged.grant.remaining, 5);
  ledger.consume('main', { needed: 'danger-full-access' });
  assert.equal(ledger.snapshot('main').temporary.remaining, 4);
  const replaced = ledger.addGrant('main', { kind: 'time', target: 'workspace-write', total: 60_000, now: 2 });
  assert.equal(replaced.effectiveBefore, 'danger-full-access');
  assert.equal(replaced.effectiveAfter, 'workspace-write');
  assert.equal(ledger.snapshot('main').temporary.kind, 'time');
  assert.equal(ledger.snapshot('main').grants, undefined);
  const old = ledger.get('main').grants[0];
  assert.equal(old.status, 'superseded');
});

test('self-revocation returns only count/time leftovers and restores baseline; once and permanent are not revocable', () => {
  const { ledger } = fixture('workspace-write', 0);
  ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 3 });
  ledger.consume('main', { needed: 'danger-full-access' });
  const revoked = ledger.revoke('main', { now: 10 });
  assert.equal(revoked.revoked.length, 1);
  assert.equal(revoked.revoked[0].kind, 'count');
  assert.equal(revoked.effectiveBefore, 'danger-full-access');
  assert.equal(revoked.effectiveAfter, 'workspace-write');
  assert.equal(revoked.baseMode, 'workspace-write');
  assert.equal(ledger.revoke('main'), null);
  ledger.setBaseMode('main', 'danger-full-access');
  assert.equal(ledger.revoke('main'), null);
  assert.equal(ledger.effectiveMode('main'), 'danger-full-access');
});

test('revocation leaves an already-owned one-shot ticket intact', () => {
  const { ledger } = fixture('workspace-write', 0);
  ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 2 });
  ledger.addGrant('main', { kind: 'once', target: 'danger-full-access', total: 1 });
  const result = ledger.revoke('main');
  assert.equal(result.effectiveAfter, 'workspace-write');
  assert.equal(ledger.snapshot('main').onceTickets.length, 1);
});

test('self-downgrade and manual base switches clear temporary capacity', () => {
  const { ledger } = fixture('workspace-write', 0);
  ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 2 });
  ledger.addGrant('main', { kind: 'once', target: 'danger-full-access', total: 1 });
  // Choosing a new base invalidates grants priced against the old base.
  const raised = ledger.setBaseMode('main', 'danger-full-access');
  assert.equal(raised.changed, true);
  assert.equal(raised.cleared.length, 2);
  assert.equal(ledger.effectiveMode('main'), 'danger-full-access');
  assert.equal(ledger.snapshot('main').onceTickets.length, 0);
  assert.equal(ledger.snapshot('main').temporary, null);
  // An approved self-downgrade changes the base directly.
  const changed = ledger.setBaseMode('main', 'read-only');
  assert.equal(changed.changed, true);
  assert.equal(changed.baseAfter, 'read-only');
  assert.equal(ledger.effectiveMode('main'), 'read-only');
});

test('invalid grants are rejected without mutating state', () => {
  const { ledger } = fixture('workspace-write');
  assert.throws(() => ledger.addGrant('main', { kind: 'count', target: 'workspace-write', total: 3 }), (error) => error.code === 'NOT_AN_UPGRADE');
  assert.throws(() => ledger.addGrant('main', { kind: 'count', target: 'danger-full-access', total: 0 }), (error) => error.code === 'INVALID_COUNT');
  assert.throws(() => ledger.addGrant('main', { kind: 'time', target: 'danger-full-access', total: 1.5 }), (error) => error.code === 'INVALID_TIME');
  assert.throws(() => ledger.addGrant('main', { kind: 'permanent', target: 'danger-full-access', total: 1 }), (error) => error.code === 'INVALID_KIND');
  assert.equal(ledger.get('main').grants.length, 0);
  assert.equal(ledger.effectiveMode('main'), 'workspace-write');
});
