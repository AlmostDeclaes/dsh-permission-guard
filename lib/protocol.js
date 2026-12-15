/**
 * Wire contract shared by the model tool, Host approval form, and ledger.
 * Kept dependency-free so it can be imported by Host code and unit tests.
 */
import { GRANT_KINDS, MODES } from './ledger.js';

export const REQUEST_TOOL_NAME = 'permission_request';
export const REVOKE_TOOL_NAME = 'permission_relinquish';
export const REVIEW_TOOL_NAME = 'permission_review';

export const MAX_COUNT = 1_000_000;
export const MAX_MINUTES = 24 * 60;
export const MAX_REASON_LENGTH = 2000;

export class RequestValidationError extends Error {
  constructor(code, message, issues = []) {
    super(message);
    this.name = 'RequestValidationError';
    this.code = code;
    this.issues = issues;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizedReason(value) {
  if (typeof value !== 'string') return { error: 'reason must be a non-empty string' };
  const reason = value.trim();
  if (reason.length === 0) return { error: 'reason must explain why this permission is needed' };
  if (reason.length > MAX_REASON_LENGTH) return { error: `reason must be at most ${MAX_REASON_LENGTH} characters` };
  return { value: reason };
}

function normalizeOperation(value) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw new RequestValidationError('INVALID_OPERATION', 'operation must be an object with tool and arguments');
  const tool = value.tool;
  if (typeof tool !== 'string' || !/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(tool)) {
    throw new RequestValidationError('INVALID_OPERATION', 'operation.tool must be a registered tool name');
  }
  const args = value.arguments === undefined ? {} : value.arguments;
  if (!isPlainObject(args)) throw new RequestValidationError('INVALID_OPERATION', 'operation.arguments must be a JSON object');
  return { tool, arguments: args };
}

function normalizeTimeParts(minutes, seconds) {
  const issues = [];
  const min = minutes === undefined || minutes === null ? 0 : minutes;
  const sec = seconds === undefined || seconds === null ? 0 : seconds;
  if (!Number.isSafeInteger(min) || min < 0 || min > MAX_MINUTES) issues.push(`minutes must be an integer from 0 to ${MAX_MINUTES}`);
  if (!Number.isSafeInteger(sec) || sec < 0 || sec > 59) issues.push('seconds must be an integer from 0 to 59');
  if (issues.length > 0) throw new RequestValidationError('INVALID_TIME', 'time request has invalid minutes or seconds', issues);
  const totalSeconds = min * 60 + sec;
  if (totalSeconds < 1) throw new RequestValidationError('INVALID_TIME', 'requested time must be at least one second');
  return { minutes: min, seconds: sec, totalSeconds, totalMs: totalSeconds * 1000 };
}

function normalizeCount(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_COUNT) {
    throw new RequestValidationError('INVALID_COUNT', `count must be an integer from 1 to ${MAX_COUNT}`);
  }
  return value;
}

/** Validate and normalize the arguments the model supplied to permission_request. */
export function parseRequestArguments(input) {
  if (!isPlainObject(input)) throw new RequestValidationError('INVALID_REQUEST', 'permission_request expects a JSON object');
  if (typeof input.targetMode !== 'string' || !MODES.includes(input.targetMode)) {
    throw new RequestValidationError('INVALID_TARGET', `targetMode must be one of ${MODES.join(', ')}`, ['Do not use auto as a requested target.']);
  }
  if (typeof input.grantType !== 'string' || !GRANT_KINDS.includes(input.grantType)) {
    throw new RequestValidationError('INVALID_GRANT_TYPE', `grantType must be one of ${GRANT_KINDS.join(', ')}`);
  }
  const reason = normalizedReason(input.reason);
  if (reason.error !== undefined) throw new RequestValidationError('INVALID_REASON', reason.error);
  const operation = normalizeOperation(input.operation);
  const request = { targetMode: input.targetMode, grantType: input.grantType, reason: reason.value, operation };
  if (input.grantType === 'count') {
    request.count = normalizeCount(input.count);
  } else if (input.grantType === 'time') {
    const parts = normalizeTimeParts(input.minutes, input.seconds);
    request.minutes = parts.minutes;
    request.seconds = parts.seconds;
    request.totalSeconds = parts.totalSeconds;
    request.totalMs = parts.totalMs;
  }
  return request;
}

/**
 * Validate a user's approval choice. The granted type is whatever the user
 * selected (not necessarily what the model requested), and count/time values
 * are the user's actual grant values.
 */
export function parseGrantOverride({ grantType, count, minutes, seconds }) {
  if (typeof grantType !== 'string' || !GRANT_KINDS.includes(grantType)) {
    throw new RequestValidationError('INVALID_GRANT_TYPE', `grantType must be one of ${GRANT_KINDS.join(', ')}`);
  }
  if (grantType === 'count') {
    const actual = normalizeCount(count);
    return { kind: 'count', total: actual, count: actual };
  }
  if (grantType === 'time') {
    const parts = normalizeTimeParts(minutes, seconds);
    return { kind: 'time', total: parts.totalMs, minutes: parts.minutes, seconds: parts.seconds, totalSeconds: parts.totalSeconds, totalMs: parts.totalMs };
  }
  return { kind: grantType };
}

export function formatDurationMs(ms) {
  const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

export function describeRequest(request) {
  const parts = [`target=${request.targetMode}`, `requested=${request.grantType}`];
  if (request.grantType === 'count') parts.push(`count=${request.count}`);
  if (request.grantType === 'time') parts.push(`time=${formatDurationMs(request.totalMs)} (${request.minutes}m${request.seconds}s)`);
  if (request.operation !== null) parts.push(`attached=${request.operation.tool}`);
  return parts.join('; ');
}

export function targetRelation(target, baseMode, effectiveMode = baseMode) {
  const rank = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 };
  if (target === baseMode && target === effectiveMode) return 'same';
  if (rank[target] < rank[effectiveMode]) return 'downgrade';
  if (target === baseMode) return 'same';
  if (target === effectiveMode && rank[target] > rank[baseMode]) return 'upgrade';
  return 'upgrade';
}

/** The warning gate is only for a permanent grant that increases access. */
export function needsPermanentWarning(target, baseMode, effectiveMode = baseMode) {
  if (targetRelation(target, baseMode, effectiveMode) !== 'upgrade') return false;
  return true;
}
