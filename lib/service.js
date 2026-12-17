/**
 * Host permission broker: model tools, ephemeral approval state, parent review,
 * automatic native-escalation redemption, runtime clock and browser RPC.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PermissionLedger, LedgerError, modeRank, normalizeMode, MODES } from './ledger.js';
import { parseRequestArguments, parseGrantOverride, RequestValidationError, formatDurationMs, MAX_COUNT, MAX_MINUTES } from './protocol.js';
import { activationMessage, warningsMessage, requestDecisionMessage, parentRequestMessage, modeName } from './notices.js';

const REQUEST_REASON_PREFIX = 'permission-guard:request:';
const ESCALATION_RE = /^escalate sandbox to ([a-z-]+)(?: |$|:)/i;
const CHILD_TIMEOUT_MS = 30 * 60 * 1000;
const CLIENT_APPROVAL_TIMEOUT_MS = 30 * 60 * 1000;
const USAGE_HISTORY = 160;

export function escalationModeFromReason(reason) {
  if (typeof reason !== 'string') return null;
  const match = ESCALATION_RE.exec(reason);
  if (match === null || !MODES.includes(match[1].toLowerCase())) return null;
  return match[1].toLowerCase();
}

export function failure(code, message) {
  return { ok: false, error: { code, message, details: {} } };
}

export function success(value) {
  return { ok: true, value };
}

export class PermissionGuardService {
  constructor(ctx, { ledger = null, stateFile = null, now = () => Date.now() } = {}) {
    this.ctx = ctx;
    this.now = now;
    this.stateFile = stateFile;
    this._loadedUsageLog = [];
    this.ledger = ledger ?? this._loadLedger();
    this.requests = new Map();
    this.notices = new Map();
    this.fallbackSkillInjected = new Set();
    this.recentUses = this._loadedUsageLog;
    this.useSequence = this.recentUses.reduce((max, entry) => Number.isSafeInteger(entry?.seq) ? Math.max(max, entry.seq) : max, 0);
    this.activeStreams = new Map();
    this.injectedNoticeVersions = new Map();
  }

  _loadLedger() {
    if (this.stateFile !== null) {
      try {
        if (fs.existsSync(this.stateFile)) {
          const data = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
          const loaded = PermissionLedger.fromJSON(data, { now: this.now });
          this._loadedUsageLog = Array.isArray(data?.usageLog)
            ? data.usageLog.filter((entry) => entry !== null && typeof entry === 'object' && Number.isSafeInteger(entry.seq) && typeof entry.ownerId === 'string').slice(-USAGE_HISTORY)
            : [];
          return loaded;
        }
      } catch {
        // A corrupt optional state file must never unlock or crash permissions.
      }
    }
    return new PermissionLedger({ now: this.now });
  }

  save() {
    if (this.stateFile === null) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const temporary = this.stateFile + '.tmp-' + process.pid;
      fs.writeFileSync(temporary, JSON.stringify({ ...this.ledger.toJSON(), usageLog: this.recentUses }), 'utf8');
      fs.renameSync(temporary, this.stateFile);
    } catch {
      // Persistence is best-effort; an in-memory ledger is still authoritative.
    }
  }

  getSession(sessionId) {
    const sessions = this.ctx.get('sessions');
    return sessions?.get?.(sessionId);
  }

  actualMode(session) {
    try {
      const resolved = this.ctx.get('sandboxPolicy')?.resolve?.({ session })?.mode;
      if (typeof resolved === 'string') return normalizeMode(resolved);
    } catch {
      // Fall through to the preset.
    }
    try {
      const current = this.ctx.get('permissionPresets')?.current?.(session);
      if (typeof current === 'string') return normalizeMode(current);
    } catch {
      // Fall through to the conservative default.
    }
    return 'workspace-write';
  }

  ensureOwner(sessionId) {
    const session = this.getSession(sessionId);
    if (session === undefined) throw new LedgerError('UNKNOWN_SESSION', `session is not live: ${sessionId}`);
    const actual = this.actualMode(session);
    if (!this.ledger.has(sessionId)) {
      const header = session.header ?? {};
      this.ledger.ensure(sessionId, { baseMode: actual, parentId: header.parentSession ?? null, label: header.label ?? header.title ?? null });
      this.save();
    } else if (this.ledger.get(sessionId).baseMode !== actual) {
      // The native layer is authoritative. A change made outside this plugin
      // invalidates temporary capacity priced against the previous baseline.
      this.ledger.setBaseMode(sessionId, actual, this.now());
      this.save();
    }
    return this.ledger.get(sessionId);
  }

  /** Durable per-agent first-failure marker; survives plugin hot reload and DSH restarts. */
  claimSkillInjection(agentId) {
    let owner = null;
    if (this.ledger.has(agentId)) {
      owner = this.ledger.get(agentId);
    } else {
      try { owner = this.ensureOwner(agentId); } catch { /* non-ledger test/headless host: use memory fallback below */ }
    }
    if (owner !== null) {
      if (owner.skillInjected === true) return false;
      owner.skillInjected = true;
      this.save();
      return true;
    }
    if (this.fallbackSkillInjected.has(agentId)) return false;
    this.fallbackSkillInjected.add(agentId);
    return true;
  }

  async setSessionPreset(session, preset) {
    const presets = this.ctx.get('permissionPresets');
    if (presets === undefined) throw new LedgerError('PRESETS_UNAVAILABLE', 'permission preset service is unavailable');
    if (typeof presets.set === 'function') await presets.set(session, preset);
    else if (typeof presets.setPreset === 'function') await presets.setPreset({ sessionId: session.id, preset });
    else throw new LedgerError('PRESETS_UNAVAILABLE', 'permission preset service has no setter');
  }

  queueNotice(ownerId, text) {
    if (!text) return;
    const list = this.notices.get(ownerId) ?? [];
    list.push(text);
    this.notices.set(ownerId, list);
  }

  drainNotices(ownerId) {
    const list = this.notices.get(ownerId) ?? [];
    this.notices.delete(ownerId);
    return list;
  }

  snapshot(sessionId) {
    this.ensureOwner(sessionId);
    const snap = this.ledger.snapshot(sessionId, this.now());
    return {
      ...snap,
      revision: this.useSequence,
      recentUses: this.recentUses.filter((use) => use.ownerId === sessionId),
      pendingUserRequests: this._pendingClientRequests(sessionId),
      serverNow: this.now(),
    };
  }

  _recordUse(consumed, { ownerId, toolName = null, useId = null, target = null }) {
    this.useSequence += 1;
    const entry = {
      seq: this.useSequence,
      ownerId,
      toolName,
      useId,
      kind: consumed.grant.kind,
      target: consumed.grant.target,
      flash: consumed.flash === true,
      started: consumed.started === true,
      uses: consumed.grant.uses,
      ...(consumed.grant.kind === 'count' ? { total: consumed.grant.total, remainingAfter: consumed.grant.remaining } : {}),
      ...(consumed.grant.kind === 'time' ? { totalMs: consumed.grant.totalMs, remainingMsAfter: consumed.grant.remainingMs } : {}),
      at: consumed.grant.lastUsedAt ?? this.now(),
    };
    this.recentUses.push(entry);
    if (this.recentUses.length > USAGE_HISTORY) this.recentUses.splice(0, this.recentUses.length - USAGE_HISTORY);
    return entry;
  }

  _finishUse(consumed, { ownerId, toolName = null, useId = null }) {
    const entry = this._recordUse(consumed, { ownerId, toolName, useId });
    // Ordinary uses are recorded for the yellow transcript indicator and the
    // live button, never injected into model context. The ledger emits only
    // threshold/protective warnings (last 20%, last use/30s, exhausted).
    const warnings = Array.isArray(consumed.warnings) ? consumed.warnings : [];
    const message = warningsMessage(warnings);
    if (message) this.queueNotice(ownerId, message);
    this.save();
    return { ...consumed, message, snapshot: this.ledger.snapshot(ownerId, this.now()) };
  }

  /**
   * Called by the browser before answering a native sandbox escalation. Only a
   * real escalation of the sandbox ladder is eligible. It consumes the grant
   * at the moment access is actually granted, never for in-boundary work.
   */
  claimEscalation(input) {
    if (input === null || typeof input !== 'object') throw new RequestValidationError('INVALID_CLAIM', 'claim requires an object');
    const { sessionId, reason, callId = null, toolName = null } = input;
    if (typeof sessionId !== 'string') throw new RequestValidationError('INVALID_CLAIM', 'claim requires sessionId');
    const target = escalationModeFromReason(reason);
    if (target === null) return { approved: false, reason: 'not-sandbox-escalation' };
    this.ensureOwner(sessionId);
    const owner = this.ledger.get(sessionId);
    const useId = typeof callId === 'string' && callId.length > 0 ? callId : randomUUID();
    const consumed = this.ledger.consume(sessionId, { needed: target, useId, now: this.now() });
    if (!consumed.charged) return { approved: false, reason: consumed.reason ?? 'no-grant', effectiveMode: this.ledger.effectiveMode(sessionId) };
    const finished = this._finishUse(consumed, { ownerId: sessionId, toolName, useId });
    return { approved: true, target, kind: consumed.grant.kind, flash: consumed.flash, effectiveMode: consumed.effectiveAfter, remaining: consumed.grant.kind === 'count' ? consumed.grant.remaining : undefined, message: finished.message };
  }

  async manualSwitch(sessionId, preset) {
    if (typeof sessionId !== 'string' || typeof preset !== 'string') throw new RequestValidationError('INVALID_SWITCH', 'manual switch requires sessionId and preset');
    const session = this.getSession(sessionId);
    if (session === undefined) throw new LedgerError('UNKNOWN_SESSION', 'session is not live');
    const rankTarget = preset === 'auto' ? 'danger-full-access' : preset;
    if (!MODES.includes(rankTarget)) throw new RequestValidationError('INVALID_MODE', 'preset is not a permission mode');
    await this.setSessionPreset(session, preset);
    const stored = this.ledger.has(sessionId) ? this.ledger.get(sessionId).baseMode : null;
    if (stored === null) this.ledger.ensure(sessionId, { baseMode: rankTarget });
    else if (stored === rankTarget) this.ledger.clearActiveGrants(sessionId, 'superseded', this.now());
    else this.ledger.setBaseMode(sessionId, rankTarget, this.now());
    this.save();
    return this.snapshot(sessionId);
  }

  relinquish(exec) {
    const agent = exec?.agent;
    if (agent === undefined || typeof agent.id !== 'string') throw new RequestValidationError('NO_AGENT', 'permission_relinquish requires a calling agent');
    this.ensureOwner(agent.id);
    const before = this.ledger.snapshot(agent.id, this.now());
    const result = this.ledger.revoke(agent.id, { now: this.now() });
    if (result === null) {
      return { ok: false, status: 'nothing-to-revoke', message: '[permission-guard] There is no remaining count/time temporary quota to revoke. One-shot tickets are already single-use, and permanent changes cannot be revoked by the model.' };
    }
    this.save();
    const temp = before.temporary;
    const parts = [temp === null ? 'temporary quota' : temp.kind === 'count' ? `${temp.remaining} unused uses` : `${formatDurationMs(temp.remainingMs)} unused active time`];
    const survivors = this.ledger.snapshot(agent.id, this.now());
    const extra = survivors.onceTickets.length > 0 ? ' Already-owned one-shot tickets remain armed.' : '';
    return {
      ok: true,
      status: 'revoked',
      revoked: result.revoked.map((grant) => ({ id: grant.id, kind: grant.kind, target: grant.target })),
      effectiveBefore: result.effectiveBefore,
      effectiveAfter: result.effectiveAfter,
      baseMode: result.baseMode,
      message: `[permission-guard] Self-revocation succeeded: discarded ${parts.join(' and ')}. Your effective permission is now ${modeName(result.effectiveAfter)} (the original baseline ${modeName(result.baseMode)}).${extra} Do not use or attempt the revoked ${modeName(before.effectiveMode)} access again unless you submit a new request.`,
    };
  }

  /**
   * User-initiated immediate cancellation from the permission menu.
   * Clears every active temporary entitlement (once/count/time) without
   * touching the standing baseline or a permanent preset.
   */
  revokeTemporaryForUser(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) throw new RequestValidationError('INVALID_REVOKE', 'revokeTemporary requires sessionId');
    this.ensureOwner(sessionId);
    const before = this.ledger.snapshot(sessionId, this.now());
    if (before.temporary === null && before.onceTickets.length === 0) {
      return { ok: false, status: 'nothing-to-revoke', effectiveBefore: before.effectiveMode, effectiveAfter: before.effectiveMode, baseMode: before.baseMode, snapshot: this.snapshot(sessionId), message: '[permission-guard] There is no active temporary permission to revoke.' };
    }
    const cleared = this.ledger.clearActiveGrants(sessionId, 'revoked', this.now());
    this.save();
    const after = this.ledger.snapshot(sessionId, this.now());
    return {
      ok: true,
      status: 'revoked',
      revoked: cleared.map((grant) => ({ id: grant.id, kind: grant.kind, target: grant.target })),
      effectiveBefore: before.effectiveMode,
      effectiveAfter: after.effectiveMode,
      baseMode: after.baseMode,
      snapshot: this.snapshot(sessionId),
    };
  }

  // ---------- model-initiated requests ----------

  _overrideFor(req, args) {
    const grantType = args.grantType ?? req.grantType;
    let count = args.count;
    let minutes = args.minutes;
    let seconds = args.seconds;
    if (grantType === req.grantType) {
      if (count === undefined && req.grantType === 'count') count = req.count;
      if (minutes === undefined && req.grantType === 'time') minutes = req.minutes;
      if (seconds === undefined && req.grantType === 'time') seconds = req.seconds;
    }
    return parseGrantOverride({ grantType, count, minutes, seconds });
  }

  async request(input, exec) {
    const request = parseRequestArguments(input);
    const agent = exec?.agent;
    if (agent === undefined || typeof agent.id !== 'string') throw new RequestValidationError('NO_AGENT', 'permission_request requires a calling agent');
    const owner = this.ensureOwner(agent.id);
    const target = request.targetMode;
    if (target === owner.baseMode) {
      return { ok: false, status: 'already-at-base', message: `[permission-guard] Your standing permission is already ${modeName(target)}. No request was sent. Use permission_relinquish to revoke remaining limited quota, or work normally.` };
    }
    // While a count/time quota is active, the same tool requests a top-up.
    // Only the same kind and target is additive; the UI offers no one-shot
    // choice. A permanent request is still the ordinary upgrade path.
    const active = this.ledger.snapshot(agent.id, this.now()).temporary;
    let topUpKind = null;
    if (active !== null && request.grantType !== 'permanent') {
      if (request.grantType === 'once') {
        return { ok: false, status: 'increase-required', message: `[permission-guard] You already have an active temporary ${active.kind} grant for ${modeName(active.target)}. To add quota, call permission_request with grantType "${active.kind}" and targetMode "${active.target}" and the amount to add. A one-shot ticket cannot be used as a top-up.` };
      }
      if (request.grantType !== active.kind || target !== active.target) {
        return { ok: false, status: 'increase-must-match', message: `[permission-guard] You already have an active temporary ${active.kind} grant for ${modeName(active.target)}. A top-up must add the same kind at the same target: call permission_request with grantType "${active.kind}" and targetMode "${active.target}". If you need a different kind or target, relinquish the remaining temporary quota first or request a permanent switch.` };
      }
      topUpKind = active.kind;
    }
    const relation = modeRank(target) < modeRank(owner.baseMode) ? 'downgrade' : 'upgrade';
    const header = agent.session?.header ?? {};
    const isSubagent = header.origin === 'subagent' && typeof header.parentSession === 'string';
    const record = {
      id: 'pg-' + randomUUID(),
      ownerId: agent.id,
      requesterName: header.name ?? header.label ?? agent.id,
      toolName: 'permission_request',
      callId: exec.callId ?? null,
      request,
      relation,
      topUpKind,
      isSubagent,
      parentId: isSubagent ? header.parentSession : null,
      state: 'new',
      decision: null,
      createdAt: this.now(),
      settled: false,
      resolve: null,
      reject: null,
      timeout: null,
    };
    this.requests.set(record.id, record);
    if (isSubagent) return this._awaitParent(record, exec);
    return this._awaitUser(record, agent, exec);
  }

  _deniedResult(record, outcome, message = null) {
    record.outcome = outcome;
    record.state = outcome === 'allowed' ? 'done' : outcome;
    return {
      ok: false,
      status: outcome,
      requestId: record.id,
      targetMode: record.request.targetMode,
      message: message ?? requestDecisionMessage(outcome, record.request, record.request.targetMode),
    };
  }

  async _awaitUser(record, actingAgent, exec) {
    record.state = 'waiting_user';
    // A child request escalated by its parent is presented in the parent's conversation.
    record.userSessionId = actingAgent?.id ?? record.ownerId;
    // Model-requested grants always use the plugin's own editable form
    // through the snapshot transport. Native DSH approval is a plain
    // allow-once/reject card answered by the shipped approval plugin, so it
    // cannot carry the editable grant type/amount or bind its decision to
    // this ledger. The private form is the same path used under policy never.
    return this._awaitUserViaClient(record, actingAgent, exec);
  }

  async _awaitUserViaClient(record, actingAgent, exec) {
    record.userTransport = 'client';
    const outcome = await new Promise((resolve) => {
      let done = false;
      let timer = null;
      let onAbort = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        if (timer !== null) { clearTimeout(timer); timer = null; }
        if (onAbort !== null && exec?.signal !== undefined) exec.signal.removeEventListener('abort', onAbort);
        record.userResolve = null;
        resolve(value);
      };
      record.userResolve = finish;
      if (exec?.signal !== undefined) {
        if (exec.signal.aborted) { finish('cancelled'); return; }
        onAbort = () => finish('cancelled');
        exec.signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => finish('timed_out'), CLIENT_APPROVAL_TIMEOUT_MS);
      timer.unref?.();
    });
    if (outcome === 'allowed-once') {
      if (record.decision?.approved !== true) return this._deniedResult(record, 'rejected', '[permission-guard] Approval could not be confirmed by the permission form; nothing was granted.');
      try {
        return await this._applyApproved(record, record.decision, this.now());
      } catch (error) {
        record.state = 'error';
        return { ok: false, status: 'error', requestId: record.id, message: `[permission-guard] Failed to apply the approved request: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    if (outcome === 'timed_out') return this._deniedResult(record, 'timed_out', '[permission-guard] The permission request expired without a user decision; nothing was granted. Do not retry automatically.');
    return this._deniedResult(record, outcome === 'cancelled' ? 'cancelled' : 'rejected');
  }

  _pendingClientRequests(sessionId) {
    const pending = [];
    for (const record of this.requests.values()) {
      const presenter = record.userSessionId ?? record.ownerId;
      if (presenter !== sessionId || record.state !== 'waiting_user' || record.userTransport !== 'client' || record.settled) continue;
      pending.push({ id: record.id, requesterName: record.requesterName, relation: record.relation, targetMode: record.request.targetMode, topUpKind: record.topUpKind ?? null, createdAt: record.createdAt });
    }
    return pending;
  }

  async _applyApproved(record, decision, now) {
    const request = record.request;
    const target = request.targetMode;
    const session = this.getSession(record.ownerId);
    if (session === undefined) throw new LedgerError('UNKNOWN_SESSION', 'the requesting session is no longer live');
    const owner = this.ensureOwner(record.ownerId);
    const baseBefore = owner.baseMode;
    const baseRank = modeRank(baseBefore);
    const targetRank = modeRank(target);

    if (record.relation === 'downgrade') {
      if (baseRank <= targetRank) {
        record.state = 'approved';
        record.outcome = 'moot';
        return { ok: true, status: 'moot', requestId: record.id, message: `[permission-guard] The request was approved, but no change is needed: the standing permission is already ${modeName(baseBefore)}.` };
      }
      await this.setSessionPreset(session, target);
      this.ledger.setBaseMode(record.ownerId, target, now);
      record.state = 'approved';
      record.outcome = 'approved';
      this.save();
      return { ok: true, status: 'approved', kind: 'downgrade', requestId: record.id, targetMode: target, baseMode: target, message: `[permission-guard] The user approved self-downgrading the standing permission from ${modeName(baseBefore)} to ${modeName(target)}. Higher temporary grants were cleared. Work within ${modeName(target)} unless you request access again.` };
    }

    if (targetRank <= baseRank) {
      record.state = 'approved';
      record.outcome = 'moot';
      return { ok: true, status: 'moot', requestId: record.id, message: `[permission-guard] The request was approved, but no grant is needed: the standing permission is already ${modeName(baseBefore)}. No quota was added.` };
    }

    const choice = parseGrantOverride({
      grantType: decision.grantType ?? request.grantType,
      count: decision.count ?? request.count,
      minutes: decision.minutes ?? request.minutes,
      seconds: decision.seconds ?? request.seconds,
    });
    this._validateTopUpChoice(record, choice);
    if (choice.kind === 'permanent') {
      await this.setSessionPreset(session, target);
      this.ledger.setBaseMode(record.ownerId, target, now);
      record.state = 'approved';
      record.outcome = 'approved';
      this.save();
      const result = { ok: true, status: 'approved', kind: 'permanent', requestId: record.id, targetMode: target, baseMode: target, warnings: [] };
      result.message = activationMessage(result, this.ledger.get(record.ownerId), request, baseBefore);
      return result;
    }
    const added = this.ledger.addGrant(record.ownerId, { kind: choice.kind, target, total: choice.total, now, requestId: record.id });
    record.state = 'approved';
    record.outcome = 'approved';
    this.save();
    const result = { ok: true, status: 'approved', kind: choice.kind, grant: added.grant, warnings: added.warnings, requestId: record.id, targetMode: target, baseMode: baseBefore, effectiveMode: this.ledger.effectiveMode(record.ownerId), merged: added.merged, addedQuota: choice.total };
    result.message = activationMessage(result, this.ledger.get(record.ownerId), request, baseBefore);
    return result;
  }

  getRequest(requestId) {
    const record = this.requests.get(requestId);
    if (record === undefined) return null;
    const owner = this.ledger.has(record.ownerId) ? this.ledger.snapshot(record.ownerId, this.now()) : null;
    return {
      id: record.id,
      state: record.state,
      request: record.request,
      relation: record.relation,
      topUp: record.topUpKind !== null && record.topUpKind !== undefined,
      topUpKind: record.topUpKind ?? null,
      ownerId: record.ownerId,
      requesterName: record.requesterName,
      isSubagent: record.isSubagent,
      baseMode: owner?.baseMode ?? null,
      effectiveMode: owner?.effectiveMode ?? null,
      temporary: owner?.temporary ?? null,
      decided: record.decision !== null,
      decisionApproved: record.decision?.approved === true,
      transport: record.userTransport ?? 'native',
      createdAt: record.createdAt,
    };
  }

  decideFromUser(requestId, payload) {
    const record = this.requests.get(requestId);
    if (record === undefined) throw new RequestValidationError('UNKNOWN_REQUEST', 'permission request was not found or has expired');
    if (record.state !== 'waiting_user') throw new RequestValidationError('NOT_AWAITING_USER', 'this permission request is not waiting for user approval');
    if (record.decision !== null) return { recorded: true, approved: record.decision.approved };
    if (payload === null || typeof payload !== 'object' || typeof payload.approved !== 'boolean') throw new RequestValidationError('INVALID_DECISION', 'decision must contain approved:boolean');
    if (!payload.approved) {
      record.decision = { approved: false };
      if (record.userTransport === 'client') queueMicrotask(() => record.userResolve?.('rejected'));
      return { recorded: true, approved: false };
    }
    if (record.relation === 'upgrade') {
      const choice = parseGrantOverride({ grantType: payload.grantType, count: payload.count, minutes: payload.minutes, seconds: payload.seconds });
      this._validateTopUpChoice(record, choice);
      record.decision = { approved: true, grantType: choice.kind, ...(choice.kind === 'count' ? { count: choice.count } : {}), ...(choice.kind === 'time' ? { minutes: choice.minutes, seconds: choice.seconds } : {}) };
    } else {
      record.decision = { approved: true };
    }
    if (record.userTransport === 'client') queueMicrotask(() => record.userResolve?.(record.decision?.approved === true ? 'allowed-once' : 'rejected'));
    return { recorded: true, approved: true };
  }

  // ---------- parent / child delegation ----------

  _validateTopUpChoice(record, choice) {
    if (record.topUpKind === null || record.topUpKind === undefined) return;
    if (choice.kind === 'permanent') return;
    if (choice.kind === record.topUpKind) return;
    throw new RequestValidationError('TOPUP_INVALID_TYPE', choice.kind === 'once' ? 'A one-shot ticket cannot be chosen when increasing temporary quota; choose the active count/time kind to add quota.' : `The active temporary grant is ${record.topUpKind}; a top-up must add ${record.topUpKind} quota (or switch this session to permanent access).`);
  }

  async _awaitParent(record, exec) {
    record.state = 'waiting_parent';
    const agents = this.ctx.get('agents');
    const subagents = this.ctx.get('subagents');
    const parent = agents?.get?.(record.parentId);
    if (parent === undefined || subagents === undefined || typeof subagents.sendMessage !== 'function') {
      return this._deniedResult(record, 'unavailable', '[permission-guard] This subagent has no reachable parent agent for review. No permission was granted.');
    }
    const promise = new Promise((resolve, reject) => { record.resolve = resolve; record.reject = reject; });
    const cleanup = () => {
      if (record.timeout !== null) clearTimeout(record.timeout);
      record.timeout = null;
      if (record.abortCleanup) record.abortCleanup();
      record.abortCleanup = null;
    };
    const settleCleanup = () => cleanup();
    record.timeout = setTimeout(() => {
      if (record.settled) return;
      record.settled = true;
      record.state = 'timed_out';
      cleanup();
      record.reject(new Error('parent agent did not review the permission request in time; no permission was granted'));
    }, CHILD_TIMEOUT_MS);
    record.timeout.unref?.();
    if (exec.signal !== undefined) {
      const onAbort = () => {
        if (record.settled) return;
        record.settled = true;
        record.state = 'cancelled';
        cleanup();
        record.reject(new Error('permission request was cancelled'));
      };
      if (exec.signal.aborted) onAbort();
      else { exec.signal.addEventListener('abort', onAbort, { once: true }); record.abortCleanup = () => exec.signal.removeEventListener('abort', onAbort); }
    }
    try {
      await subagents.sendMessage(exec.agent, record.parentId, [{ type: 'text', text: parentRequestMessage(record) }], { ...(exec.signal === undefined ? {} : { signal: exec.signal }) });
    } catch (error) {
      if (!record.settled) {
        record.settled = true;
        record.state = 'error';
        cleanup();
        return { ok: false, status: 'unavailable', requestId: record.id, message: `[permission-guard] Could not deliver this request to the parent agent: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
    try {
      const result = await promise;
      settleCleanup();
      return result;
    } catch (error) {
      settleCleanup();
      return { ok: false, status: 'failed', requestId: record.id, message: `[permission-guard] Permission request was not approved: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  _settleChild(record, result) {
    if (record.settled) return;
    record.settled = true;
    record.result = result;
    if (record.timeout !== null) { clearTimeout(record.timeout); record.timeout = null; }
    if (record.abortCleanup) { record.abortCleanup(); record.abortCleanup = null; }
    record.resolve?.(result);
  }

  async _selfApprove(record, parentAgent, args, now) {
    const request = record.request;
    const target = request.targetMode;
    const child = this.ensureOwner(record.ownerId);
    const parentOwner = this.ensureOwner(parentAgent.id);
    const childSession = this.getSession(record.ownerId);
    const targetRank = modeRank(target);
    const childBaseRank = modeRank(child.baseMode);

    if (targetRank <= childBaseRank) {
      if (record.relation !== 'downgrade') {
        record.state = 'approved';
        return { ok: false, reason: 'not-escalation', message: `The child already has ${modeName(child.baseMode)} or wider. No grant is needed.` };
      }
      await this.setSessionPreset(childSession, target);
      this.ledger.setBaseMode(child.id, target, now);
      record.state = 'approved';
      record.outcome = 'approved';
      this.save();
      return { ok: true, result: { ok: true, status: 'approved', kind: 'downgrade', requestId: record.id, targetMode: target, baseMode: target, message: `[permission-guard] Your parent agent approved self-downgrading your standing permission from ${modeName(child.baseMode)} to ${modeName(target)}. Higher temporary grants were cleared.` } };
    }

    const choice = this._overrideFor(request, args);
    this._validateTopUpChoice(record, choice);
    const parentBaseRank = modeRank(parentOwner.baseMode);
    const childSessionName = modeName(target);
    if (targetRank <= parentBaseRank) {
      // Within the parent's own standing authority: no debit is needed.
      if (choice.kind === 'permanent') {
        await this.setSessionPreset(childSession, target);
        this.ledger.setBaseMode(child.id, target, now);
        const result = { ok: true, status: 'approved', kind: 'permanent', requestId: record.id, targetMode: target, baseMode: target, warnings: [] };
        result.message = activationMessage(result, this.ledger.get(child.id), request, child.baseMode);
        record.state = 'approved'; record.outcome = 'approved'; this.save();
        return { ok: true, result };
      }
      const added = this.ledger.addGrant(child.id, { kind: choice.kind, target, total: choice.total, now, requestId: record.id });
      record.state = 'approved'; record.outcome = 'approved'; this.save();
      const result = { ok: true, status: 'approved', kind: choice.kind, requestId: record.id, targetMode: target, baseMode: child.baseMode, grant: added.grant, warnings: added.warnings, effectiveMode: this.ledger.effectiveMode(child.id), merged: added.merged, addedQuota: choice.total };
      result.message = activationMessage(result, this.ledger.get(child.id), request, child.baseMode) + ` Your parent agent approved this grant from its own authority.`;
      return { ok: true, result };
    }

    // The target exceeds the parent's standing permission. It can only come
    // from the parent's own limited temporary pool, and only as the same kind.
    if (choice.kind !== 'count' && choice.kind !== 'time') {
      return { ok: false, reason: 'requires-escalation', message: `You cannot self-approve ${childSessionName} ${choice.kind} because it exceeds your standing permission ${modeName(parentOwner.baseMode)}. Use decision "escalate_to_user", or approve a count/time grant backed by your own active temporary quota.` };
    }
    const debit = this.ledger.allocate(parentAgent.id, { kind: choice.kind, target, amount: choice.total, now });
    if (!debit.ok) {
      return { ok: false, reason: debit.reason, message: `You do not have enough ${choice.kind} quota covering ${childSessionName} to allocate this (${debit.reason}). Use decision "escalate_to_user" or reject.` };
    }
    let added;
    try {
      added = this.ledger.addGrant(child.id, { kind: choice.kind, target, total: choice.total, now, requestId: record.id });
    } catch (error) {
      // Roll back the debit if the child grant cannot be created.
      const rollback = debit.grant;
      if (rollback !== undefined) {
        if (choice.kind === 'count') rollback.remaining += choice.total; else rollback.remainingMs += choice.total;
        if (rollback.status === 'exhausted') rollback.status = 'active';
      }
      throw error;
    }
    const amountText = choice.kind === 'count' ? `${choice.total} uses` : formatDurationMs(choice.total);
    const parentText = `${warningsMessage(debit.warnings)} Allocated ${amountText} of your ${modeName(target)} ${choice.kind} quota to subagent ${record.requesterName ?? record.ownerId}.`;
    this.queueNotice(parentAgent.id, `[permission-guard] ${parentText.replace(/^\[permission-guard\]\s*/, '')}`);
    record.state = 'approved'; record.outcome = 'approved'; this.save();
    const result = { ok: true, status: 'approved', kind: choice.kind, requestId: record.id, targetMode: target, baseMode: child.baseMode, grant: added.grant, warnings: added.warnings, effectiveMode: this.ledger.effectiveMode(child.id), merged: added.merged, addedQuota: choice.total };
    result.message = activationMessage(result, this.ledger.get(child.id), request, child.baseMode) + ` Your parent agent approved this grant by allocating ${amountText} from its own temporary quota.`;
    return { ok: true, result };
  }

  async review(actingAgent, args, exec) {
    if (actingAgent === undefined || typeof actingAgent.id !== 'string') return { ok: false, status: 'error', message: 'permission_review requires the parent agent as caller.' };
    if (args === null || typeof args !== 'object' || typeof args.requestId !== 'string') return { ok: false, status: 'invalid', message: 'requestId is required.' };
    if (!['approve', 'reject', 'escalate_to_user'].includes(args.decision)) return { ok: false, status: 'invalid', message: 'decision must be approve, reject, or escalate_to_user.' };
    const record = this.requests.get(args.requestId);
    if (record === undefined) return { ok: false, status: 'not-found', message: 'That permission request is unknown or has already been settled.' };
    if (!record.isSubagent || record.parentId !== actingAgent.id) return { ok: false, status: 'forbidden', message: 'Only the direct parent agent may review this request.' };
    if (record.state !== 'waiting_parent' || record.settled) return { ok: false, status: 'already-settled', message: `This request is no longer waiting for parent review (state: ${record.state}).` };

    if (args.decision === 'reject') {
      const result = this._deniedResult(record, 'rejected');
      this._settleChild(record, result);
      return { ok: true, status: 'rejected', message: 'You rejected the subagent permission request; the child has been notified.' };
    }
    if (args.decision === 'approve') {
      try {
        const approved = await this._selfApprove(record, actingAgent, args, this.now());
        if (!approved.ok) return { ok: false, status: 'requires_escalation', message: approved.message, detail: approved.reason, stillPending: true };
        this._settleChild(record, approved.result);
        return { ok: true, status: 'approved', message: 'You approved the subagent permission request; the child has been notified.' };
      } catch (error) {
        if (record.state === 'approved') record.state = 'waiting_parent';
        return { ok: false, status: 'error', message: `Could not self-approve: ${error instanceof Error ? error.message : String(error)}` };
      }
    }

    // escalate_to_user: keep child blocked, move the record to user review.
    record.state = 'waiting_user';
    const result = await this._awaitUser(record, actingAgent, exec);
    this._settleChild(record, result);
    if (result.ok) {
      return { ok: true, status: 'approved', message: `You escalated the request to the user, who approved it; the child has been notified. ${result.message ?? ''}`.trim() };
    }
    return { ok: true, status: result.status === 'cancelled' ? 'cancelled' : result.status === 'unavailable' ? 'unavailable' : 'rejected', message: `You escalated the request to the user; it was not approved (${result.status}). The child has been notified.` };
  }

  // ---------- model-generation clock ----------

  _agentFor(id) {
    return this.ctx.get('agents')?.get?.(id);
  }

  setStreamActive(agent, active, attemptId) {
    if (agent === undefined || typeof agent.id !== 'string' || !this.ledger.has(agent.id)) return null;
    const owner = this.ledger.get(agent.id);
    if (!owner.grants.some((grant) => grant.kind === 'time' && grant.status === 'active')) return null;
    let set = this.activeStreams.get(agent.id);
    if (set === undefined) { set = new Set(); this.activeStreams.set(agent.id, set); }
    if (active) {
      set.add(attemptId);
      if (set.size === 1) return this.ledger.setModelActive(agent.id, true, this.now());
      return null;
    }
    set.delete(attemptId);
    if (set.size !== 0) return null;
    return this.ledger.setModelActive(agent.id, false, this.now());
  }

  onAssistantFrame(agent, frame) {
    if (agent === undefined || frame === null || typeof frame !== 'object') return;
    if (frame.type === 'start') {
      this.setStreamActive(agent, true, frame.attemptId ?? 'default');
    } else if (frame.type === 'end') {
      const result = this.setStreamActive(agent, false, frame.attemptId ?? 'default');
      if (result !== null) this._deliverTimeFeedback(agent, result);
    }
  }

  _deliverTimeFeedback(agent, result) {
    if (result?.changed) this.save();
    if (result.warnings.length > 0 && typeof agent.inject === 'function') {
      try {
        agent.inject({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: warningsMessage(result.warnings) }], source: { kind: 'permission-guard' } });
      } catch {
        this.queueNotice(agent.id, warningsMessage(result.warnings));
      }
    }
  }

  flushTimeWarnings(agent) {
    if (agent === undefined || typeof agent.id !== 'string' || !this.ledger.has(agent.id)) return;
    if ((this.activeStreams.get(agent.id)?.size ?? 0) === 0) return;
    this._deliverTimeFeedback(agent, this.ledger.tickModelActive(agent.id, this.now()));
  }

  stopAgent(agentId) {
    const set = this.activeStreams.get(agentId);
    if (set !== undefined) { set.clear(); this.activeStreams.delete(agentId); }
    if (this.ledger.has(agentId)) {
      const result = this.ledger.setModelActive(agentId, false, this.now());
      const agent = this._agentFor(agentId);
      if (agent !== undefined) this._deliverTimeFeedback(agent, result);
      else if (result.warnings.length > 0) this.queueNotice(agentId, warningsMessage(result.warnings));
    }
  }

  // ---------- guidance for native sandbox denials ----------

  guidanceFor(agentId, baseGuidance) {
    if (!this.ledger.has(agentId)) return baseGuidance;
    const owner = this.ledger.get(agentId);
    if (baseGuidance?.kind === 'denied' || baseGuidance?.kind === 'blocked') {
      const effective = this.ledger.effectiveMode(agentId);
      const ticket = this.ledger.activeOnceTickets(agentId).find((grant) => modeRank(grant.target) >= modeRank(baseGuidance.mode === 'workspace-write' ? 'danger-full-access' : baseGuidance.mode));
      if (ticket !== undefined) {
        return { ...baseGuidance, text: `[permission-guard] The sandbox denied this call in ${baseGuidance.mode} mode. Do not try other tools or paths. You already hold a one-shot ${ticket.target} ticket for this exact boundary: retry this exact operation once now with sandbox_permissions="${ticket.target}" and a short justification. Do not call permission_request again before using it. That ticket will be spent by the retry and does not change your standing permission.` };
      }
      const snap = this.ledger.snapshot(agentId, this.now());
      if (snap.temporary !== null && modeRank(snap.temporary.target) > modeRank(owner.baseMode)) {
        if (snap.temporary.kind === 'count') {
          return { ...baseGuidance, text: `[permission-guard] The sandbox denied this call in ${baseGuidance.mode} mode. Do not try other tools or paths. You already have a pre-approved temporary grant: ${snap.temporary.remaining} of ${snap.temporary.total} ${snap.temporary.target} uses remain. Retry this exact operation once now with sandbox_permissions="${snap.temporary.target}" and a short justification; permission-guard will consume one use atomically and answer the escalation automatically, without another user prompt. Do not call permission_request again while this grant covers the retry. In-boundary work does not need this field and is not charged.` };
        }
        return { ...baseGuidance, text: `[permission-guard] The sandbox denied this call in ${baseGuidance.mode} mode. Do not try other tools or paths. You already have a pre-approved timed ${snap.temporary.target} grant (${formatDurationMs(snap.temporary.presentRemainingMs ?? snap.temporary.remainingMs)} active model time left). Retry this exact operation once now with sandbox_permissions="${snap.temporary.target}" and a short justification; permission-guard will consume one use and answer automatically without charging model time for the tool. Do not call permission_request again while this grant covers the retry. This privileged operation will be marked as a temporary permission use.` };
      }
    }
    return baseGuidance;
  }
}
