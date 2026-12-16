import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.js';
import { guidanceForResult, createNoticeMessage, NOTICE_SOURCE_KIND } from '../lib/guidance.js';

const denial = 'Error: cannot write "E:/outside/a.txt"\n[sandbox: file access denied under workspace-write mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions + justification]';
function failed(message, code = undefined) {
  return { isError: true, content: [{ type: 'text', text: message }], error: { message, ...(code === undefined ? {} : { info: { name: 'HarnessError', code } }) } };
}

test('read-only denial tells the model to stop trying alternates and request one escalation', () => {
  const text = 'Error: permission denied\n[sandbox: file access denied under read-only mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions + justification]';
  const notice = guidanceForResult(failed(text));
  assert.equal(notice?.kind, 'denied');
  assert.equal(notice?.mode, 'read-only');
  assert.match(notice?.text ?? '', /call permission_request exactly once/);
  assert.match(notice?.text ?? '', /targetMode="workspace-write"/);
  assert.match(notice?.text ?? '', /"danger-full-access"/);
  assert.match(notice?.text ?? '', /never assume permission was granted/);
  assert.match(notice?.text ?? '', /Do not retry this call/);
});

test('workspace-write denial names only the strictly wider target', () => {
  const notice = guidanceForResult(failed(denial));
  assert.equal(notice?.kind, 'denied');
  assert.equal(notice?.mode, 'workspace-write');
  assert.match(notice?.text ?? '', /targetMode="danger-full-access"/);
  assert.doesNotMatch(notice?.text ?? '', /targetMode="workspace-write"/);
});

test('denial without one-shot escalation tells the model to stop and explain', () => {
  const notice = guidanceForResult(failed('[sandbox: file access denied under read-only mode]'));
  assert.equal(notice?.kind, 'blocked');
  assert.match(notice?.text ?? '', /does not advertise a one-shot escalation/);
  assert.match(notice?.text ?? '', /Do not retry this call or look for another command/);
  assert.match(notice?.text ?? '', /call permission_request once/);
});

test('rejection is stronger than a possible trailing denial marker and forbids workarounds', () => {
  const text = 'Error: the user rejected escalating this operation to "danger-full-access"; it stays denied, so stop and explain instead of working around it';
  const notice = guidanceForResult(failed(text, 'SANDBOX_ESCALATION_REJECTED'));
  assert.equal(notice?.kind, 'rejected');
  assert.match(notice?.text ?? '', /Do not retry it, rephrase the call/);
  assert.match(notice?.text ?? '', /Stop and briefly explain/);
  const notice2 = guidanceForResult(failed(`${text}\n[sandbox: file access denied under workspace-write mode]`));
  assert.equal(notice2?.kind, 'rejected');
});

test('cancelled and unavailable escalations both stop without automatic retry', () => {
  const cancelled = guidanceForResult(failed('approval for escalating to "danger-full-access" was cancelled', 'SANDBOX_ESCALATION_CANCELLED'));
  assert.equal(cancelled?.kind, 'cancelled');
  assert.match(cancelled?.text ?? '', /Do not automatically retry it/);
  const unavailable = guidanceForResult(failed('Error: sandbox escalation to "danger-full-access" requires approval, but no approval channel is available'));
  assert.equal(unavailable?.kind, 'unavailable');
  assert.match(unavailable?.text ?? '', /No temporary grant covered this automatic sandbox escalation/);
  assert.match(unavailable?.text ?? '', /call permission_request exactly once/);
  assert.match(unavailable?.text ?? '', /Do not retry it/);
  assert.equal(guidanceForResult({ error: { message: 'opaque error', info: { name: 'HarnessError', code: 'SANDBOX_ESCALATION_UNAVAILABLE' } }, isError: true, content: [] })?.kind, 'unavailable');
});

test('ordinary results and unrelated errors never receive a permission notice', () => {
  assert.equal(guidanceForResult({ content: [{ type: 'text', text: 'command completed' }], isError: false }), null);
  assert.equal(guidanceForResult(failed('Error: file not found')), null);
  assert.equal(guidanceForResult(null), null);
});

test('successful output that quotes denial markers never triggers guidance', () => {
  assert.equal(guidanceForResult({ isError: false, content: [{ type: 'text', text: denial }] }), null);
  assert.equal(guidanceForResult({ isError: false, content: [{ type: 'text', text: 'the user rejected escalating this operation to "danger-full-access"; it stays denied' }] }), null);
  assert.equal(guidanceForResult({ content: [{ type: 'text', text: denial }] }), null, 'missing isError is not a canonical failure');
});

test('a failing command only matches on its canonical error.message, not captured stdout/stderr', () => {
  assert.equal(guidanceForResult({ isError: true, content: [{ type: 'text', text: denial }], error: { message: 'Process exited with code 1.', info: { name: 'Error', code: 'EXIT_CODE' } } }), null);
});

test('notice message matches the UserMessage shape expected by additionalContexts', () => {
  const message = createNoticeMessage('hello');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, NOTICE_SOURCE_KIND);
  assert.deepEqual(message.content, [{ type: 'text', text: 'hello' }]);
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length > 0);
});

test('post-execute hook preserves downstream decision and injects the first denial as one skill-only context', async () => {
  let handler;
  process.env.DSH_PERMISSION_GUARD_STATE = '';
  const ctx = { get() { return undefined; }, inject() {}, on(name, fn) { if (name === 'tools/post-execute') handler = fn; } };
  apply(ctx);
  assert.equal(typeof handler, 'function');
  const existing = createNoticeMessage('downstream context');
  const downstream = { kind: 'accept', content: [{ type: 'text', text: 'denied' }], additionalContexts: [existing] };
  const decision = await handler({ name: 'write', agent: { id: 'main' }, callId: 'call-1', rootCallId: 'call-1', toolStep: {} }, failed(denial), async () => downstream);
  assert.equal(decision.kind, 'accept');
  assert.equal(decision.additionalContexts.length, 2);
  assert.equal(decision.additionalContexts[1], existing);
  assert.equal(decision.additionalContexts[0].source.kind, NOTICE_SOURCE_KIND);
  const text = decision.additionalContexts[0].content[0].text;
  assert.match(text, /^<skill_content name="permission-guard">/);
  assert.match(text, /skill_instructions/);
  assert.doesNotMatch(text, /No temporary grant covered/, 'first denial is only the skill, not skill plus a separate guidance notice');
});

test('post-execute hook is a no-op for a benign result that happens to quote denial text', async () => {
  let handler;
  process.env.DSH_PERMISSION_GUARD_STATE = '';
  apply({ get() { return undefined; }, inject() {}, on(name, fn) { if (name === 'tools/post-execute') handler = fn; } });
  const downstream = { kind: 'accept', content: [{ type: 'text', text: denial }] };
  const decision = await handler({ name: 'read', agent: { id: 'main' }, callId: 'call-2', rootCallId: 'call-2', toolStep: {} }, { isError: false, content: [{ type: 'text', text: denial }] }, async () => downstream);
  assert.equal(decision, downstream);
});
