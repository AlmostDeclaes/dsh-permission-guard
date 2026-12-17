import test from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.js';

process.env.DSH_PERMISSION_GUARD_STATE = '';

function hostFixture({ deferBridge = false, deferTools = false, deferSkills = false } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const skills = [];
  const rpc = new Map();
  const modes = new Map();
  const agents = new Map();
  const sessions = new Map();
  const presetCalls = [];
  const listeners = [];
  const main = { id: 'main', session: { id: 'main', header: {} }, inject() {} };
  agents.set('main', main);
  sessions.set('main', main.session);
  modes.set('main', 'workspace-write');
  const permissionPresets = {
    current: (session) => modes.get(session.id) ?? 'workspace-write',
    set: (session, preset) => { presetCalls.push({ sessionId: session.id, preset }); modes.set(session.id, preset); session.mode = preset; },
  };
  const connectionService = { rpc: { handle(channel, handler) { rpc.set(channel, handler); return () => {}; } } };
  const webServer = {};
  const toolService = { register(definition) { tools.set(definition.name, definition); return () => tools.delete(definition.name); } };
  const skillService = { register(definition) { skills.push(definition); return () => {}; } };
  const services = {
    tools: toolService,
    skills: skillService,
    approval: { effectivePolicy: () => 'ask', request: async () => { throw new Error('native approval should not be called in this test'); } },
    sessions: { get: (id) => sessions.get(id) },
    agents: { get: (id) => agents.get(id) },
    sandboxPolicy: { resolve: ({ session }) => ({ mode: modes.get(session.id) ?? 'workspace-write' }) },
    permissionPresets,
    connection: connectionService,
    webServer,
    subagents: {
      async startActivation(options) {
        const session = { id: options.childId, header: { origin: 'subagent', parentSession: options.parent.id, name: options.name ?? 'kid', label: options.label } };
        const child = { id: options.childId, session, inject() {} };
        sessions.set(options.childId, session);
        agents.set(options.childId, child);
        // Native setup inherits the parent's sandbox setting, then emits
        // subagent/start before submitting the first task.
        modes.set(options.childId, 'workspace-write');
        for (const handler of handlers.get('agent/created') ?? []) handler({ agent: child });
        for (const handler of handlers.get('subagent/start') ?? []) handler({ id: options.childId, parentSessionId: options.parent.id });
        return { name: options.name ?? 'kid' };
      },
    },
  };
  const pendingInjects = [];
  const ctx = {
    effect(fn) { return fn(); },
    on(name, fn, options) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn); listeners.push({ name, fn, options }); return () => {}; },
    get(name) { return services[name]; },
    inject(deps, callback) {
      if (deps.every((name) => services[name] !== undefined)) callback(ctx);
      else pendingInjects.push({ deps, callback, ctx });
      return () => {};
    },
  };
  if (deferBridge) { delete services.connection; delete services.webServer; }
  if (deferTools) delete services.tools;
  if (deferSkills) delete services.skills;
  const provide = (name, value) => {
    services[name] = value;
    for (let i = 0; i < pendingInjects.length;) {
      const entry = pendingInjects[i];
      if (entry.deps.every((dep) => services[dep] !== undefined)) { pendingInjects.splice(i, 1); entry.callback(entry.ctx); }
      else i += 1;
    }
  };
  return { apply, ctx, handlers, tools, skills, rpc, modes, agents, sessions, presetCalls, services, main, listeners, pendingInjects, provide, connectionService, webServer, toolService, skillService };
}

