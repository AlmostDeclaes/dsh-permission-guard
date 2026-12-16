/**
 * Model-facing follow-up notices for the real DSH sandbox/approval protocol.
 * Keep these strings aligned with @deepseek-ai/dsh-sandbox and dsh-tool-*.
 */
import { randomUUID } from 'node:crypto';

export const NOTICE_SOURCE_KIND = 'permission-guard';

const DENIAL = /\[sandbox: file access denied under (read-only|workspace-write|danger-full-access) mode\]/i;
const ESCALATION_HINT = /\[sandbox: escalation available\b/i;
const REJECTED = /\b(?:SANDBOX_ESCALATION_REJECTED|APPROVAL_REJECTED)\b|the user rejected escalating this (?:command|operation) to "[^"]+"; it stays denied|the user rejected tool "[^"]+"/i;
const CANCELLED = /\b(?:SANDBOX_ESCALATION_CANCELLED|APPROVAL_CANCELLED)\b|approval for escalating to "[^"]+" was cancelled|approval for tool "[^"]+" was cancelled/i;
const UNAVAILABLE = /\b(?:SANDBOX_ESCALATION_UNAVAILABLE|APPROVAL_UNAVAILABLE)\b|sandbox escalation to "[^"]+" requires approval, but no approval channel is available|tool "[^"]+" requires approval, but no approval channel is available/i;
const REJECTED_CODES = new Set(['SANDBOX_ESCALATION_REJECTED', 'APPROVAL_REJECTED']);
const CANCELLED_CODES = new Set(['SANDBOX_ESCALATION_CANCELLED', 'APPROVAL_CANCELLED']);
const UNAVAILABLE_CODES = new Set(['SANDBOX_ESCALATION_UNAVAILABLE', 'APPROVAL_UNAVAILABLE']);

/**
 * DSH hands tools/post-execute a canonical ToolExecutionResult. Only a failed
 * result can describe a permission denial: successful read/grep/test output
 * may legitimately quote the same markers and must never trigger guidance.
 */
function failureTextOf(result) {
  if (result === null || typeof result !== 'object' || result.isError !== true) return '';
  const failure = result.error;
  if (failure === null || typeof failure !== 'object' || typeof failure.message !== 'string') return '';
  return failure.message;
}

function failureCodeOf(result) {
  const code = result?.error?.info?.code;
  return typeof code === 'string' ? code : '';
}

/**
 * Turn one settled tool result into a stronger, immediate model instruction.
 * Returns null for every ordinary/benign result.
 */
export function guidanceForResult(result) {
  const text = failureTextOf(result);
  if (text.length === 0) return null;
  const code = failureCodeOf(result);

  if (REJECTED_CODES.has(code) || REJECTED.test(text)) {
    return {
      kind: 'rejected',
      text: '[permission-guard] The user rejected this permission escalation. The operation remains denied. Do not retry it, rephrase the call, or try another command, path, or tool to work around the restriction. Stop and briefly explain what was blocked and what access would be needed.',
    };
  }

  if (CANCELLED_CODES.has(code) || CANCELLED.test(text)) {
    return {
      kind: 'cancelled',
      text: '[permission-guard] This permission escalation was cancelled before the user granted it. The operation did not run. Do not automatically retry it; briefly explain the situation and wait for the user\'s next instruction.',
    };
  }

  if (UNAVAILABLE_CODES.has(code) || UNAVAILABLE.test(text)) {
    return {
      kind: 'unavailable',
      text: '[permission-guard] No temporary grant covered this automatic sandbox escalation, so it did not run and no native approval card was opened. Do not retry it, rephrase the call, or try another command, path, or tool. If the operation is essential, stop guessing and call permission_request exactly once with the narrowest sufficient targetMode, a suitable grantType (once/count/time/permanent), and a short specific reason in the user\'s language. The user can edit the actual type and amount in the approval form. Once a grant is active, its approval notice tells you how to retry. If the user rejects or the request is declined, stop and explain what permission is needed.',
    };
  }

  const denial = DENIAL.exec(text);
  if (denial !== null) {
    const mode = denial[1].toLowerCase();
    if (!ESCALATION_HINT.test(text)) {
      return {
        kind: 'blocked',
        mode,
        text: `[permission-guard] The sandbox denied this call in ${mode} mode, and this tool does not advertise a one-shot escalation for it. Do not retry this call or look for another command, path, or tool to get around the restriction. If the operation is essential, call permission_request once for the narrowest wider standing mode and explain the specific reason; the user decides whether to grant it. Otherwise stop and explain that a wider permission is required.`,
      };
    }
    const wider = mode === 'read-only'
      ? '"workspace-write" when the target is inside the workspace, or "danger-full-access" only when the operation truly needs access outside it'
      : '"danger-full-access"';
    return {
      kind: 'denied',
      mode,
      text: `[permission-guard] The sandbox denied this call in ${mode} mode. Do not retry this call, try other commands or paths for the same protected operation, or switch tools to get around the restriction. If the operation is essential to the user's request, stop guessing and call permission_request exactly once with targetMode=${wider}, an appropriate grantType (once for one boundary-crossing operation; count or time only when several privileged operations are genuinely needed), and a short, specific reason in the user's language. The user can edit the actual type and amount. The permission_request result will tell you what was granted. Do not send a sandbox_permissions retry unless that result or an active permission-guard notice explicitly tells you to; never assume permission was granted. If the user rejects the request, stop and do not try to work around it.`,
    };
  }

  return null;
}

/** Build the user-role context message through the same shape as DSH createUserMessage. */
export function createNoticeMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: NOTICE_SOURCE_KIND },
  };
}
