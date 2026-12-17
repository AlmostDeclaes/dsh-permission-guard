/**
 * Permission grant ledger. Pure state machine, no DSH or Node-specific APIs.
 *
 * Invariants:
 * - baseMode is the standing permission the account falls back to.
 * - `count` and `time` grants raise the effective mode while they hold budget.
 * - `once` grants are one-shot tickets and never change the standing effective
 *   mode. They are redeemed only by the next operation that exceeds baseMode.
 * - `consume()` is called only after an operation has actually crossed the
 *   original permission boundary. Calls that fit inside baseMode never touch
 *   the ledger.
 * - A time grant loses milliseconds only through tick()/setModelActive(), which
 *   the Host drives exclusively from verified model-generation activity.
 */

export const MODES = Object.freeze(['read-only', 'workspace-write', 'danger-full-access']);
export const MODE_RANK = Object.freeze({ 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 });
export const GRANT_KINDS = Object.freeze(['once', 'count', 'time', 'permanent']);
export const THRESHOLDS = Object.freeze({ fraction: 0.8, lastCount: 1, lastMs: 30_000 });

export class LedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
  }
}

/** Normalize DSH's catalog vocabulary to the three modes that carry access rank. */
export function normalizeMode(mode) {
  if (mode === 'auto') return 'danger-full-access';
  if (MODES.includes(mode)) return mode;
  throw new LedgerError('INVALID_MODE', `unknown permission mode: ${String(mode)}`);
}

export function modeRank(mode) {
  return MODE_RANK[normalizeMode(mode)];
}

export function isWider(candidate, base) {
  return modeRank(candidate) > modeRank(base);
}

function initialGrantWarnings(grant) {
  const warnings = [];
  if (grant.kind === 'count' && grant.remaining === THRESHOLDS.lastCount) {
    grant.warnLast = true;
    warnings.push({ kind: 'countLast', grantId: grant.id });
  }
  if (grant.kind === 'time' && grant.remainingMs <= THRESHOLDS.lastMs) {
    grant.warnTime30 = true;
    warnings.push({ kind: 'time30', remainingMs: grant.remainingMs, grantId: grant.id });
  }
  return warnings;
}