test('host registers all five model tools, runtime skill and private RPC channel', () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const approvalListeners = f.listeners.filter((entry) => entry.name === 'approval/request');
  assert.equal(approvalListeners.length, 1);
  assert.equal(approvalListeners[0].options?.prepend, true, 'the temporary-grant claim must run before DSH\'s browser approval bridge');
  assert.deepEqual([...f.tools.keys()].sort(), ['permission_relinquish', 'permission_request', 'permission_review', 'permission_subagent', 'permission_subagent_fork']);
  assert.equal(f.skills.length, 1);
  assert.equal(f.skills[0].name, 'permission-guard');
  assert.match(f.skills[0].content, /permission_request/);
  assert.match(f.skills[0].content, /tools\.bash\(/, 'rc.3 PTC example uses the current bash tool name');
  assert.doesNotMatch(f.skills[0].content, /tools\.pwsh\(/, 'do not recommend the removed pwsh tool name');
  assert.equal(f.rpc.has('/permission-guard'), true);
  const requestTool = f.tools.get('permission_request');
  assert.deepEqual(requestTool.parameters.required, ['targetMode', 'grantType', 'reason']);
  assert.deepEqual(requestTool.parameters.properties.grantType.enum, ['once', 'count', 'time', 'permanent']);
  const spawnTool = f.tools.get('permission_subagent');
  assert.deepEqual(spawnTool.parameters.required, ['description', 'prompt', 'permission']);
});

test('spawn wrapper applies the lower assigned permission after native delegation overrides and before the task starts', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const spawn = f.tools.get('permission_subagent');
  const result = await spawn.execute({ description: 'Read configuration', prompt: 'Read the configuration files.', permission: 'read-only', name: 'reader' }, { agent: f.main, callId: 'spawn-call-1' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'started');
  assert.equal(result.permission, 'read-only');
  const childId = f.presetCalls.at(-1)?.sessionId;
  assert.ok(childId, 'the child received an explicit native preset write');
  assert.deepEqual(f.presetCalls.at(-1), { sessionId: childId, preset: 'read-only' });
  assert.equal(f.modes.get(childId), 'read-only', 'our lower baseline is the final effective mode, not overwritten by parent inheritance');
  assert.equal(f.modes.get('main'), 'workspace-write', 'parent keeps its own mode');
  const snapshot = await f.rpc.get('/permission-guard')('snapshot', { sessionId: childId });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.value.ownerId, childId);
  assert.equal(snapshot.value.baseMode, 'read-only');
});

test('a native delegation override written after agent/created cannot undo the assigned child permission', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  f.services.subagents.startActivation = async (options) => {
    const session = { id: options.childId, header: { origin: 'subagent', parentSession: options.parent.id } };
    const child = { id: options.childId, session };
    f.agents.set(options.childId, child);
    f.sessions.set(options.childId, session);
    f.modes.set(options.childId, 'danger-full-access');
    for (const handler of f.handlers.get('agent/created') ?? []) handler({ agent: child });
    // This models DSH appending its inherited delegation override after creation.
    f.modes.set(options.childId, 'workspace-write');
    for (const handler of f.handlers.get('subagent/start') ?? []) handler({ id: options.childId, parentSessionId: options.parent.id });
    return { name: 'reader' };
  };
  const result = await f.tools.get('permission_subagent').execute({ description: 'Reader', prompt: 'Work', permission: 'read-only', name: 'reader' }, { agent: f.main });
  assert.equal(result.ok, true);
  const childId = f.presetCalls.at(-1).sessionId;
  assert.equal(f.modes.get(childId), 'read-only');
});

test('post-execute injects skill only on first permission failure; later failures only add one short reminder; benign pass through', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const handler = f.handlers.get('tools/post-execute')[0];
  const denialText = 'Error: cannot write "E:/outside/a.txt"\n[sandbox: file access denied under workspace-write mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions + justification]';
  const denial = { isError: true, content: [{ type: 'text', text: denialText }], error: { message: denialText } };
  let downstreamCalls = 0;
  const next = async () => { downstreamCalls += 1; return { kind: 'accept', content: denial.content }; };
  const first = await handler({ name: 'write', agent: { id: 'main' }, callId: 'call-a', rootCallId: 'call-a', toolStep: {} }, denial, next);
  assert.equal(downstreamCalls, 1);
  assert.equal(first.kind, 'accept');
  assert.equal(first.additionalContexts.length, 1, 'first failure is a single skill-only injection, not skill plus guidance');
  const firstText = first.additionalContexts[0].content[0].text;
  assert.match(firstText, /^<skill_content name="permission-guard">/);
  assert.match(firstText, /permission_request/);
  assert.match(firstText, /If a tool was just blocked/);
  const second = await handler({ name: 'write', agent: { id: 'main' }, callId: 'call-b', rootCallId: 'call-b', toolStep: {} }, denial, next);
  assert.equal(second.additionalContexts.length, 1, 'later failure has only one short reminder');
  const secondText = second.additionalContexts[0].content[0].text;
  assert.doesNotMatch(secondText, /skill_instructions/, 'runtime skill is never re-injected');
  assert.match(secondText, /^\[permission-guard\] The sandbox denied this call/);
  const benign = { kind: 'accept', content: [{ type: 'text', text: 'ok' }] };
  const third = await handler({ name: 'write', agent: { id: 'main' }, callId: 'call-c', rootCallId: 'call-c', toolStep: {} }, { content: benign.content, isError: false }, async () => benign);
  assert.equal(third, benign);
});

