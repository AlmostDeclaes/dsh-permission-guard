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
  switch (warning.kind) {
    case 'count80':
      return `Attention: ${warning.total - warning.remaining} of ${warning.total} temporary privileged uses are consumed (80% threshold reached); ${warning.remaining} remain.`;
    case 'countLast':
      return warning.remaining === 1 ? 'Attention: only ONE temporary privileged use remains.' : `Attention: only ${warning.remaining} temporary privileged uses remain.`;
    case 'time80':
      return `Attention: the temporary timed permission has 20% or less remaining (${formatDurationMs(warning.remainingMs)} of model-generation time).`;
    case 'time30':
      return `Attention: the temporary timed permission has ${Math.min(30, Math.ceil(warning.remainingMs / 1000))} seconds or less of model-generation time remaining.`;
    case 'exhausted':
      return 'The temporary permission quota is exhausted. It is no longer active; continue within the original permission. If wider access is still genuinely necessary, stop and submit a new permission_request; do not try to work around the restriction.';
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
  lines.push(`Grant type: ${grantTypeLabel(result.grant.kind)}. Granted target: ${modeName(target)}. ${remaining[0].toUpperCase()}${remaining.slice(1)}.`);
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

export function usageMessage(consumed, snapshot, toolName, warnings) {
  if (!consumed?.charged) return '';
  const grant = consumed.grant;
  let summary;
  if (grant.kind === 'once') {
    summary = `This operation used the one-shot ${grant.target} ticket and it is now spent. It was marked for the user with a yellow temporary-permission indicator.`;
  } else if (consumed.flash) {
    summary = grant.kind === 'count'
      ? `This operation used 1 temporary privileged use (${grant.target}); ${grant.remaining} of ${grant.total} uses remain. It was marked for the user with a yellow Full access indicator.`
      : `This operation used the timed temporary ${grant.target} permission (counted as one privileged use and marked yellow for the user).`;
  } else {
    summary = 'Temporary permission was used.';
  }
  if (snapshot?.effectiveMode && consumed.effectiveAfter !== consumed.effectiveBefore) {
    summary += ` The grant ended; the effective permission is back to ${modeName(consumed.effectiveAfter)}.`;
  }
  if (snapshot?.temporary?.kind === 'time' && toolName) {
    const left = Math.max(0, snapshot.temporary.presentRemainingMs ?? snapshot.temporary.remainingMs);
    summary += ` Approximately ${formatDurationMs(left)} of active model time remains (tool execution is not charged).`;
  }
  const warn = warningsMessage(warnings);
  return `${PREFIX} ${summary}${warn ? ` ${warn.replace(`${PREFIX} `, '')}` : ''}`;
}

/**
 * One receipt for all privileged uses actually charged during one root call.
 * Intermediate balances are deliberately omitted: the model only needs the
 * total consumed here and the authoritative state after the last use.
 */
export function usageBatchMessage(receipts, { context = 'operation' } = {}) {
  if (!Array.isArray(receipts) || receipts.length === 0) return '';
  const count = receipts.length;
  const targets = [...new Set(receipts.map((receipt) => receipt?.target).filter(Boolean))];
  let summary = `This ${context} used ${count} temporary privileged use${count === 1 ? '' : 's'}${targets.length > 0 ? ` (${targets.join(', ')})` : ''}.`;

  const countReceipts = receipts.filter((receipt) => receipt?.kind === 'count');
  const onceReceipts = receipts.filter((receipt) => receipt?.kind === 'once');
  const timeReceipts = receipts.filter((receipt) => receipt?.kind === 'time');
  const lastCount = countReceipts.at(-1);
  if (lastCount !== undefined) {
    summary += ` ${Math.max(0, lastCount.remainingAfter)} of ${lastCount.total} uses remain.`;
  }
  for (const receipt of onceReceipts) {
    summary += ` The one-shot ${receipt.target} ticket is now spent.`;
  }
  const lastTime = timeReceipts.at(-1);
  if (lastTime !== undefined) {
    summary += Number.isFinite(lastTime.remainingMsAfter)
      ? ` ${formatDurationMs(Math.max(0, lastTime.remainingMsAfter))} of active model-generation time remains.`
      : ' The timed temporary permission was used.';
  }

  const last = receipts.at(-1);
  if (typeof last?.effectiveBefore === 'string' && typeof last?.effectiveAfter === 'string' && last.effectiveAfter !== last.effectiveBefore) {
    summary += ` The grant ended; the effective permission is back to ${modeName(last.effectiveAfter)}.`;
  }
  // Only final-state warnings are useful in a batch summary. Earlier per-use
  // thresholds would otherwise reveal intermediate balances we intentionally
  // collapse into the final remaining value.
  const finalWarnings = [...(lastCount?.warnings ?? []), ...(lastTime?.warnings ?? [])];
  const warn = warningsMessage(finalWarnings);
  return `${PREFIX} ${summary}${warn ? ` ${warn.replace(`${PREFIX} `, '')}` : ''}`;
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
  lines.push(`Reason: ${r.reason}`);
  lines.push(`You are the parent agent. Decide by calling the permission_review tool with {"requestId":"${record.id}","decision":"approve" | "reject" | "escalate_to_user"}. You may approve with a modified grant by adding grantType/count/minutes/seconds. You may approve yourself only within your own permission and available quota; if target exceeds your standing permission you can only allocate matching count/time from your active temporary quota, otherwise you must use escalate_to_user. The child is blocked until you decide.`);
  return lines.join('\n');
}
