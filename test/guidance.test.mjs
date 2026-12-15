import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.js';
import { guidanceForResult, createNoticeMessage, NOTICE_SOURCE_KIND } from '../lib/guidance.js';

test('read-only denial tells the model to stop trying alternates and request one escalation', () => {
  const notice = guidanceForResult({ content: [{ type: 'text', text: 'Error: permission denied\n[sandbox: file access denied under read-only mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]' }], isError: true });
  assert.equal(notice?.kind, 'denied');
  assert.equal(notice?.mode, 'read-only');
  assert.match(notice?.text ?? '', /call permission_request exactly once/);
  assert.match(notice?.text ?? '', /targetMode="workspace-write"/);
  assert.match(notice?.text ?? '', /"danger-full-access"/);
  assert.match(notice?.text ?? '', /never assume permission was granted/);
  assert.match(notice?.text ?? '', /Do not retry this call/);
});

test('workspace-write denial names only the strictly wider target', () => {
  const notice = guidanceForResult({ content: [{ type: 'text', text: 'Error: cannot write "E:/outside/a.txt": file access denied under workspace-write mode\n[sandbox: file access denied under workspace-write mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions (the narrowest wider mode that suffices) + justification; the approval prompt asks the user]' }] });
  assert.equal(notice?.kind, 'denied');
  assert.equal(notice?.mode, 'workspace-write');
  assert.match(notice?.text ?? '', /targetMode="danger-full-access"/);
  assert.doesNotMatch(notice?.text ?? '', /targetMode="workspace-write"/);
});

test('denial without one-shot escalation tells the model to stop and explain', () => {
  const notice = guidanceForResult({ content: [{ type: 'text', text: '[sandbox: file access denied under read-only mode]' }], isError: true });
  assert.equal(notice?.kind, 'blocked');
  assert.match(notice?.text ?? '', /does not advertise a one-shot escalation/);
  assert.match(notice?.text ?? '', /Do not retry this call or look for another command/);
  assert.match(notice?.text ?? '', /call permission_request once/);
});

test('rejection is stronger than a possible trailing denial marker and forbids workarounds', () => {
  const rejected = 'Error: the user rejected escalating this operation to "danger-full-access"; it stays denied, so stop and explain instead of working around it';
  const notice = guidanceForResult({ content: [{ type: 'text', text: rejected }], error: { message: rejected, info: { code: 'SANDBOX_ESCALATION_REJECTED' } }, isError: true });
  assert.equal(notice?.kind, 'rejected');
  assert.match(notice?.text ?? '', /Do not retry it, rephrase the call/);
  assert.match(notice?.text ?? '', /Stop and briefly explain/);
  const notice2 = guidanceForResult({ content: [{ type: 'text', text: `${rejected}\n[sandbox: file access denied under workspace-write mode]` }], isError: true });
  assert.equal(notice2?.kind, 'rejected');
});

test('cancelled and unavailable escalations both stop without automatic retry', () => {
  const cancelled = guidanceForResult({ error: { message: 'approval for escalating to "danger-full-access" was cancelled' }, content: [], isError: true });
  assert.equal(cancelled?.kind, 'cancelled');
  assert.match(cancelled?.text ?? '', /Do not automatically retry it/);
  const unavailable = guidanceForResult({ content: [{ type: 'text', text: 'Error: sandbox escalation to "danger-full-access" requires approval, but no approval channel is available' }], isError: true });
  assert.equal(unavailable?.kind, 'unavailable');
  assert.match(unavailable?.text ?? '', /No temporary grant covered this automatic sandbox escalation/);
  assert.match(unavailable?.text ?? '', /call permission_request exactly once/);
  assert.match(unavailable?.text ?? '', /Do not retry it/);
});

test('ordinary results and unrelated errors never receive a permission notice', () => {
  assert.equal(guidanceForResult({ content: [{ type: 'text', text: 'command completed' }], isError: false }), null);
  assert.equal(guidanceForResult({ content: [{ type: 'text', text: 'Error: file not found' }], isError: true }), null);
  assert.equal(guidanceForResult(null), null);
});

test('notice message matches the UserMessage shape expected by additionalContexts', () => {
  const message = createNoticeMessage('hello');
  assert.equal(message.role, 'user');
  assert.equal(message.source.kind, NOTICE_SOURCE_KIND);
  assert.deepEqual(message.content, [{ type: 'text', text: 'hello' }]);
  assert.equal(typeof message.id, 'string');
  assert.ok(message.id.length > 0);
});

test('post-execute hook preserves downstream decision and prepends guidance', async () => {
  let handler;
  process.env.DSH_PERMISSION_GUARD_STATE = '';
  const ctx = { get() { return undefined; }, inject() {}, on(name, fn) { if (name === 'tools/post-execute') handler = fn; } };
  apply(ctx);
  assert.equal(typeof handler, 'function');
  const existing = createNoticeMessage('downstream context');
  const downstream = { kind: 'accept', content: [{ type: 'text', text: 'denied' }], additionalContexts: [existing] };
  const result = { content: [{ type: 'text', text: '[sandbox: file access denied under read-only mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions + justification]' }], isError: true };
  const decision = await handler({ name: 'write', args: {}, agent: {} }, result, async () => downstream);
  assert.equal(decision.kind, 'accept');
  assert.equal(decision.additionalContexts.length, 2);
  assert.equal(decision.additionalContexts[1], existing);
  assert.equal(decision.additionalContexts[0].source.kind, NOTICE_SOURCE_KIND);
  assert.match(decision.additionalContexts[0].content[0].text, /permission-guard/);
});

test('post-execute hook is a no-op for a benign result', async () => {
  let handler;
  process.env.DSH_PERMISSION_GUARD_STATE = '';
  apply({ get() { return undefined; }, inject() {}, on(name, fn) { if (name === 'tools/post-execute') handler = fn; } });
  const downstream = { kind: 'accept', content: [{ type: 'text', text: 'ok' }] };
  const decision = await handler({}, { content: [{ type: 'text', text: 'ok' }], isError: false }, async () => downstream);
  assert.equal(decision, downstream);
});