test('one PTC failure chain defers its only injection to the root; a separate step gets the reminder', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const handler = f.handlers.get('tools/post-execute')[0];
  const marker = 'sandbox escalation to "danger-full-access" requires approval, but no approval channel is available';
  const nested = { isError: true, content: [{ type: 'text', text: `Error: ToolCallError: ${marker}` }], error: { message: `ToolCallError: ${marker}` } };
  const outer = { isError: true, content: [{ type: 'text', text: `Error: code run failed (exception): ${marker}` }], error: { message: `code run failed (exception): ToolCallError: ${marker}` } };
  const accept = async () => ({ kind: 'accept' });
  const step = { turn: 1, step: 1 };
  const nestedResult = await handler({ name: 'pwsh', agent: { id: 'main' }, callId: 'call-root:ptc:1', rootCallId: 'call-root', toolStep: step }, nested, accept);
  assert.equal(nestedResult.additionalContexts, undefined, 'nested failure defers its context until the PTC root completes');
  const outerResult = await handler({ name: 'run_code', agent: { id: 'main' }, callId: 'call-root', rootCallId: 'call-root', toolStep: step }, outer, accept);
  assert.equal(outerResult.additionalContexts.length, 1, 'the PTC root delivers the deferred skill as one context message');
  assert.match(outerResult.additionalContexts[0].content[0].text, /^<skill_content name="permission-guard">/);
  assert.doesNotMatch(outerResult.additionalContexts[0].content[0].text, /No temporary grant covered/, 'first injection is the skill alone');
  const siblingResult = await handler({ name: 'run_code', agent: { id: 'main' }, callId: 'call-sibling', rootCallId: 'call-sibling', toolStep: step }, outer, accept);
  assert.equal(siblingResult.additionalContexts, undefined, 'another root call in the same model step is deduplicated too');
  const nextStepResult = await handler({ name: 'run_code', agent: { id: 'main' }, callId: 'call-next', rootCallId: 'call-next', toolStep: { turn: 1, step: 2 } }, outer, accept);
  assert.equal(nextStepResult.additionalContexts.length, 1, 'a later model step gets exactly one short reminder');
  assert.doesNotMatch(nextStepResult.additionalContexts[0].content[0].text, /skill_instructions/);
  assert.match(nextStepResult.additionalContexts[0].content[0].text, /call permission_request exactly once/);
});

