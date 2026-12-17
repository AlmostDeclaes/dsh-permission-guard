import { formatDurationMs } from './protocol.js';

const PREFIX = '[permission-guard]';
export const TARGET_LABEL = Object.freeze({ 'read-only': 'Read Only', 'workspace-write': 'Workspace Write', 'danger-full-access': 'Full access' });

export function modeName(mode) {
  return TARGET_LABEL[mode] ?? mode;
}

export function requestKindText(request) {
  switch (request.grantType) {
    case 'once': return 'one-shot ticket';
    case 'count': return `${request.count} uses`;
    case 'time': return `${formatDurationMs(request.totalMs)} of model-generation time`;
    case 'permanent': return 'permanent switch';
    default: return request.grantType;
  }
}

export function grantTypeLabel(kind) {
  return { once: 'once', count: 'count', time: 'time', permanent: 'permanent' }[kind] ?? kind;
}

export function warningSentence(warning) {
  const topUp = 'If this is not enough, you may call permission_request again to request additional quota from the user.';
  switch (warning.kind) {
    case 'count80':
      return `Attention: ${warning.remaining} of ${warning.total} temporary privileged uses remain (20% or less of the original quota). ${topUp}`;
    case 'countLast':
      return `${warning.remaining === 1 ? 'Attention: only ONE temporary privileged use remains.' : `Attention: only ${warning.remaining} temporary privileged uses remain.`} ${topUp}`;
    case 'time80':
      return `Attention: the temporary timed permission has 20% or less of its original quota remaining (${formatDurationMs(warning.remainingMs)} of model-generation time). ${topUp}`;
    case 'time30':
      return `Attention: the temporary timed permission has ${Math.min(30, Math.ceil(warning.remainingMs / 1000))} seconds or less of model-generation time remaining. ${topUp}`;
    case 'exhausted':
      return 'The temporary permission quota is exhausted and has ended. Your original standing permission is restored; continue within your original permission. If wider access is still genuinely necessary, stop and submit a new permission_request; do not try to work around the restriction.';
    default:
      return '';
  }
}

export function warningsMessage(warnings) {
  const lines = warnings.map(warningSentence).filter(Boolean);
  return lines.length === 0 ? '' : `${PREFIX} ${lines.join(' ')}`;
}

/** One model-facing paragraph describing the newly granted permission and how to use it. */
export function activationMessage(result, owner, request, baseMode) {
  const lines = [];
  const target = request.targetMode;
  lines.push(`${PREFIX} Permission request APPROVED. Current base permission is ${modeName(baseMode)}.`);
  if (result.kind === 'permanent') {
    lines.push(`Permanently switched this session to ${modeName(target)}. It stays at this level until changed manually; it will not expire.`);
    return lines.join(' ');
  }
  const remaining = result.grant.kind === 'count'
    ? `${result.grant.remaining} of ${result.grant.total} uses remain`
    : result.grant.kind === 'time'
      ? `${formatDurationMs(result.grant.remainingMs)} of model-generation time remains (wall-clock time spent in tools, waiting, or idle is not charged)`
      : 'one single-use ticket is armed and expires after it is spent';
  if (result.merged === true) {
    const added = result.grant.kind === 'count' ? `${result.addedQuota} additional uses` : `${formatDurationMs(result.addedQuota)} of additional active model time`;
    lines.push(`Quota ADDED to the existing ${grantTypeLabel(result.grant.kind)} grant for ${modeName(target)}: ${added} were added to the previous total and remaining balance (not overwritten). ${remaining[0].toUpperCase()}${remaining.slice(1)}.`);
  } else {
    lines.push(`Grant type: ${grantTypeLabel(result.grant.kind)}. Granted target: ${modeName(target)}. ${remaining[0].toUpperCase()}${remaining.slice(1)}.`);
  }
  if (result.grant.kind === 'once') {
    lines.push(`The ticket is consumed only by the next operation that exceeds your original ${modeName(baseMode)} boundary; operations that already fit do not spend it.`);
  } else if (result.grant.kind === 'count') {
    lines.push(`Each operation that actually exceeds your original ${modeName(baseMode)} boundary consumes exactly one use. Operations that already fit inside ${modeName(baseMode)} do not consume a use.`);
  } else {
    lines.push(`The countdown runs only while you are actively generating/thinking, never during tool execution or while waiting for a person. Every privileged operation used under the timed grant counts as a full-access use and is marked for the user.`);
  }
  lines.push(`To use a temporary grant, pass sandbox_permissions="${target}" with a short justification to the native operation that needs wider access. The permission-guard grant answers that escalation automatically without asking the user again; the user must still approve any request not covered by your remaining grant. Do not attempt workarounds.`);
  if (target === 'workspace-write' && baseMode === 'read-only') lines.push('Use workspace-write only for workspace mutations; reads need no grant.');
  if (target === 'danger-full-access') lines.push('Only use Full access for operations that truly need to cross the original boundary; ordinary workspace reads/writes should omit sandbox_permissions and are free.');
  if (result.warnings?.length) lines.push(warningsMessage(result.warnings).replace(`${PREFIX} `, ''));
  return lines.join(' ');
}

export function requestDecisionMessage(decision, request, target) {
  if (decision !== 'approved') return `${PREFIX} Permission request was ${decision === 'rejected' ? 'REJECTED' : decision}. No permission or quota was granted; the original ${modeName(target)} restriction remains. Do not retry privileged work or look for a workaround. If the work is essential, explain to the user what access the task needs.`;
  return `${PREFIX} Permission request was approved.`;
}

export function parentRequestMessage(record, parentName) {
  const r = record.request;
  const lines = [
    `[permission-guard] A subagent permission request is waiting for your review.`,
    `requestId: ${record.id}`,
    `Requester: ${record.requesterName ?? record.ownerId}`,
    `Target permission: ${r.targetMode}`,
    `Requested grant: ${r.grantType}`,
  ];
  if (r.grantType === 'count') lines.push(`Requested count: ${r.count}`);
  if (r.grantType === 'time') lines.push(`Requested time: ${formatDurationMs(r.totalMs)}`);
  if (record.topUpKind) lines.push(`This is a quota TOP-UP: approved ${record.topUpKind} quota is ADDED to the child's active temporary grant; remaining quota is not overwritten. The one-shot choice is unavailable for a top-up.`);
  lines.push(`Reason: ${r.reason}`);
  lines.push(`You are the parent agent. Decide by calling the permission_review tool with {"requestId":"${record.id}","decision":"approve" | "reject" | "escalate_to_user"}. You may approve with a modified grant by adding grantType/count/minutes/seconds. You may approve yourself only within your own permission and available quota; if target exceeds your standing permission you can only allocate matching count/time from your active temporary quota, otherwise you must use escalate_to_user. The child is blocked until you decide.`);
  return lines.join('\n');
}