export class PermissionLedger {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.owners = new Map();
    this.sequence = 0;
  }

  ensure(ownerId, { baseMode = 'workspace-write', parentId = null, label = null } = {}) {
    let owner = this.owners.get(ownerId);
    if (owner !== undefined) return owner;
    owner = {
      id: ownerId,
      parentId,
      label,
      baseMode: normalizeMode(baseMode),
      grants: [],
      modelActiveAt: null,
      skillInjected: false,
      createdAt: this.now(),
    };
    this.owners.set(ownerId, owner);
    return owner;
  }

  get(ownerId) {
    const owner = this.owners.get(ownerId);
    if (owner === undefined) throw new LedgerError('UNKNOWN_OWNER', `unknown permission account: ${ownerId}`);
    return owner;
  }

  has(ownerId) {
    return this.owners.has(ownerId);
  }

  effectiveMode(ownerId) {
    const owner = this.get(ownerId);
    let best = owner.baseMode;
    for (const grant of owner.grants) {
      if (grant.status !== 'active' || (grant.kind !== 'count' && grant.kind !== 'time')) continue;
      if (grant.kind === 'count' && grant.remaining <= 0) continue;
      if (grant.kind === 'time' && grant.remainingMs <= 0) continue;
      if (modeRank(grant.target) > modeRank(best)) best = grant.target;
    }
    return best;
  }

  activeTemporary(ownerId) {
    return this.get(ownerId).grants.find((grant) => grant.status === 'active' && (grant.kind === 'count' || grant.kind === 'time')) ?? null;
  }

  activeOnceTickets(ownerId) {
    return this.get(ownerId).grants.filter((grant) => grant.status === 'active' && grant.kind === 'once');
  }

  _nextId(owner, kind) {
    this.sequence += 1;
    return `${owner.id}:${kind}:${this.sequence}`;
  }

  _revokeGrant(grant, status, now) {
    if (grant.status !== 'active') return;
    grant.status = status;
    grant.closedAt = now;
    if (grant.kind === 'count') grant.remaining = 0;
    if (grant.kind === 'time') grant.remainingMs = 0;
  }

  /**
   * Change the standing baseline. Any manual permission switch or approved
   * permanent switch invalidates temporary capacities because they were priced
   * against the previous baseline.
   */
  setBaseMode(ownerId, mode, now = this.now()) {
    const owner = this.get(ownerId);
    const target = normalizeMode(mode);
    const effectiveBefore = this.effectiveMode(ownerId);
    const baseBefore = owner.baseMode;
    if (target === baseBefore) return { changed: false, baseBefore, effectiveBefore, effectiveAfter: effectiveBefore, cleared: [] };
    const cleared = owner.grants.filter((grant) => grant.status === 'active');
    for (const grant of cleared) this._revokeGrant(grant, 'superseded', now);
    owner.baseMode = target;
    return { changed: true, baseBefore, baseAfter: target, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId), cleared };
  }

  /** Drop every active temporary grant without changing the baseline. */
  clearActiveGrants(ownerId, status = 'superseded', now = this.now()) {
    const owner = this.get(ownerId);
    const cleared = owner.grants.filter((grant) => grant.status === 'active');
    for (const grant of cleared) this._revokeGrant(grant, status, now);
    return cleared;
  }

  /**
   * Add the temporary part of a user-approved request. `permanent` is handled
   * by setBaseMode after the caller has shown the required warning/approval.
   */
  addGrant(ownerId, { kind, target, total, now = this.now(), requestId = null }) {
    const owner = this.get(ownerId);
    const mode = normalizeMode(target);
    if (!['once', 'count', 'time'].includes(kind)) throw new LedgerError('INVALID_KIND', `not a temporary grant kind: ${String(kind)}`);
    if (!isWider(mode, owner.baseMode)) {
      throw new LedgerError('NOT_AN_UPGRADE', `grant target ${mode} does not exceed base mode ${owner.baseMode}`);
    }
    if (kind === 'count' && (!Number.isSafeInteger(total) || total < 1)) throw new LedgerError('INVALID_COUNT', 'count must be a positive safe integer');
    if (kind === 'time' && (!Number.isSafeInteger(total) || total < 1)) throw new LedgerError('INVALID_TIME', 'duration must be a positive whole number of milliseconds');

    // At most one count/time package is active. Same kind+target extends it;
    // a different package supersedes the old package (unused balance is lost).
    if (kind === 'count' || kind === 'time') {
      const effectiveBefore = this.effectiveMode(ownerId);
      const current = this.activeTemporary(ownerId);
      if (current !== null) {
        if (current.kind === kind && current.target === mode) {
          if (kind === 'count') {
            current.total += total;
            current.remaining += total;
            current.warn80 = false;
            current.warnLast = false;
          } else {
            current.totalMs += total;
            current.remainingMs += total;
            current.warn80 = false;
            current.warnTime30 = false;
          }
          current.extensionIds = [...(current.extensionIds ?? []), requestId].filter(Boolean);
          return { grant: current, merged: true, warnings: initialGrantWarnings(current), effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
        }
        this._revokeGrant(current, 'superseded', now);
      }
      const inserted = this._insertGrant(owner, { kind, target: mode, total, now, requestId });
      return { ...inserted, merged: false, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
    }

    const effectiveBefore = this.effectiveMode(ownerId);
    const inserted = this._insertGrant(owner, { kind, target: mode, total, now, requestId });
    return { ...inserted, merged: false, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
  }

  _insertGrant(owner, { kind, target, total, now, requestId }) {
    const grant = {
      id: this._nextId(owner, kind),
      kind,
      target,
      status: 'active',
      requestId,
      createdAt: now,
      ...(kind === 'count' ? { total, remaining: total, uses: 0, warn80: false, warnLast: false } : {}),
      ...(kind === 'time' ? { totalMs: total, remainingMs: total, uses: 0, warn80: false, warnTime30: false } : {}),
      ...(kind === 'once' ? { uses: 0 } : {}),
    };
    owner.grants.push(grant);
    const warnings = initialGrantWarnings(grant);
    return { grant, warnings };
  }

  /**
   * Mark one operation that truly used wider access than baseMode.
   * The host must only call this after determining the operation exceeded the
   * original boundary. Fitting work never calls consume(), so it costs nothing.
   */
  consume(ownerId, { now = this.now(), needed = null, useId = null } = {}) {
    const owner = this.get(ownerId);
    const effectiveBefore = this.effectiveMode(ownerId);
    const required = needed === null ? effectiveBefore : normalizeMode(needed);
    if (!isWider(required, owner.baseMode)) {
      return { charged: false, reason: 'within-base', warnings: [], flash: false, effectiveBefore, effectiveAfter: effectiveBefore, grant: null };
    }
    const eligible = owner.grants
      .filter((grant) => grant.status === 'active' && modeRank(grant.target) >= modeRank(required))
      .sort((a, b) => {
        const byTarget = modeRank(a.target) - modeRank(b.target);
        if (byTarget !== 0) return byTarget;
        const aTimed = a.kind === 'count' || a.kind === 'time' ? 0 : 1;
        const bTimed = b.kind === 'count' || b.kind === 'time' ? 0 : 1;
        if (aTimed !== bTimed) return aTimed - bTimed;
        return a.createdAt - b.createdAt || a.id.localeCompare(b.id);
      });
    const grant = eligible[0];
    if (grant === undefined) {
      return { charged: false, reason: 'no-grant', warnings: [], flash: false, effectiveBefore, effectiveAfter: effectiveBefore, grant: null };
    }

    if (useId !== null) {
      grant.useIds = grant.useIds ?? [];
      if (grant.useIds.includes(useId)) {
        return { charged: false, duplicate: true, warnings: [], flash: false, effectiveBefore, effectiveAfter: effectiveBefore, grant: null };
      }
      grant.useIds.push(useId);
      if (grant.useIds.length > 256) grant.useIds.splice(0, grant.useIds.length - 256);
    }

    grant.uses += 1;
    grant.lastUsedAt = now;
    const warnings = [];
    if (grant.kind === 'once') {
      grant.status = 'exhausted';
      grant.closedAt = now;
      return { charged: true, grant, warnings, flash: true, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
    }
    if (grant.kind === 'time') {
      return { charged: true, grant, warnings, flash: true, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
    }

    grant.remaining -= 1;
    if (grant.remaining <= 0) {
      grant.remaining = 0;
      grant.status = 'exhausted';
      grant.closedAt = now;
      warnings.push({ kind: 'exhausted', grantId: grant.id });
    } else {
      const used = grant.total - grant.remaining;
      if (!grant.warn80 && used * 5 >= grant.total * 4) {
        grant.warn80 = true;
        warnings.push({ kind: 'count80', grantId: grant.id, total: grant.total, remaining: grant.remaining });
      }
      if (!grant.warnLast && grant.remaining === THRESHOLDS.lastCount) {
        grant.warnLast = true;
        warnings.push({ kind: 'countLast', grantId: grant.id, total: grant.total, remaining: grant.remaining });
      }
    }
    return { charged: true, grant, warnings, flash: true, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
  }

  /**
   * Set aside part of one limited grant for a child agent. Only the owner's
   * count/time balance is debited; the child receives an independent grant at
   * its own (possibly narrower) target by the caller.
   */
  allocate(ownerId, { kind, target, amount, now = this.now() }) {
    const owner = this.get(ownerId);
    if (kind !== 'count' && kind !== 'time') throw new LedgerError('INVALID_KIND', 'only count/time quota can be allocated');
    const needed = normalizeMode(target);
    if ((kind === 'count' && (!Number.isSafeInteger(amount) || amount < 1)) || (kind === 'time' && (!Number.isSafeInteger(amount) || amount < 1))) {
      throw new LedgerError(kind === 'count' ? 'INVALID_COUNT' : 'INVALID_TIME', 'allocated amount must be a positive whole number');
    }
    const effectiveBefore = this.effectiveMode(ownerId);
    const grant = owner.grants.find((candidate) => candidate.status === 'active' && candidate.kind === kind && modeRank(candidate.target) >= modeRank(needed));
    if (grant === undefined) return { ok: false, reason: 'no-matching-quota', effectiveBefore, effectiveAfter: effectiveBefore };
    const available = kind === 'count' ? grant.remaining : grant.remainingMs;
    if (available < amount) return { ok: false, reason: 'insufficient-quota', available, effectiveBefore, effectiveAfter: effectiveBefore };
    const warnings = [];
    if (kind === 'count') {
      grant.remaining -= amount;
      grant.allocated = (grant.allocated ?? 0) + amount;
      if (grant.remaining === 0) {
        grant.status = 'exhausted';
        grant.closedAt = now;
        warnings.push({ kind: 'exhausted', grantId: grant.id });
      } else {
        const used = grant.total - grant.remaining;
        if (!grant.warn80 && used * 5 >= grant.total * 4) {
          grant.warn80 = true;
          warnings.push({ kind: 'count80', grantId: grant.id, total: grant.total, remaining: grant.remaining });
        }
        if (!grant.warnLast && grant.remaining === THRESHOLDS.lastCount) {
          grant.warnLast = true;
          warnings.push({ kind: 'countLast', grantId: grant.id, total: grant.total, remaining: grant.remaining });
        }
      }
    } else {
      grant.remainingMs -= amount;
      grant.allocatedMs = (grant.allocatedMs ?? 0) + amount;
      if (grant.remainingMs === 0) {
        grant.status = 'exhausted';
        grant.closedAt = now;
        warnings.push({ kind: 'exhausted', grantId: grant.id });
      } else {
        const used = grant.totalMs - grant.remainingMs;
        if (!grant.warn80 && used * 5 >= grant.totalMs * 4) {
          grant.warn80 = true;
          warnings.push({ kind: 'time80', grantId: grant.id, totalMs: grant.totalMs, remainingMs: grant.remainingMs });
        }
        if (!grant.warnTime30 && grant.remainingMs <= THRESHOLDS.lastMs) {
          grant.warnTime30 = true;
          warnings.push({ kind: 'time30', grantId: grant.id, remainingMs: grant.remainingMs });
        }
      }
    }
    return { ok: true, grant, amount, target: needed, warnings, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId) };
  }

  _tick(owner, deltaMs, now) {
    if (!Number.isFinite(deltaMs) || deltaMs <= 0) return { changed: false, warnings: [], effectiveBefore: this.effectiveMode(owner.id), effectiveAfter: this.effectiveMode(owner.id) };
    const effectiveBefore = this.effectiveMode(owner.id);
    const whole = Math.floor(deltaMs);
    const warnings = [];
    let ticked = false;
    for (const grant of owner.grants) {
      if (grant.status !== 'active' || grant.kind !== 'time') continue;
      ticked = true;
      grant.remainingMs = Math.max(0, grant.remainingMs - whole);
      grant.lastTickedAt = now;
      if (grant.remainingMs <= 0) {
        if (grant.status === 'active') {
          grant.status = 'exhausted';
          grant.closedAt = now;
          warnings.push({ kind: 'exhausted', grantId: grant.id });
        }
        continue;
      }
      const used = grant.totalMs - grant.remainingMs;
      if (!grant.warn80 && used * 5 >= grant.totalMs * 4) {
        grant.warn80 = true;
        warnings.push({ kind: 'time80', grantId: grant.id, totalMs: grant.totalMs, remainingMs: grant.remainingMs });
      }
      if (!grant.warnTime30 && grant.remainingMs <= THRESHOLDS.lastMs) {
        grant.warnTime30 = true;
        warnings.push({ kind: 'time30', grantId: grant.id, remainingMs: grant.remainingMs });
      }
    }
    return { changed: warnings.length > 0 || ticked, warnings, effectiveBefore, effectiveAfter: this.effectiveMode(owner.id) };
  }

  /**
   * Host calls this when verified model-generation activity starts/stops for an
   * owner. Waiting for tools, waiting for approval, idle time, and process
   * downtime never tick a grant.
   */
  setModelActive(ownerId, active, now = this.now()) {
    const owner = this.get(ownerId);
    if (active) {
      if (owner.modelActiveAt === null) owner.modelActiveAt = now;
      return { changed: false, warnings: [], effectiveBefore: this.effectiveMode(ownerId), effectiveAfter: this.effectiveMode(ownerId) };
    }
    if (owner.modelActiveAt === null) return { changed: false, warnings: [], effectiveBefore: this.effectiveMode(ownerId), effectiveAfter: this.effectiveMode(ownerId) };
    const delta = Math.max(0, now - owner.modelActiveAt);
    owner.modelActiveAt = null;
    return this._tick(owner, delta, now);
  }

  /** Charge elapsed active time up to `now` without stopping the clock. */
  tickModelActive(ownerId, now = this.now()) {
    const owner = this.get(ownerId);
    if (owner.modelActiveAt === null) return { changed: false, warnings: [], effectiveBefore: this.effectiveMode(ownerId), effectiveAfter: this.effectiveMode(ownerId) };
    const delta = Math.max(0, now - owner.modelActiveAt);
    if (delta === 0) return { changed: false, warnings: [], effectiveBefore: this.effectiveMode(ownerId), effectiveAfter: this.effectiveMode(ownerId) };
    owner.modelActiveAt = now;
    return this._tick(owner, delta, now);
  }

  /**
   * Model self-revocation. Only count/time leftovers may be surrendered;
   * once tickets are already single-use and permanent switches live in DSH's
   * own session events and are deliberately not revocable here.
   */
  revoke(ownerId, { grantId = null, now = this.now() } = {}) {
    const owner = this.get(ownerId);
    const effectiveBefore = this.effectiveMode(ownerId);
    const candidates = owner.grants.filter((grant) => grant.status === 'active' && (grant.kind === 'count' || grant.kind === 'time'));
    const revoked = [];
    for (const grant of candidates) {
      if (grantId !== null && grant.id !== grantId) continue;
      if (grantId === null && candidates.length > 1 && grant.kind !== 'time') continue;
      this._revokeGrant(grant, 'revoked', now);
      revoked.push(grant);
    }
    if (revoked.length === 0) return null;
    return { revoked, effectiveBefore, effectiveAfter: this.effectiveMode(ownerId), baseMode: owner.baseMode };
  }

  snapshot(ownerId, now = this.now()) {
    const owner = this.get(ownerId);
    const temporary = this.activeTemporary(ownerId);
    let activeSince = null;
    let presentRemainingMs = null;
    if (temporary?.kind === 'time') {
      activeSince = owner.modelActiveAt;
      const since = activeSince === null ? 0 : Math.max(0, now - activeSince);
      presentRemainingMs = Math.max(0, temporary.remainingMs - since);
    }
    return {
      ownerId: owner.id,
      parentId: owner.parentId,
      label: owner.label,
      baseMode: owner.baseMode,
      effectiveMode: this.effectiveMode(ownerId),
      temporary: temporary === null ? null : {
        id: temporary.id,
        kind: temporary.kind,
        target: temporary.target,
        ...(temporary.kind === 'count' ? { total: temporary.total, remaining: temporary.remaining, uses: temporary.uses } : {}),
        ...(temporary.kind === 'time' ? { totalMs: temporary.totalMs, remainingMs: temporary.remainingMs, presentRemainingMs, uses: temporary.uses, modelActive: owner.modelActiveAt !== null, runningSince: activeSince } : {}),
      },
      onceTickets: this.activeOnceTickets(ownerId).map((grant) => ({ id: grant.id, target: grant.target, createdAt: grant.createdAt })),
      running: owner.modelActiveAt !== null,
    };
  }

  toJSON() {
    return {
      sequence: this.sequence,
      owners: [...this.owners.values()].map((owner) => ({
        ...owner,
        // Model activity is an observed runtime fact, not durable state. Never
        // charge downtime after a restart.
        modelActiveAt: null,
      })),
    };
  }

  static fromJSON(data, { now = () => Date.now() } = {}) {
    const ledger = new PermissionLedger({ now });
    if (data === null || typeof data !== 'object') return ledger;
    if (Number.isSafeInteger(data.sequence) && data.sequence >= 0) ledger.sequence = data.sequence;
    for (const raw of Array.isArray(data.owners) ? data.owners : []) {
      if (raw === null || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
      const owner = {
        id: raw.id,
        parentId: raw.parentId ?? null,
        label: raw.label ?? null,
        baseMode: normalizeMode(raw.baseMode),
        grants: Array.isArray(raw.grants) ? raw.grants : [],
        modelActiveAt: null,
        skillInjected: raw.skillInjected === true,
        createdAt: raw.createdAt ?? now(),
      };
      ledger.owners.set(owner.id, owner);
    }
    return ledger;
  }
}