test('one PTC root with three privileged uses stays silent until the last-20% reminder, which is delivered once with a top-up invitation', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const rpc = f.rpc.get('/permission-guard');
  const handler = f.handlers.get('tools/post-execute')[0];
  const accept = async () => ({ kind: 'accept' });
  const approval = f.listeners.find((listener) => listener.name === 'approval/request').fn;
  const next = async () => 'allowed-once';
  const reason = 'escalate sandbox to danger-full-access: verify plugin state';
  const reqExec = { agent: f.main, callId: 'grant-request', rootCallId: 'grant-request', signal: new AbortController().signal };
  const pending = f.tools.get('permission_request').execute({ targetMode: 'danger-full-access', grantType: 'count', count: 5, reason: 'verify plugin state' }, reqExec);
  await new Promise((resolve) => setImmediate(resolve));
  const snap = await rpc('snapshot', { sessionId: 'main' });
  const requestId = snap.value.pendingUserRequests[0]?.id;
  assert.ok(requestId);
  assert.equal((await rpc('decide', { requestId, approved: true, grantType: 'count', count: 5 })).ok, true);
  assert.equal((await pending).ok, true);

  // First ordinary use leaves 4/5: charged and marked in the history, but no context receipt is injected.
  assert.equal(await approval({ agent: f.main, toolName: 'plugin_manager', callId: 'standalone', reason }, next), 'allowed-once');
  const standalone = await handler({ name: 'plugin_manager', agent: { id: 'main' }, callId: 'standalone', rootCallId: 'standalone', toolStep: { turn: 2, step: 1 } }, { isError: false, content: [] }, accept);
  assert.equal(standalone.additionalContexts, undefined);

  const rootId = 'ptc-verify-root';
  const step = { turn: 3, step: 1 };
  for (let n = 1; n <= 3; n += 1) {
    const callId = `${rootId}:ptc:${n}`;
    assert.equal(await approval({ agent: f.main, toolName: 'plugin_manager', callId, reason }, next), 'allowed-once');
    const nested = await handler({ name: 'plugin_manager', agent: { id: 'main' }, callId, rootCallId: rootId, toolStep: step }, { isError: false, content: [{ type: 'text', text: 'ok' }] }, accept);
    assert.equal(nested.additionalContexts, undefined, `nested use ${n} must not inject its own context`);
  }
  const root = await handler({ name: 'run_code', agent: { id: 'main' }, callId: rootId, rootCallId: rootId, toolStep: step }, { isError: false, content: [{ type: 'text', text: 'done' }] }, accept);
  assert.equal(root.additionalContexts.length, 1, 'one PTC root produces exactly one context message for the threshold crossing');
  const text = root.additionalContexts[0].content[0].text;
  assert.match(text, /^\[permission-guard\] Attention: 1 of 5 temporary privileged uses remain \(20% or less of the original quota\)\./);
  assert.match(text, /only ONE temporary privileged use remains/);
  assert.equal((text.match(/call permission_request again to request additional quota/g) ?? []).length, 2, 'both the last-20% and last-use sentences invite a top-up');
  assert.equal((text.match(/^\[permission-guard\]/gm) ?? []).length, 1);
  assert.doesNotMatch(text, /This PTC call used|remainingAfter|used 1 temporary privileged use/, 'successful ordinary uses are not reported');

  const later = await handler({ name: 'write', agent: { id: 'main' }, callId: 'later', rootCallId: 'later', toolStep: { turn: 4, step: 1 } }, { isError: false, content: [] }, accept);
  assert.equal(later.additionalContexts, undefined, 'the one reminder was drained and later non-using calls stay silent');
  const finalSnap = await rpc('snapshot', { sessionId: 'main' });
  assert.equal(finalSnap.value.temporary.remaining, 1);
  assert.equal(finalSnap.value.recentUses.filter((use) => use.ownerId === 'main').length, 4);

  // The final use has its own end-of-quota notice: original permission is restored.
  assert.equal(await approval({ agent: f.main, toolName: 'plugin_manager', callId: `${rootId}:ptc:4`, reason }, next), 'allowed-once');
  const ended = await handler({ name: 'plugin_manager', agent: { id: 'main' }, callId: 'final-root', rootCallId: 'final-root', toolStep: { turn: 5, step: 1 } }, { isError: false, content: [] }, accept);
  assert.equal(ended.additionalContexts.length, 1);
  const endedText = ended.additionalContexts[0].content[0].text;
  assert.match(endedText, /temporary permission quota is exhausted and has ended/);
  assert.match(endedText, /original standing permission is restored/);
  assert.doesNotMatch(endedText, /20% or less|only ONE temporary/);
  const afterEnd = await rpc('snapshot', { sessionId: 'main' });
  assert.equal(afterEnd.value.temporary, null);
  assert.equal(afterEnd.value.recentUses.filter((use) => use.ownerId === 'main').length, 5);
});

test('first-failure skill injection is remembered per session across a plugin host reload', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pg-skill-'));
  const file = path.join(dir, 'ledger.json');
  const previous = process.env.DSH_PERMISSION_GUARD_STATE;
  process.env.DSH_PERMISSION_GUARD_STATE = file;
  try {
    const marker = '[sandbox: file access denied under workspace-write mode]';
    const denial = { isError: true, content: [{ type: 'text', text: marker }], error: { message: marker } };
    const accept = async () => ({ kind: 'accept' });
    const firstHost = hostFixture(); firstHost.apply(firstHost.ctx);
    const first = await firstHost.handlers.get('tools/post-execute')[0]({ name: 'write', agent: { id: 'main' }, callId: 'first-call', rootCallId: 'first-call', toolStep: {} }, denial, accept);
    assert.match(first.additionalContexts[0].content[0].text, /<skill_instructions>/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).owners.find((owner) => owner.id === 'main').skillInjected, true);
    // A hot reload creates fresh plugin closures. The per-session marker must come from durable state, not memory.
    const secondHost = hostFixture(); secondHost.apply(secondHost.ctx);
    const second = await secondHost.handlers.get('tools/post-execute')[0]({ name: 'write', agent: { id: 'main' }, callId: 'second-call', rootCallId: 'second-call', toolStep: {} }, denial, accept);
    const reminder = second.additionalContexts[0].content[0].text;
    assert.doesNotMatch(reminder, /<skill_instructions>/);
    assert.match(reminder, /^\[permission-guard\] The sandbox denied this call/);
    assert.equal(secondHost.rpc.get('/permission-guard') !== undefined, true);
  } finally {
    process.env.DSH_PERMISSION_GUARD_STATE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('same rootCallId without a ToolStep is still deduplicated', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const handler = f.handlers.get('tools/post-execute')[0];
  const marker = 'ToolCallError: sandbox escalation to "danger-full-access" requires approval, but no approval channel is available';
  const failure = { isError: true, content: [{ type: 'text', text: marker }], error: { message: marker } };
  const accept = async () => ({ kind: 'accept' });
  const first = await handler({ name: 'run_code', agent: { id: 'main' }, callId: 'root-without-step', rootCallId: 'root-without-step' }, failure, accept);
  assert.equal(first.additionalContexts.length, 1);
  const second = await handler({ name: 'run_code', agent: { id: 'main' }, callId: 'root-without-step', rootCallId: 'root-without-step' }, failure, accept);
  assert.equal(second.additionalContexts, undefined);
});

