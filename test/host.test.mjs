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

test('post-execute adds denial guidance once and the runtime skill only on the first denial; benign results pass through', async () => {
  const f = hostFixture();
  f.apply(f.ctx);
  const handler = f.handlers.get('tools/post-execute')[0];
  const denial = { content: [{ type: 'text', text: 'Error: cannot write "E:/outside/a.txt"\n[sandbox: file access denied under workspace-write mode]\n[sandbox: escalation available — retry this exact operation once with sandbox_permissions + justification]' }], isError: true };
  let downstreamCalls = 0;
  const next = async () => { downstreamCalls += 1; return { kind: 'accept', content: denial.content }; };
  const first = await handler({ name: 'write', agent: { id: 'main' } }, denial, next);
  assert.equal(downstreamCalls, 1);
  assert.equal(first.kind, 'accept');
  assert.equal(first.additionalContexts.length, 2);
  assert.match(first.additionalContexts[0].content[0].text, /permission_request/);
  assert.match(first.additionalContexts[1].content[0].text, /skill_instructions/);
  const second = await handler({ name: 'write', agent: { id: 'main' } }, denial, next);
  assert.equal(second.additionalContexts.length, 1, 'runtime skill is not re-injected on every denial');
  const benign = { kind: 'accept', content: [{ type: 'text', text: 'ok' }] };
  const third = await handler({ name: 'write', agent: { id: 'main' } }, { content: benign.content, isError: false }, async () => benign);
  assert.equal(third, benign);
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
