/**
 * Host half of Permission guard for DSH 0.3.0-rc.1 and 0.3.0-rc.2.
 *
 * DSH remains the enforcement authority. This plugin adds a model-facing
 * permission request broker, a grant ledger, parent-agent review, and
 * user-visible feedback around the native approval and sandbox layers.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PermissionGuardService, success, failure, escalationModeFromReason } from './lib/service.js';
import { MODES, GRANT_KINDS, modeRank } from './lib/ledger.js';
import { guidanceForResult, createNoticeMessage } from './lib/guidance.js';
import { formatDurationMs, REQUEST_TOOL_NAME, REVOKE_TOOL_NAME, REVIEW_TOOL_NAME, MAX_COUNT, MAX_MINUTES } from './lib/protocol.js';
import { modeName } from './lib/notices.js';

export const name = 'permission-guard';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL_PATH = path.join(HERE, 'skills', 'permission-guard', 'SKILL.md');

function readSkillBody() {
  try {
    const raw = fs.readFileSync(SKILL_PATH, 'utf8');
    const match = /^---\s*\r?\n[\s\S]*?\r?\n---\s*\r?\n?([\s\S]*)$/.exec(raw);
    return (match ? match[1] : raw).trim();
  } catch {
    return '# Permission guard\nUse permission_request instead of repeatedly hitting permission denials.';
  }
}

export function profileNameFromArgv(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--profile' && typeof argv[i + 1] === 'string' && !argv[i + 1].startsWith('--')) return argv[i + 1];
    if (arg.startsWith('--profile=')) return arg.slice('--profile='.length) || null;
  }
  return null;
}

function defaultStateFile() {
  const home = process.env.DSH_HOME;
  const profileName = process.env.DSH_PROFILE || profileNameFromArgv(process.argv);
  const profile = process.env.DSH_PROFILE_DIR
    || (home && profileName ? path.join(home, 'profiles', profileName) : null)
    || home;
  if (!profile) return null;
  return path.join(profile, 'permission-guard', 'ledger.json');
}

function resolveStateFile() {
  if (process.env.DSH_PERMISSION_GUARD_STATE !== undefined) return process.env.DSH_PERMISSION_GUARD_STATE || null;
  const stateFile = defaultStateFile();
  const legacy = process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'permission-guard', 'ledger.json') : null;
  if (stateFile !== null && legacy !== null && stateFile !== legacy && !fs.existsSync(stateFile) && fs.existsSync(legacy)) {
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.copyFileSync(legacy, stateFile);
    } catch {
      // A missing migration is harmless: the ledger starts from the native baseline.
    }
  }
  return stateFile;
}

function toolOutput(renderText, meta) {
  return {
    schema: { type: 'object', additionalProperties: true },
    render(_args, value) {
      return [{ type: 'text', text: renderText(value) }];
    },
    ...(meta ? { presentationMeta(_args, value) { return JSON.parse(JSON.stringify(meta(value) ?? {})); } } : {}),
  };
}

function textOf(value) {
  if (value !== null && typeof value === 'object' && typeof value.message === 'string') return value.message;
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function apply(ctx) {
  const stateFile = resolveStateFile();
  const service = new PermissionGuardService(ctx, { stateFile });
  const skillBody = readSkillBody();
  const pendingChildPermissions = new Map();

  // DSH 0.3.0-rc.2 may apply profile plugins before optional services such as
  // `tools` exist (they are published asynchronously during startup / preset
  // activation). Wait for the service via ctx.inject instead of sampling
  // ctx.get('tools') once; a cold start otherwise silently loses every model
  // tool below while event listeners keep running.
  ctx.inject(['tools'], (toolsCtx) => {
    const tools = toolsCtx.get('tools');
    if (tools === undefined || typeof tools.register !== 'function') return;
    const requestDefinition = {
      name: REQUEST_TOOL_NAME,
      description: 'Request a DSH permission grant from the user, or from your parent agent if you are a subagent. Use after a sandbox permission denial or when a task truly needs wider access. targetMode is the narrowest sufficient mode. grantType: once = one ticket for the next boundary-crossing operation; count = integer `count` privileged uses; time = `minutes` + `seconds` of active model-generation time only; permanent = real standing switch requiring a warning. The user can edit the actual type and amount. A temporary grant is spent only by operations that actually exceed your original permission. When you already hold an active temporary count/time grant and truly need more, call this SAME tool again with the same targetMode and the same limited grantType to request a quota TOP-UP: the approved amount is ADDED to the existing remaining and total quota, not overwritten; the one-shot option is unavailable while topping up. If you need a different kind or target, relinquish leftover quota first. Never repeatedly retry a denied operation; ask once with a reason. To request together with an operation, issue this tool call and the operation in the same assistant turn, request first; in PTC await this tool then call the operation.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          targetMode: { type: 'string', enum: [...MODES], description: 'Permission level requested: read-only, workspace-write, or danger-full-access.' },
          grantType: { type: 'string', enum: [...GRANT_KINDS], description: 'once, count, time, or permanent. While a count/time grant is active, use that same kind and targetMode to request an additive top-up; the top-up form cannot grant once.' },
          reason: { type: 'string', minLength: 1, maxLength: 2000, description: 'A specific short explanation for the user in their language.' },
          count: { type: 'integer', minimum: 1, maximum: MAX_COUNT, description: 'Required when grantType is count: desired number of boundary-crossing operations.' },
          minutes: { type: 'integer', minimum: 0, maximum: MAX_MINUTES, description: 'When grantType is time: minutes of active model-generation time.' },
          seconds: { type: 'integer', minimum: 0, maximum: 59, description: 'When grantType is time: additional seconds (0-59).' },
        },
        required: ['targetMode', 'grantType', 'reason'],
      },
      output: toolOutput(textOf, (value) => ({ permissionGuard: { request: true, status: value?.status, kind: value?.kind, targetMode: value?.targetMode, used: value?.status === 'approved' } })),
      async execute(args, exec) {
        return service.request(args, exec);
      },
    };

    const relinquishDefinition = {
      name: REVOKE_TOOL_NAME,
      description: 'Self-revoke your unused temporary count or time quota when work is finished. Restores the original baseline immediately. Only count/time leftovers can be revoked; one-shot tickets are already single-use and permanent switches cannot be revoked with this tool. Call with {}.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: toolOutput(textOf, (value) => ({ permissionGuard: { revoke: true, status: value?.status } })),
      async execute(_args, exec) {
        return service.relinquish(exec);
      },
    };

    const reviewDefinition = {
      name: REVIEW_TOOL_NAME,
      description: 'Parent-agent review of a subagent permission_request. Only the direct parent may answer. decision approve grants using your own standing authority or by allocating same-kind count/time quota from your active temporary grant (include grantType/count/minutes/seconds to modify the grant); reject denies; escalate_to_user sends the editable form to the human. Approving above your own authority returns requires_escalation and leaves the request pending. For count/time top-ups, use the same kind as the child’s active quota and do not choose once: the approved amount is added to the child’s remaining and total quota.',
      parameters: {
        type: 'object', additionalProperties: false,
        properties: {
          requestId: { type: 'string', minLength: 1, description: 'The requestId from the [permission-guard] subagent request message.' },
          decision: { type: 'string', enum: ['approve', 'reject', 'escalate_to_user'] },
          grantType: { type: 'string', enum: [...GRANT_KINDS], description: 'Optional when approving: actual type to grant the child (may differ from its requested type).' },
          count: { type: 'integer', minimum: 1, maximum: MAX_COUNT },
          minutes: { type: 'integer', minimum: 0, maximum: MAX_MINUTES },
          seconds: { type: 'integer', minimum: 0, maximum: 59 },
        },
        required: ['requestId', 'decision'],
      },
      output: toolOutput(textOf, (value) => ({ permissionGuard: { review: true, status: value?.status } })),
      async execute(args, exec) {
        return service.review(exec.agent, args, exec);
      },
    };

    toolsCtx.effect(() => tools.register(requestDefinition), 'permission-guard: permission_request tool');
    toolsCtx.effect(() => tools.register(relinquishDefinition), 'permission-guard: permission_relinquish tool');
    toolsCtx.effect(() => tools.register(reviewDefinition), 'permission-guard: permission_review tool');

    for (const [toolName, provider] of [['permission_subagent', 'spawn'], ['permission_subagent_fork', 'fork']]) {
      const definition = {
        name: toolName,
        description: `Create a ${provider === 'fork' ? 'forked (inherits completed parent turns)' : 'fresh spawned'} subagent with an explicit assigned permission. permission may not exceed your own effective authority. If it is above your standing baseline, all your remaining limited temporary count/time quota is transferred to the new child (independent clocks/counts; you lose that quota). Otherwise it starts at the assigned standing permission. The child can later request more through you using permission_request; you review it with permission_review.`,
        parameters: {
          type: 'object', additionalProperties: false,
          properties: {
            description: { type: 'string', minLength: 1, maxLength: 240, description: 'Short 3-5 word display name for the subagent.' },
            prompt: { type: 'string', minLength: 1, description: 'Complete initial task prompt for the child.' },
            permission: { type: 'string', enum: [...MODES], description: 'Permission assigned to the child. Cannot exceed your own effective authority.' },
            name: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,30}$', description: 'Optional short agent name (lowercase letters, digits, hyphens).' },
          },
          required: ['description', 'prompt', 'permission'],
        },
        output: toolOutput(textOf, (value) => ({ permissionGuard: { spawn: true, permission: value?.permission, status: value?.status } })),
        async execute(args, exec) {
          const parent = exec.agent;
          const subagents = ctx.get('subagents');
          if (parent === undefined || subagents === undefined || typeof subagents.startActivation !== 'function') return { ok: false, status: 'unavailable', message: '[permission-guard] The subagent service is not available in this composition.' };
          if (args === null || typeof args !== 'object' || !MODES.includes(args.permission) || typeof args.description !== 'string' || typeof args.prompt !== 'string' || args.description.trim() === '' || args.prompt.trim() === '') return { ok: false, status: 'invalid', message: '[permission-guard] description, prompt, and a valid permission are required.' };
          const parentOwner = service.ensureOwner(parent.id);
          const parentEffective = service.ledger.effectiveMode(parent.id);
          if (modeRank(args.permission) > modeRank(parentEffective)) return { ok: false, status: 'requires_escalation', message: `[permission-guard] Cannot create a child with ${modeName(args.permission)}: it exceeds your effective authority ${modeName(parentEffective)}. If your own request to raise your permission is approved, you may continue.` };
          let childBaseline = args.permission;
          let transferred = null;
          if (modeRank(args.permission) > modeRank(parentOwner.baseMode)) {
            const temp = service.ledger.activeTemporary(parent.id);
            if (temp === null) return { ok: false, status: 'requires_escalation', message: `[permission-guard] You have no active limited temporary quota above ${modeName(parentOwner.baseMode)} to assign. Ask the user for more permission first, or create the child at your baseline.` };
            const snap = service.ledger.snapshot(parent.id, service.now());
            const amount = temp.kind === 'count' ? temp.remaining : Math.max(1, snap.temporary.presentRemainingMs ?? temp.remainingMs);
            const debit = service.ledger.allocate(parent.id, { kind: temp.kind, target: args.permission, amount, now: service.now() });
            if (!debit.ok) return { ok: false, status: 'requires_escalation', message: `[permission-guard] Could not transfer quota to the child: ${debit.reason}` };
            transferred = { kind: temp.kind, target: args.permission, total: amount };
            childBaseline = parentOwner.baseMode;
          }
          const childId = randomUUID();
          pendingChildPermissions.set(childId, { parentId: parent.id, baseline: childBaseline, grant: transferred });
          try {
            const activation = await subagents.startActivation({
              provider,
              label: args.description.trim(),
              ...(typeof args.name === 'string' && args.name.length > 0 ? { name: args.name } : {}),
              prompt: [{ type: 'text', text: args.prompt }],
              parent,
              childId,
              delivery: 'parent',
              signal: exec.signal,
            });
            const grantText = transferred === null ? '' : ` It received your remaining ${transferred.kind === 'count' ? `${transferred.total} uses` : formatDurationMs(transferred.total)} at ${modeName(transferred.target)} as an independent temporary grant; your corresponding quota was transferred.`;
            return { ok: true, status: 'started', permission: args.permission, name: activation?.name ?? args.name ?? 'subagent', message: `[permission-guard] Started subagent ${activation?.name ?? args.name ?? 'subagent'} with assigned permission ${modeName(args.permission)}.${grantText}` };
          } catch (error) {
            pendingChildPermissions.delete(childId);
            return { ok: false, status: 'failed', message: `[permission-guard] Could not start subagent: ${error instanceof Error ? error.message : String(error)}` };
          }
        },
      };
      toolsCtx.effect(() => tools.register(definition), `permission-guard: ${toolName} tool`);
    }
  });

  // Establish a child's explicitly requested permission after DSH has written
  // its delegated policy overrides, but before its initial task is submitted.
  // agent/created runs earlier than those native writes, so setting the mode
  // there could be overwritten by the parent's inherited override.
  ctx.on('agent/created', (payload) => {
    const agent = payload?.agent;
    if (agent === undefined) return;
    // Intentionally deferred to subagent/start.
    void agent;
  });
  ctx.on('subagent/start', (info) => {
    const childId = info?.id;
    if (typeof childId !== 'string') return;
    const pending = pendingChildPermissions.get(childId);
    if (pending === undefined) return;
    pendingChildPermissions.delete(childId);
    try {
      const agent = ctx.get('agents')?.get?.(childId);
      if (agent === undefined) return;
      const actual = service.actualMode(agent.session);
      if (actual !== pending.baseline) {
        const presets = ctx.get('permissionPresets');
        if (presets?.set) presets.set(agent.session, pending.baseline);
      }
      service.ledger.ensure(childId, { baseMode: pending.baseline, parentId: pending.parentId });
      if (pending.grant !== null) {
        service.ledger.addGrant(childId, { kind: pending.grant.kind, target: pending.grant.target, total: pending.grant.total, now: service.now(), requestId: 'spawn:' + childId });
      }
      service.save();
    } catch {
      // The wrapper's request still fails closed if child setup could not be applied.
    }
  });

  // Runtime skill + automatic first-denial lesson injection. The skills
  // registry is another optional service that can arrive after this plugin's
  // initial apply on rc.2; wait for it instead of sampling once.
  ctx.inject(['skills'], (skillsCtx) => {
    const skills = skillsCtx.get('skills');
    if (skills === undefined || typeof skills.register !== 'function') return;
    skillsCtx.effect(() => skills.register({
      name: 'permission-guard',
      description: 'How to request once/count/time/permanent DSH permissions, use or revoke quota, and delegate permission to subagents without repeatedly hitting sandbox denials.',
      whenToUse: 'Automatically relevant after a sandbox permission denial or when work needs wider access than the current permission.',
      source: 'runtime',
      content: skillBody,
      invocation: { modelInvocable: true, userInvocable: true },
      resourceBase: { kind: 'opaque', description: 'Permission guard runtime skill bundled by the local plugin.' },
    }), 'permission-guard: runtime skill');
  });

  // Browser bridge: private authenticated logical channel on the built-in connection.
  const handler = async (endpoint, payload) => {
    try {
      if (endpoint === 'snapshot') return success(service.snapshot(payload?.sessionId));
      if (endpoint === 'getRequest') {
        const value = service.getRequest(payload?.requestId);
        return value === null ? failure('NOT_FOUND', 'permission request was not found or has expired') : success(value);
      }
      if (endpoint === 'decide') return success(service.decideFromUser(payload?.requestId, payload));
      if (endpoint === 'claimEscalation') return success(service.claimEscalation(payload));
      if (endpoint === 'manualSwitch') return success(await service.manualSwitch(payload?.sessionId, payload?.preset));
      if (endpoint === 'revokeTemporary') return success(service.revokeTemporaryForUser(payload?.sessionId));
      return failure('NOT_FOUND', `unknown permission-guard endpoint: ${endpoint}`);
    } catch (error) {
      return failure(typeof error?.code === 'string' ? error.code : 'PERMISSION_GUARD_ERROR', error instanceof Error ? error.message : String(error));
    }
  };
  // DSH 0.3.0-rc.2 provides `connection` asynchronously: the built-in provider
  // itself waits via ctx.inject, so sampling ctx.get('connection') once during
  // apply may see undefined and silently lose the RPC channel. Wait for both the
  // optional connection service and the WebServer it mounts routes on. Cordis
  // runs this callback when they become ready and disposes its route on unload.
  ctx.inject(['connection', 'webServer'], (bridgeCtx) => {
    const connection = bridgeCtx.get('connection');
    if (typeof connection?.rpc?.handle !== 'function') return;
    connection.rpc.handle('/permission-guard', handler);
  });

  // Native sandbox escalations covered by a temporary grant answer themselves.
  // Prepend: DSH's own browser bridge is an earlier listener; without this
  // it handles the ask first and our claim never sees the request.
  ctx.on('approval/request', async (request, next) => {
    let target = null;
    try {
      if (request?.toolName === 'permission_request' || (typeof request?.reason === 'string' && request.reason.startsWith('permission-guard:request:'))) return await next();
      target = escalationModeFromReason(request?.reason);
      const agentId = request?.agent?.id;
      if (target === null || typeof agentId !== 'string') return await next();
      if (!service.ledger.has(agentId)) service.ensureOwner(agentId);
      const claimed = service.claimEscalation({ sessionId: agentId, reason: request.reason, callId: request.callId, toolName: request.toolName });
      if (claimed.approved) return 'allowed-once';
      // The editable permission_request form replaces the shipped native
      // allow-once/reject card. Never fall through to DSH's browser bridge for
      // a sandbox escalation: without a covering grant it fails closed here and
      // the post-execute guidance tells the model to request permission.
      return 'unavailable';
    } catch {
      // Sandbox escalations fail closed without opening the native card.
      if (target !== null) return 'unavailable';
    }
    return await next();
  }, { prepend: true });

  // Verified model-generation activity drives timed grants. Tool execution and
  // waiting for approvals emit no assistant-stream frames.
  ctx.on('agent/assistant-stream', (payload) => {
    if (payload?.agent !== undefined && payload?.frame !== undefined) service.onAssistantFrame(payload.agent, payload.frame);
  });
  ctx.on('agent/status', (payload) => {
    if (payload?.status === 'idle' && typeof payload?.agent?.id === 'string') service.stopAgent(payload.agent.id);
  });
  ctx.on('agent/disposed', (payload) => {
    const id = payload?.agent?.id ?? payload?.agentId ?? payload?.id;
    if (typeof id === 'string') service.stopAgent(id);
  });

  // Denial guidance, model-facing usage/quota notices, and the one-time skill injection.
  // `tools/post-execute` runs for every nested PTC call and AGAIN for the root
  // `run_code`. DSH passes the same ToolStep object to all calls in one model
  // step; keep step/root delivery markers so a failure chain adds only one
  // message set. Nested calls defer all text to their PTC root, which emits a
  // single context message containing at most one aggregated usage summary.
  const guidedSteps = new WeakSet();
  const guidedRoots = new Set();
  const pendingRootContexts = new Map();
  function isNestedCall(exec) {
    return typeof exec?.rootCallId === 'string' && typeof exec?.callId === 'string' && exec.rootCallId !== exec.callId;
  }
  function pendingContextKey(exec) {
    if (typeof exec?.rootCallId !== 'string') return null;
    const owner = typeof exec?.agent?.id === 'string' ? exec.agent.id : '';
    return `${owner}\u0000${exec.rootCallId}`;
  }
  function deferContextToRoot(exec, texts) {
    if (texts.length === 0) return;
    const key = pendingContextKey(exec);
    if (key === null) return;
    const existing = pendingRootContexts.get(key);
    pendingRootContexts.set(key, existing === undefined ? texts.join('\n\n') : `${existing}\n\n${texts.join('\n\n')}`);
    if (pendingRootContexts.size > 4096) pendingRootContexts.delete(pendingRootContexts.keys().next().value);
  }
  function takeDeferredContext(exec) {
    const key = pendingContextKey(exec);
    if (key === null) return null;
    const text = pendingRootContexts.get(key);
    pendingRootContexts.delete(key);
    return text ?? null;
  }
  function guidanceAlreadyDelivered(exec) {
    const step = exec?.toolStep;
    if (step !== null && typeof step === 'object' && guidedSteps.has(step)) return true;
    const rootId = typeof exec?.rootCallId === 'string' ? exec.rootCallId : null;
    return rootId !== null && guidedRoots.has(rootId);
  }
  function rememberGuidance(exec) {
    const step = exec?.toolStep;
    if (step !== null && typeof step === 'object') guidedSteps.add(step);
    const rootId = typeof exec?.rootCallId === 'string' ? exec.rootCallId : null;
    if (rootId !== null) {
      guidedRoots.add(rootId);
      if (guidedRoots.size > 4096) guidedRoots.delete(guidedRoots.values().next().value);
    }
  }
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const downstream = await next();
    const ownerId = exec?.agent?.id;
    const baseGuidance = guidanceForResult(result);
    const guidance = typeof ownerId === 'string' && service.ledger.has(ownerId) ? service.guidanceFor(ownerId, baseGuidance) : baseGuidance;
    const texts = [];
    if (guidance !== null && !guidanceAlreadyDelivered(exec)) {
      rememberGuidance(exec);
      if (typeof ownerId === 'string' && service.claimSkillInjection(ownerId)) {
        // First permission failure: inject only the runtime skill. Its opening
        // section already states the immediate action, avoiding a second
        // overlapping notice. Preserve an adapted retry instruction if a
        // ticket/timed grant means the generic denial guidance would be wrong.
        texts.push(`<skill_content name="permission-guard">\n<skill_instructions>\n${skillBody}\n</skill_instructions>\n</skill_content>`);
        if (baseGuidance !== null && guidance.text !== baseGuidance.text) texts.push(guidance.text);
      } else {
        texts.push(guidance.text);
      }
    }
    if (isNestedCall(exec)) {
      deferContextToRoot(exec, texts);
      return downstream;
    }
    const deferred = takeDeferredContext(exec);
    const notices = typeof ownerId === 'string' ? service.drainNotices(ownerId) : [];
    const allTexts = [...(deferred === null ? [] : [deferred]), ...texts, ...notices].filter((text) => typeof text === 'string' && text.length > 0);
    if (allTexts.length === 0) return downstream;
    return {
      ...downstream,
      additionalContexts: [
        createNoticeMessage(allTexts.join('\n\n')),
        ...(Array.isArray(downstream?.additionalContexts) ? downstream.additionalContexts : []),
      ],
    };
  });
}