test('uncovered native sandbox escalations are suppressed without entering DSH native approval', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const entry = f.listeners.find((listener) => listener.name === 'approval/request');
  let nextCalls = 0;
  const outcome = await entry.fn({
    agent: f.main,
    toolName: 'pwsh',
    callId: 'native-probe-1',
    reason: 'escalate sandbox to danger-full-access: verify suppression',
  }, async () => { nextCalls += 1; return 'allowed-once'; });
  assert.equal(outcome, 'unavailable');
  assert.equal(nextCalls, 0, 'must not fall through to the native browser bridge without a covering grant');
});


test('user revoke RPC is exposed and reports nothing-to-revoke when no temporary grant is active', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const rpc = f.rpc.get('/permission-guard');
  assert.equal(typeof rpc, 'function');
  const result = await rpc('revokeTemporary', { sessionId: 'main' });
  assert.equal(result.ok, true);
  assert.equal(result.value.ok, false);
  assert.equal(result.value.status, 'nothing-to-revoke');
  assert.equal(result.value.snapshot.temporary, null);
});
test('host waits for connection and webServer to appear before mounting the RPC channel (rc.2 async services)', async () => {
  const f = hostFixture({ deferBridge: true });
  f.apply(f.ctx);
  assert.equal(f.rpc.has('/permission-guard'), false, 'no route is registered before its dependencies exist');
  assert.equal(f.pendingInjects.length, 1);
  assert.deepEqual(f.pendingInjects[0].deps, ['connection', 'webServer']);
  f.provide('connection', f.connectionService);
  assert.equal(f.rpc.has('/permission-guard'), false, 'connection alone is not enough to mount a route');
  f.provide('webServer', f.webServer);
  assert.equal(f.rpc.has('/permission-guard'), true, 'the channel is mounted once both dependencies arrive');
  assert.equal(f.pendingInjects.length, 0);
  const result = await f.rpc.get('/permission-guard')('snapshot', { sessionId: 'main' });
  assert.equal(result.ok, true);
  assert.equal(result.value.baseMode, 'workspace-write');
});

test('cold start: model tools and runtime skill register once delayed tools/skills services appear', async () => {
  const f = hostFixture({ deferTools: true, deferSkills: true });
  f.apply(f.ctx);
  assert.equal(f.tools.size, 0, 'tools service was not ready during apply');
  assert.equal(f.skills.length, 0, 'skills service was not ready during apply');
  assert.equal(f.rpc.has('/permission-guard'), true, 'RPC readiness does not depend on tools/skills');
  assert.equal(f.listeners.filter((entry) => entry.name === 'approval/request').length, 1, 'approval hook is still active for accurate guidance');
  assert.deepEqual(f.pendingInjects.map((entry) => entry.deps), [['tools'], ['skills']]);
  f.provide('tools', f.toolService);
  assert.deepEqual([...f.tools.keys()].sort(), ['permission_relinquish', 'permission_request', 'permission_review', 'permission_subagent', 'permission_subagent_fork']);
  assert.equal(f.skills.length, 0, 'skill waits for its own service');
  assert.equal(typeof f.tools.get('permission_request').execute, 'function');
  f.provide('skills', f.skillService);
  assert.equal(f.skills.length, 1);
  assert.equal(f.skills[0].name, 'permission-guard');
  assert.equal(f.pendingInjects.length, 0);
});
