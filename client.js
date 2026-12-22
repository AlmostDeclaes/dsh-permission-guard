window.__ModuleLoader__.load({
  id: '@local/dsh-permission-guard',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { Fragment, useCallback, useEffect, useMemo, useRef, useState } = React;
    const primitives = require('@deepseek-ai/dsh-client-ui-primitives/client');
    const {
      Menu, RiskConfirmation, Button,
      PermissionIconReadOnlyRegular, PermissionIconWorkspaceWriteRegular, PermissionIconFullAccessRegular, PermissionIconAutoReviewRegular,
      PermissionIconReadOnlyMedium, PermissionIconWorkspaceWriteMedium, PermissionIconFullAccessMedium, PermissionIconAutoReviewMedium,
      IconChevronDownOutlineRegular,
    } = primitives;

    const NS = 'permissionGuard';
    const FULL_ACCESS = 'danger-full-access';
    const AUTO_REVIEW = 'auto';
    const REQUEST_PREFIX = 'permission-guard:request:';
    const REVOKE_TEMPORARY = 'permission-guard:revoke-temporary';
    const MAX_COUNT = 1_000_000;
    const MAX_MINUTES = 1440;

    const zh = {
      mode: '访问模式，当前：{name}',
      'menu.label': '选择权限模式',
      'preset.readOnly': '仅可查看',
      'preset.workspaceWrite': '工作区内修改',
      'preset.fullAccess': '完全权限',
      'auto.label': '自动审查',
      'auto.badge': 'EXP',
      'auto.description': '无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。',
      'confirm.title': '确认启用完全权限？',
      'confirm.description': '启用完全权限后，智能体将减少确认步骤，并且可以直接执行更多操作，包括敏感操作、文件修改或外部命令。仅建议在你信任当前任务时使用。',
      'confirm.acknowledge': '我已了解风险，并愿意继续',
      'confirm.cancel': '取消',
      'confirm.enable': '启用完全权限',
      'confirm.close': '关闭',
      'auto.confirm.title': '确认启用自动审查（实验）？',
      'auto.confirm.description': '自动审查不使用沙箱，可能误放行或误拒绝，并会消耗额外 token。仅建议在你信任当前任务时使用。',
      'auto.confirm.acknowledge': '我已了解风险，并愿意继续',
      'auto.confirm.enable': '启用自动审查',
      'trigger.remainCount': '剩余 {n} 次',
      'trigger.remainTime': '{time}',
      'trigger.balanceAria': '{name}，{balance}',
      'trigger.tempTitle': '用户已授予临时 {target}：{balance}。再次手动切换权限会结束当前临时额度。',
      'trigger.flashTitle': '刚刚使用了一次临时权限',
      'switch.failed': '切换权限模式失败：{message}',
      'revoke.action': '撤销临时权限',
      'revoke.failed': '撤销临时权限失败：{message}',
      'catalog.unavailable': '权限模式暂不可用',
      'catalog.retry': '重试',
      'approval.waiting': '等待审批',
      'approval.detailAria': '审批详情',
      'approval.escalation': '工具 {toolName} 请求越权执行',
      'approval.genericEscalation': '工具 {toolName} 请求授权',
      'approval.reject': '拒绝',
      'approval.allowOnce': '允许一次',
      'approval.answerFailed': '提交审批结果失败：{message}',
      'req.waiting': '等待你的决定',
      'req.aria': '权限申请审批',
      'req.title': '模型申请权限',
      'req.titleChild': '子代理 {name} 申请权限',
      'req.reason': '申请原因',
      'req.target': '申请权限',
      'req.current': '当前 {name}',
      'req.requested': '模型期望：{summary}',
      'req.requestedTopUp': '模型申请追加：{summary}',
      'req.topUpHint': '这是额度追加：批准后会累加到当前剩余额度和总额度，不会覆盖原有额度；追加模式下不能选「仅此一次」，只能增加当前类型的额度或选择永久。',
      'req.actual': '实际授予类型（可修改）',
      'req.type.once': '仅此一次',
      'req.type.count': '按次数',
      'req.type.time': '按时间',
      'req.type.permanent': '永久',
      'req.countLabel': '实际可用次数',
      'req.countUnit': '次',
      'req.minutes': '分',
      'req.seconds': '秒',
      'req.hint.once': '一次性凭证：只由下一次超出原权限的操作使用，用完即失效，不长期抬高权限。次数用完前，普通不越权的读写不会消耗它。',
      'req.hint.count': '按次数扣减：只有真正突破原权限的操作才消耗 1 次；工作区内的普通读取或写入不计数。你可以修改上方实际次数。',
      'req.hint.time': '限时授权：只在模型思考/生成时计时，工具执行和等待都不扣时。每次使用完全权限的操作都会用黄色标记并在按钮闪一下提醒。',
      'req.hint.permanent': '永久：直接更改当前会话的基础权限档位，不会自动恢复原权限，直到你手动切回其他模式。确认时会再次弹出风险警告。',
      'req.hint.downgrade': '模型申请把自己降到更低权限，仍需你批准。批准后立即写入基础权限并清除更高临时额度；降低权限不弹永久风险警告。',
      'req.reject': '拒绝',
      'req.approve': '同意授予',
      'req.approvePermanent': '永久启用并同意',
      'req.loading': '正在读取申请…',
      'req.loadFailed': '无法读取权限申请：{message}',
      'req.invalidCount': '请输入 1 到 {max} 之间的整数次数。',
      'req.invalidTime': '请输入有效的分钟（0–{max}）和秒（0–59），总时长至少 1 秒。',
      'req.decideFailed': '提交决定失败：{message}',
      'req.summary.once': '仅此一次',
      'req.summary.count': '{n} 次',
      'req.summary.time': '{m} 分 {s} 秒',
      'req.summary.permanent': '永久',
      'req.perm.title': '确认永久启用「{name}」？',
      'req.perm.description': '选择永久后，当前会话将一直保持「{name}」，不会自动过期或恢复为原权限；之后的操作会按该权限放行，直到你手动切回其他模式。',
      'req.perm.acknowledge': '我已了解永久生效的影响，并愿意继续',
      'req.perm.confirm': '永久启用',
      'badge.fullTitle': '本次操作使用了临时完全权限',
      'useMark.once': '临时权限 · 一次性',
      'useMark.count': '临时权限 · 剩 {n} 次',
      'useMark.countDone': '临时权限 · 本次用完',
      'useMark.time': '临时权限 · 剩 {time}',
    };
    const en = {
      mode: 'Access mode, current: {name}',
      'menu.label': 'Choose permission mode',
      'preset.readOnly': 'Read Only',
      'preset.workspaceWrite': 'Workspace Write',
      'preset.fullAccess': 'Full access',
      'auto.label': 'Auto review',
      'auto.badge': 'EXP',
      'auto.description': 'Run without a sandbox after an experimental same-model review of every native tool call and PTC inner call.',
      'confirm.title': 'Enable Full access?',
      'confirm.description': 'Full access reduces confirmation steps and lets the agent perform more actions directly, including sensitive operations, file changes, or external commands. Only use it when you trust the current task.',
      'confirm.acknowledge': 'I understand the risks and want to continue',
      'confirm.cancel': 'Cancel',
      'confirm.enable': 'Enable Full access',
      'confirm.close': 'Close',
      'auto.confirm.title': 'Enable Auto review (experimental)?',
      'auto.confirm.description': 'Auto review runs without a sandbox and can falsely allow or deny actions. Only use it when you trust the current task.',
      'auto.confirm.acknowledge': 'I understand the risks and want to continue',
      'auto.confirm.enable': 'Enable Auto review',
      'trigger.remainCount': '{n} left',
      'trigger.remainTime': '{time}',
      'trigger.balanceAria': '{name}, {balance}',
      'trigger.tempTitle': 'Temporary {target} granted: {balance}. Manually choosing a mode again ends the current temporary grant.',
      'trigger.flashTitle': 'A temporary privileged use was just consumed',
      'switch.failed': 'Could not switch permission mode: {message}',
      'revoke.action': 'Revoke temporary permission',
      'revoke.failed': 'Could not revoke temporary permission: {message}',
      'catalog.unavailable': 'Permission modes are unavailable',
      'catalog.retry': 'Retry',
      'approval.waiting': 'Waiting for approval',
      'approval.detailAria': 'Approval details',
      'approval.escalation': 'Tool {toolName} requests privileged execution',
      'approval.genericEscalation': 'Tool {toolName} requests approval',
      'approval.reject': 'Reject',
      'approval.allowOnce': 'Allow once',
      'approval.answerFailed': 'Could not submit approval decision: {message}',
      'req.waiting': 'Waiting for your decision',
      'req.aria': 'Permission request approval',
      'req.title': 'Model requested permission',
      'req.titleChild': 'Subagent {name} requested permission',
      'req.reason': 'Reason',
      'req.target': 'Requested permission',
      'req.current': 'Current: {name}',
      'req.requested': 'Model requested: {summary}',
      'req.requestedTopUp': 'Model requested additional quota: {summary}',
      'req.topUpHint': 'Quota top-up: the approved amount is added to both the remaining and total quota, never overwritten. One-shot is unavailable for a top-up; you may add more of the active kind or choose permanent.',
      'req.actual': 'Actual grant type (editable)',
      'req.type.once': 'Once',
      'req.type.count': 'By count',
      'req.type.time': 'By time',
      'req.type.permanent': 'Permanent',
      'req.countLabel': 'Actual number of uses',
      'req.countUnit': 'uses',
      'req.minutes': 'min',
      'req.seconds': 'sec',
      'req.hint.once': 'One-shot ticket: spent only by the next operation that exceeds the original permission, and never raises the standing mode. In-boundary work does not consume it.',
      'req.hint.count': 'Each operation that truly crosses the original boundary deducts one; ordinary workspace reads/writes are free. You can edit the actual count above.',
      'req.hint.time': 'Counts only while the model is thinking/generating; tool execution and waiting are free. Every privileged operation is marked yellow and flashes the permission button.',
      'req.hint.permanent': 'Permanently changes this session’s baseline until you manually choose another mode. Choosing permanent requires a second risk-warning confirmation.',
      'req.hint.downgrade': 'The model asks to lower its own baseline; you still approve it. Higher temporary grants are cleared. No permanent-upgrade warning is needed for a downgrade.',
      'req.reject': 'Reject',
      'req.approve': 'Grant',
      'req.approvePermanent': 'Enable permanently',
      'req.loading': 'Loading permission request…',
      'req.loadFailed': 'Could not load the permission request: {message}',
      'req.invalidCount': 'Enter a whole number of uses from 1 to {max}.',
      'req.invalidTime': 'Enter valid minutes (0–{max}) and seconds (0–59), total at least 1 second.',
      'req.decideFailed': 'Could not submit decision: {message}',
      'req.summary.once': 'once',
      'req.summary.count': '{n} uses',
      'req.summary.time': '{m}m {s}s',
      'req.summary.permanent': 'permanent',
      'req.perm.title': 'Permanently enable “{name}”?',
      'req.perm.description': 'This session will stay at “{name}” permanently. It will not expire or return to the original permission automatically; later actions are allowed at that level until you choose another mode manually.',
      'req.perm.acknowledge': 'I understand the effect of a permanent switch and want to continue',
      'req.perm.confirm': 'Enable permanently',
      'badge.fullTitle': 'This operation used temporary Full access',
      'useMark.once': 'Temporary permission · one-shot',
      'useMark.count': 'Temporary permission · {n} left',
      'useMark.countDone': 'Temporary permission · final use',
      'useMark.time': 'Temporary permission · {time} left',
    };

    const MODE_ICON = {
      'read-only': PermissionIconReadOnlyMedium,
      'workspace-write': PermissionIconWorkspaceWriteMedium,
      'danger-full-access': PermissionIconFullAccessMedium,
      'auto': PermissionIconAutoReviewMedium,
    };
    const MODE_ICON_REGULAR = {
      'read-only': PermissionIconReadOnlyRegular,
      'workspace-write': PermissionIconWorkspaceWriteRegular,
      'danger-full-access': PermissionIconFullAccessRegular,
      'auto': PermissionIconAutoReviewRegular,
    };
    const PRESET_KEYS = { 'read-only': 'preset.readOnly', 'workspace-write': 'preset.workspaceWrite', 'danger-full-access': 'preset.fullAccess', 'auto': 'auto.label' };

    const CSS = `
.pg-anchor { display: inline-flex; min-width: 0; }
.pg-trigger {
  display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%;
  height: 28px; padding: 0 4px 0 12px; border: none; border-radius: var(--dsw-radius-sm);
  outline: none; background: transparent; color: var(--dsw-alias-label-secondary);
  font-family: inherit; font-size: 13px; line-height: 20px; font-weight: 500; cursor: pointer;
}
@media (hover: hover) { .pg-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.pg-trigger:focus-visible { box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.pg-trigger:disabled { color: var(--dsw-alias-label-dimmed); cursor: default; }
.pg-triggerWarn .pg-triggerLabel { color: var(--dsw-alias-state-warn-primary); }
.pg-triggerIcon { display: inline-flex; flex: 0 0 auto; align-items: center; }
.pg-triggerLabel { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pg-triggerBalance { flex: none; color: var(--dsw-alias-state-warn-primary); font-variant-numeric: tabular-nums; }
.pg-triggerWarn .pg-triggerIcon, .pg-triggerWarn .pg-triggerBalance { color: var(--dsw-alias-state-warn-primary); }
.pg-triggerFlash { animation: pg-use-flash 620ms ease-out; }
@keyframes pg-use-flash {
  0% { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 40%, transparent); box-shadow: 0 0 0 1px var(--dsw-alias-state-warn-primary); }
  45% { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 28%, transparent); box-shadow: 0 0 0 1px var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-state-warn-primary); }
  100% { background: transparent; box-shadow: none; }
}
.pg-chevron { display: inline-flex; flex: 0 0 auto; color: var(--dsw-alias-label-caption); }
.pg-chevron > svg { transition: transform 120ms ease; }
.pg-chevronOpen > svg { transform: rotate(180deg); }
/* Yellow official permission glyph in front of the call's own icon; no box, border, or text badge. */
[data-chat-call-id][data-permission-guard-temp-use] { position: relative !important; padding-left: 21px; }
[data-chat-call-id][data-permission-guard-temp-use]::before {
  content: ''; position: absolute; left: 1px; top: 50%; width: 16px; height: 16px; transform: translateY(-50%); pointer-events: none;
  background-color: var(--dsw-alias-state-warn-primary);
  --pg-use-glyph: url("data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20viewBox%3D'0%200%2016%2016'%20fill%3D'none'%3E%3Cpath%20d%3D'M6.59624%202.14853C7.50155%201.80917%208.49914%201.80919%209.40444%202.14859L14%204V7.11961C14%2011.6089%2010.5565%2013.5975%208.00035%2014.5779C5.44423%2013.5975%202%2011.6089%202%207.11961V4L6.59624%202.14853Z'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M8%204.5V10'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M8%2011V12'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3C%2Fsvg%3E");
  -webkit-mask: var(--pg-use-glyph) center / contain no-repeat;
  mask: var(--pg-use-glyph) center / contain no-repeat;
}
[data-chat-call-id][data-permission-guard-temp-use][data-permission-guard-temp-mode="read-only"]::before { --pg-use-glyph: url("data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20viewBox%3D'0%200%2016%2016'%20fill%3D'none'%3E%3Cpath%20d%3D'M5.08545%208.13775L7.18455%2010.2368C7.26636%2010.3187%207.4003%2010.3142%207.47649%2010.2271L11.5148%205.61194'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M6.59624%202.14853C7.50155%201.80917%208.49914%201.80919%209.40444%202.14859L14%204V7.11961C14%2011.6089%2010.5565%2013.5975%208.00035%2014.5779C5.44423%2013.5975%202%2011.6089%202%207.11961V4L6.59624%202.14853Z'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3C%2Fsvg%3E"); }
[data-chat-call-id][data-permission-guard-temp-use][data-permission-guard-temp-mode="workspace-write"]::before { --pg-use-glyph: url("data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20viewBox%3D'0%200%2016%2016'%20fill%3D'none'%3E%3Cpath%20d%3D'M14%206.68994V4L9.40444%202.14859C8.49914%201.80919%207.50155%201.80917%206.59624%202.14853L2%204V7.11961C2%2011.6089%205.44423%2013.5975%208.00035%2014.5779C8.404%2014.4231%208.8303%2014.2432%209.264%2014.035'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M5.5%206.5H10.5M5.5%2010H8.5'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M10.37865%2013.47795L14.23015%208.23882M12.5%2013H15.5'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3C%2Fsvg%3E"); }
[data-chat-call-id][data-permission-guard-temp-use][data-permission-guard-temp-mode="danger-full-access"]::before { --pg-use-glyph: url("data:image/svg+xml,%3Csvg%20xmlns%3D'http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg'%20viewBox%3D'0%200%2016%2016'%20fill%3D'none'%3E%3Cpath%20d%3D'M6.59624%202.14853C7.50155%201.80917%208.49914%201.80919%209.40444%202.14859L14%204V7.11961C14%2011.6089%2010.5565%2013.5975%208.00035%2014.5779C5.44423%2013.5975%202%2011.6089%202%207.11961V4L6.59624%202.14853Z'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M8%204.5V10'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3Cpath%20d%3D'M8%2011V12'%20stroke%3D'%23000'%20stroke-width%3D'1.3'%20stroke-linejoin%3D'round'%2F%3E%3C%2Fsvg%3E"); }
.pg-optionLabel { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
.pg-optionLabelText { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pg-optionBadge { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 8px; line-height: 10px; font-weight: 500; letter-spacing: 0.2px; }
.pg-errorToast {
  position: fixed; right: 16px; bottom: 96px; z-index: 1300; width: min(360px, calc(100vw - 32px)); box-sizing: border-box;
  padding: 10px 12px; border: 0.5px solid var(--dsw-alias-state-error-primary); border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-state-error-primary);
  box-shadow: var(--dsw-elevation-panel, var(--dsw-shadow-lv2)); font-size: 13px; line-height: 20px; overflow-wrap: anywhere;
}
.pg-catalogFallback { display: inline-flex; align-items: center; gap: 6px; height: 28px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-sm); background: transparent; color: var(--dsw-alias-label-tertiary); font-family: inherit; font-size: 12px; cursor: pointer; }

.pg-approvalRoot { display: flex; flex-direction: column; align-items: center; padding: 8px calc(var(--dsh-composer-side-clearance, 0px) + 16px) 12px; outline: none; }
.pg-approvalCard {
  overflow: hidden; width: 100%; max-width: var(--dsh-chat-content-width, 760px);
  border: 1px solid var(--dsw-alias-state-warn-secondary); border-radius: var(--dsw-radius-xl);
  background: var(--dsw-specific-input-major, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-primary);
  box-shadow: var(--dsw-shadow-lv2, var(--dsw-elevation-panel));
  font-family: inherit; --dsh-scrollbar-thumb: var(--dsw-alias-scrollbar-bg-l2); --dsh-scrollbar-thumb-hover: var(--dsw-alias-scrollbar-hover-l2);
}
.pg-approvalStrip { display: flex; align-items: center; gap: 8px; padding: 10px 16px; background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-primary); font-size: 13px; line-height: 18px; }
.pg-approvalDot { width: 8px; height: 8px; border-radius: 50%; background: currentColor; flex: none; }
.pg-approvalDot[data-busy='true'] { animation: pg-pulse 1s ease-in-out infinite alternate; }
@keyframes pg-pulse { from { opacity: 0.35; } to { opacity: 1; } }
@media (prefers-reduced-motion: reduce) { .pg-approvalDot[data-busy='true'], .pg-triggerFlash { animation: none; } .pg-chevron > svg { transition: none; } }
.pg-approvalBody { box-sizing: border-box; display: flex; flex-direction: column; gap: 8px; max-height: var(--dsh-composer-text-max-height, 300px); overflow-y: auto; padding: 12px 16px 0; }
.pg-approvalBody:focus { outline: none; }
.pg-approvalHeadline { color: var(--dsw-alias-label-primary); font-size: 15px; font-weight: 500; line-height: 24px; overflow-wrap: anywhere; }
.pg-approvalModes { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-top: 1px; }
.pg-modeChip { display: inline-flex; align-items: center; gap: 4px; height: 24px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 18px; white-space: nowrap; }
.pg-modeRequested { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-secondary); }
.pg-modeArrow { color: var(--dsw-alias-label-tertiary); font-size: 13px; line-height: 20px; }
.pg-approvalReason { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; white-space: pre-wrap; }
.pg-approvalError { margin-top: 2px; padding: 9px 12px; border: 0.5px solid var(--dsw-alias-state-error-primary); border-radius: var(--dsw-radius-md); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 8%, transparent); color: var(--dsw-alias-state-error-primary); font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.pg-approvalActions { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 8px; padding: 14px 16px; }
.pg-rejectBtn:hover:not(:disabled) { color: var(--dsw-alias-state-error-primary); }

.pg-reqSection { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.pg-reqLabel { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; font-weight: 500; }
.pg-reqReason { margin: 0; color: var(--dsw-alias-label-primary); font-size: 14px; line-height: 22px; overflow-wrap: anywhere; white-space: pre-wrap; }
.pg-reqTypes { display: flex; flex-wrap: wrap; gap: 6px; }
.pg-reqType {
  height: 30px; padding: 0 12px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-sm);
  background: transparent; color: var(--dsw-alias-label-secondary); font-family: inherit; font-size: 13px; line-height: 20px; cursor: pointer;
}
@media (hover: hover) { .pg-reqType:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); } }
.pg-reqType[aria-checked='true'] { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l3); font-weight: 500; }
.pg-reqType:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
.pg-reqType:disabled { opacity: 0.4; cursor: not-allowed; }
.pg-reqFields { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.pg-reqField { display: inline-flex; align-items: center; gap: 6px; color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; }
.pg-number {
  box-sizing: border-box; width: 86px; height: 30px; padding: 0 9px; border: 0.5px solid var(--dsw-alias-border-l3);
  border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  font-family: inherit; font-size: 13px; line-height: 20px; font-variant-numeric: tabular-nums;
}
.pg-number:focus-visible { outline: 2px solid var(--dsw-alias-state-business-primary); outline-offset: 1px; }
.pg-number:disabled { opacity: 0.4; }
.pg-reqHint { margin: 0; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 19px; overflow-wrap: anywhere; }
.pg-reqRequested { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 18px; }
.pg-loading { color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 20px; padding: 2px 0; }
`;

    function fallbackT(key, params) {
      let value = zh[key] !== undefined ? zh[key] : en[key] !== undefined ? en[key] : key;
      if (params !== undefined) for (const [name, replacement] of Object.entries(params)) value = value.replaceAll('{' + name + '}', String(replacement));
      return value;
    }
    function makeT(t) {
      if (typeof t === 'function') return (key, params) => {
        const value = t(key, params);
        if ((value === undefined || value === null || value === key) && (zh[key] !== undefined || en[key] !== undefined)) return fallbackT(key, params);
        return String(value);
      };
      return fallbackT;
    }
    function errorText(error) { return error instanceof Error ? error.message : String(error); }
    function titleCaseKebab(value) { return String(value).split('-').filter(Boolean).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' '); }
    function labelFor(value, name, t) {
      const key = PRESET_KEYS[value];
      if (key !== undefined) { const label = t(key); if (label !== key) return label; }
      if (typeof name === 'string' && name.length > 0) return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) ? titleCaseKebab(name) : name;
      return titleCaseKebab(value);
    }
    function formatDurationMs(ms) {
      const totalSeconds = Math.max(0, Math.ceil(ms / 1000));
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
    function modeIcon(mode, regular, size) {
      const Component = (regular ? MODE_ICON_REGULAR : MODE_ICON)[mode];
      return Component === undefined ? null : h(Component, { size });
    }
    function exactMode(value) { return value === 'auto' ? FULL_ACCESS : value; }
    function temporaryUseLabel(use, t) {
      if (use.kind === 'once') return t('useMark.once');
      if (use.kind === 'count') return use.remainingAfter > 0 ? t('useMark.count', { n: use.remainingAfter }) : t('useMark.countDone');
      if (use.kind === 'time') return t('useMark.time', { time: formatDurationMs(Math.max(0, use.remainingMsAfter ?? 0)) });
      return '';
    }
    // The shipped ToolCallBranch stamps every rendered call (including nested
    // PTC calls and subcalls) with data-chat-call-id. Decorate those existing
    // rows instead of replacing any official tool renderer.
    function paintTemporaryUseMarks(uses, labelFor) {
      if (typeof document === 'undefined' || typeof labelFor !== 'function') return 0;
      const wanted = new Map();
      for (const use of Array.isArray(uses) ? uses : []) {
        if (typeof use?.useId !== 'string' || use.useId.length === 0) continue;
        const text = labelFor(use);
        if (text !== '') wanted.set(use.useId, { text, kind: use.kind, mode: exactMode(use.target ?? FULL_ACCESS) });
      }
      let painted = 0;
      const rows = Array.from(document.querySelectorAll('[data-chat-call-id]'));
      const renderedIds = new Set(rows.map((row) => row.getAttribute('data-chat-call-id')).filter((id) => id !== null));
      const modeOrder = ['read-only', 'workspace-write', 'danger-full-access'];
      for (const row of rows) {
        const id = row.getAttribute('data-chat-call-id');
        let mark = id === null ? undefined : wanted.get(id);
        if (mark === undefined && id !== null) {
          // DSH unmounts a collapsed program call's SubCallList. Its inner
          // privileged rows then vanish from the DOM, but the outer root row
          // (id without the `:ptc:n` suffix) remains. When no charged child
          // row is currently rendered, mirror the same icon on that outer row.
          const prefix = id + ':';
          const childMarks = [];
          for (const [useId, candidate] of wanted) if (useId.startsWith(prefix)) childMarks.push([useId, candidate]);
          if (childMarks.length > 0 && !childMarks.some(([useId]) => renderedIds.has(useId))) {
            let mode = childMarks[0][1].mode;
            for (const [, candidate] of childMarks) if (modeOrder.indexOf(candidate.mode) > modeOrder.indexOf(mode)) mode = candidate.mode;
            const last = childMarks[childMarks.length - 1][1];
            mark = { text: last.text, kind: last.kind, mode };
          }
        }
        if (mark !== undefined) {
          if (row.getAttribute('data-permission-guard-temp-use') !== mark.kind) row.setAttribute('data-permission-guard-temp-use', mark.kind ?? 'true');
          if (row.getAttribute('data-permission-guard-temp-label') !== mark.text) row.setAttribute('data-permission-guard-temp-label', mark.text);
          if (row.getAttribute('data-permission-guard-temp-mode') !== mark.mode) row.setAttribute('data-permission-guard-temp-mode', mark.mode);
          painted += 1;
        } else if (row.hasAttribute('data-permission-guard-temp-use')) {
          row.removeAttribute('data-permission-guard-temp-use');
          row.removeAttribute('data-permission-guard-temp-label');
          row.removeAttribute('data-permission-guard-temp-mode');
        }
      }
      return painted;
    }

    async function callGuard(ctx, endpoint, payload) {
      const rpc = ctx?.connection?.rpc;
      if (rpc === undefined || typeof rpc.call !== 'function') throw new Error('DSH connection RPC is unavailable');
      const result = await rpc.call('/permission-guard', endpoint, payload ?? {});
      if (result === null || result?.ok !== true) {
        const error = new Error(result?.error?.message || result?.error?.code || 'permission-guard request failed');
        if (typeof result?.error?.code === 'string') error.code = result.error.code;
        throw error;
      }
      return result.value;
    }
    async function fetchCatalog(ctx) {
      const result = await ctx.remote.permissionPresets.catalog();
      if (!result || !result.ok) throw new Error(result?.error?.message || result?.error?.code || 'permission catalog unavailable');
      return result.value;
    }

    // ---------------------------------------------------------------------
    // Permission mode control: official DSH Menu + RiskConfirmation + icons.
    // ---------------------------------------------------------------------
    function PermissionControl(props) {
      const { locked, useProjection, t, loadCatalog, snapshot: fetchSnapshot, manualSwitch, revokeTemporary, syncPendingRequests, markSnapshotUses, isLive } = props;
      const tt = useMemo(() => makeT(t), [t]);
      const selection = useProjection('permissions');
      const [catalog, setCatalog] = useState(null);
      const [loadFailure, setLoadFailure] = useState(null);
      const [open, setOpen] = useState(false);
      const [confirming, setConfirming] = useState(null);
      const [acknowledged, setAcknowledged] = useState(false);
      const [pendingPick, setPendingPick] = useState(null);
      const [failure, setFailure] = useState(null);
      const [grant, setGrant] = useState(null);
      const [snapshotFailure, setSnapshotFailure] = useState(null);
      const [offline, setOffline] = useState(() => typeof isLive === 'function' && !isLive());
      const [receiving, setReceiving] = useState(0);
      const [flashOn, setFlashOn] = useState(false);
      const [, setClockTick] = useState(0);
      const aliveRef = useRef(true);
      const lastSeqRef = useRef(null);
      const receivedAtRef = useRef(0);
      const flashTimerRef = useRef(null);

      useEffect(() => {
        aliveRef.current = true;
        let active = true;
        const load = () => {
          setLoadFailure(null);
          Promise.resolve().then(() => loadCatalog()).then((value) => { if (active) setCatalog(value); }, (error) => { if (active) setLoadFailure(errorText(error)); });
        };
        load();
        return () => { active = false; aliveRef.current = false; };
      }, []);

      useEffect(() => {
        let active = true;
        const pull = async () => {
          try {
            if (typeof isLive === 'function' && !isLive()) {
              if (active) { setSnapshotFailure(null); setGrant(null); setOffline(true); lastSeqRef.current = null; }
              return;
            }
            // Liveness can become available after the first paint (and can
            // return after a restart). Recover on the next poll instead of
            // leaving the control permanently disabled by a stale mount-time
            // `offline` value. Archived sessions still make no snapshot RPC.
            if (active) setOffline(false);
            const next = await fetchSnapshot();
            if (!active) return;
            if (next === null || next === undefined) {
              if (typeof isLive === 'function' && !isLive()) { setGrant(null); setOffline(true); }
              return;
            }
            setOffline(false);
            const now = Date.now();
            receivedAtRef.current = now;
            setReceiving(now);
            setGrant(next);
            setSnapshotFailure(null);
            if (typeof syncPendingRequests === 'function' && Array.isArray(next.pendingUserRequests)) syncPendingRequests(next.pendingUserRequests);
            if (typeof markSnapshotUses === 'function' && Array.isArray(next.recentUses)) markSnapshotUses(next.recentUses);
            const revision = typeof next.revision === 'number' ? next.revision : 0;
            const previous = lastSeqRef.current;
            if (previous === null) {
              lastSeqRef.current = revision;
            } else if (revision > previous) {
              lastSeqRef.current = revision;
              const uses = Array.isArray(next.recentUses) ? next.recentUses : [];
              if (uses.some((use) => use.seq > previous && use.flash === true)) {
                setFlashOn(false);
                if (flashTimerRef.current !== null) clearTimeout(flashTimerRef.current);
                requestAnimationFrame(() => {
                  if (!active) return;
                  setFlashOn(true);
                  flashTimerRef.current = setTimeout(() => { flashTimerRef.current = null; setFlashOn(false); }, 650);
                });
              }
            } else if (revision < previous) {
              lastSeqRef.current = revision;
            }
          } catch (error) {
            // Keep the last known balance; the Host remains authoritative.
            if (!active) return;
            if (error?.code === 'UNKNOWN_SESSION') {
              // The session became idle between polls: match the shipped
              // PermissionSelect's read-only Custom state instead of leaking
              // the transport message into the permission label.
              setSnapshotFailure(null);
              setGrant(null);
              setOffline(true);
            } else {
              setSnapshotFailure(errorText(error));
            }
          }
        };
        pull();
        const interval = setInterval(pull, 500);
        return () => {
          active = false;
          clearInterval(interval);
          if (flashTimerRef.current !== null) { clearTimeout(flashTimerRef.current); flashTimerRef.current = null; }
        };
      }, [isLive]);

      const temp = grant?.temporary ?? null;
      useEffect(() => {
        if (temp?.kind !== 'time' || !temp.modelActive) return undefined;
        const interval = setInterval(() => setClockTick((value) => value + 1), 250);
        return () => clearInterval(interval);
      }, [temp?.kind, temp?.modelActive]);

      if (selection === undefined) return null;
      if (catalog === null) {
        if (loadFailure === null) return null;
        return h(Fragment, null,
          h('style', { 'data-permission-guard-style': 'true' }, CSS),
          h('span', { className: 'pg-anchor' },
            h('button', { type: 'button', className: 'pg-catalogFallback', title: tt('catalog.unavailable') + ': ' + loadFailure, disabled: offline, onClick: () => { setCatalog(null); setLoadFailure(null); }, }, tt('catalog.unavailable') + ' · ' + tt('catalog.retry') + ' · ' + loadFailure)));
      }

      const rawCurrent = selection.currentValue;
      const shownValue = temp !== null ? exactMode(temp.target) : rawCurrent;
      const optionForShown = catalog.options.find((option) => option.value === shownValue);
      const baseLabel = optionForShown === undefined ? labelFor(shownValue, shownValue, tt) : labelFor(optionForShown.value, optionForShown.name, tt);
      let balance = null;
      let displayMs = null;
      if (temp?.kind === 'count') balance = tt('trigger.remainCount', { n: temp.remaining });
      if (temp?.kind === 'time') {
        const baseMs = temp.presentRemainingMs ?? temp.remainingMs;
        displayMs = Math.max(0, baseMs - (temp.modelActive ? Date.now() - receivedAtRef.current : 0));
        balance = tt('trigger.remainTime', { time: formatDurationMs(displayMs) });
      }
      const warn = temp?.kind === 'count'
        ? temp.remaining <= 1 || temp.remaining * 5 <= temp.total
        : temp?.kind === 'time'
          ? displayMs <= 30000 || displayMs * 5 <= temp.totalMs
          : false;
      const busy = pendingPick !== null || offline;
      const ariaLabel = balance === null ? tt('mode', { name: baseLabel }) : tt('trigger.balanceAria', { name: baseLabel, balance });
      const title = temp === null ? (optionForShown === undefined ? undefined : optionForShown.description) : tt('trigger.tempTitle', { target: baseLabel, balance });

      const hasTemporary = temp !== null || (Array.isArray(grant?.onceTickets) && grant.onceTickets.length > 0);
      const items = catalog.options.map((option) => {
        const label = labelFor(option.value, option.name, tt);
        const decorated = option.value === AUTO_REVIEW
          ? h('span', { className: 'pg-optionLabel' }, h('span', { className: 'pg-optionLabelText' }, label), h('span', { className: 'pg-optionBadge' }, tt('auto.badge')))
          : label;
        const icon = modeIcon(option.value, true, 14);
        return { id: option.value, label: decorated, ...(icon === null ? {} : { icon }) };
      });
      if (hasTemporary) {
        items.push({ type: 'separator', id: 'permission-guard:revoke-separator' });
        items.push({ id: REVOKE_TEMPORARY, label: tt('revoke.action'), danger: true });
      }

      const runSwitch = (mode) => {
        if (offline) return;
        setFailure(null);
        setPendingPick(mode);
        Promise.resolve().then(() => manualSwitch(mode)).then((next) => {
          if (!aliveRef.current) return;
          if (next !== null && next !== undefined) { setGrant(next); receivedAtRef.current = Date.now(); setReceiving(receivedAtRef.current); }
        }).catch((error) => {
          if (!aliveRef.current) return;
          setFailure(tt('switch.failed', { message: errorText(error) }));
        }).finally(() => { if (aliveRef.current) setPendingPick(null); });
      };

      const runRevoke = () => {
        if (offline || typeof revokeTemporary !== 'function') return;
        setFailure(null);
        setPendingPick(REVOKE_TEMPORARY);
        Promise.resolve().then(() => revokeTemporary()).then((result) => {
          if (!aliveRef.current) return;
          const next = result?.snapshot ?? result;
          if (next !== null && next !== undefined) { setGrant(next); receivedAtRef.current = Date.now(); setReceiving(receivedAtRef.current); }
        }).catch((error) => {
          if (!aliveRef.current) return;
          setFailure(tt('revoke.failed', { message: errorText(error) }));
        }).finally(() => { if (aliveRef.current) setPendingPick(null); });
      };

      const choose = (mode) => {
        if (offline) return;
        setOpen(false);
        if (mode === REVOKE_TEMPORARY) { if (hasTemporary) runRevoke(); return; }
        const isKnown = catalog.options.some((option) => option.value === mode);
        if (!isKnown) return;
        const activeShown = temp !== null ? exactMode(temp.target) : rawCurrent;
        if (mode === rawCurrent && temp === null) return;
        if (mode === activeShown && temp !== null) return;
        if (mode === FULL_ACCESS || mode === AUTO_REVIEW) {
          setAcknowledged(false);
          setConfirming(mode);
          return;
        }
        runSwitch(mode);
      };
      const closeConfirmation = () => { setAcknowledged(false); setConfirming(null); };
      const confirmSwitch = () => {
        const mode = confirming;
        setAcknowledged(false);
        setConfirming(null);
        if (mode !== null) runSwitch(mode);
      };

      const trigger = h('button', {
        type: 'button', className: 'pg-trigger' + (flashOn ? ' pg-triggerFlash' : '') + (warn ? ' pg-triggerWarn' : ''),
        'aria-label': ariaLabel, 'aria-haspopup': 'menu', 'aria-expanded': open, title,
        // DSH accepts permission-preset changes at any time; while a turn is
        // streaming the native runtime simply tells the model at the next turn.
        // `locked` belongs to the other composer tools, not this control.
        disabled: busy,
        onClick: () => { if (open) setOpen(false); else { setFailure(null); setOpen(true); } },
      },
      h('span', { className: 'pg-triggerIcon', 'aria-hidden': 'true' }, modeIcon(shownValue, false, 16)),
      h('span', { className: 'pg-triggerLabel' }, snapshotFailure === null ? baseLabel : baseLabel + ' · ' + snapshotFailure),
      balance === null ? null : h('span', { className: 'pg-triggerBalance' }, '· ' + balance),
      h('span', { className: 'pg-chevron' + (open ? ' pg-chevronOpen' : ''), 'aria-hidden': 'true' }, h(IconChevronDownOutlineRegular, { size: 16 })));

      const auto = confirming === AUTO_REVIEW;
      const confirmation = confirming === null ? null : h(RiskConfirmation, {
        open: true,
        title: tt(auto ? 'auto.confirm.title' : 'confirm.title'),
        description: tt(auto ? 'auto.confirm.description' : 'confirm.description'),
        acknowledgeLabel: tt(auto ? 'auto.confirm.acknowledge' : 'confirm.acknowledge'),
        cancelLabel: tt('confirm.cancel'),
        closeLabel: tt('confirm.close'),
        confirmLabel: tt(auto ? 'auto.confirm.enable' : 'confirm.enable'),
        acknowledged,
        disabled: busy,
        onAcknowledgedChange: setAcknowledged,
        onCancel: closeConfirmation,
        onConfirm: confirmSwitch,
      });

      return h(Fragment, null,
        h('style', { 'data-permission-guard-style': 'true' }, CSS),
        h(Menu, { open, items, selectedId: shownValue, onSelect: choose, onClose: () => setOpen(false), side: 'top', portal: true, anchor: trigger }),
        failure === null ? null : h('div', { className: 'pg-errorToast', role: 'alert' }, failure),
        confirmation);
    }

    // ---------------------------------------------------------------------
    // Native approval transport: PendingApproval mirrors the shipped client.
    // ---------------------------------------------------------------------
    class PendingApproval {
      constructor(sessionId, request) {
        this.sessionId = sessionId;
        this.kind = 'approval';
        PendingApproval.nextKey += 1;
        this.key = 'permission-guard:approval:' + String(PendingApproval.nextKey);
        this.toolName = request.toolName;
        this.callId = request.callId;
        this.reason = request.reason;
        this.displayReason = request.displayReason;
        this.permissionRequestId = null;
        const completion = Promise.withResolvers ? Promise.withResolvers() : (() => { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; })();
        this.result = completion.promise;
        this._resolve = completion.resolve;
        this._reject = completion.reject;
        this._signal = request.signal;
        this._delegated = Symbol('permission-guard approval delegated');
        this._settled = false;
        if (request.signal === undefined) { this._onAbort = undefined; return; }
        this._onAbort = () => { this.abort(request.signal.reason ?? new Error('approval request was aborted')); };
        request.signal.addEventListener('abort', this._onAbort, { once: true });
        if (request.signal.aborted) this._onAbort();
      }
      get answerable() { return !this._settled; }
      answer(outcome) {
        try { this._finish(() => { this._resolve(outcome); }); return Promise.resolve(); }
        catch (error) { return Promise.reject(error instanceof Error ? error : new Error('pending approval settlement failed', { cause: error })); }
      }
      delegate() { if (this._settled) return; this._finish(() => { this._reject(this._delegated); }); }
      isDelegation(reason) { return reason === this._delegated; }
      abort(reason) { if (this._settled) return; this._finish(() => { this._reject(reason); }); }
      _finish(settle) {
        if (this._settled) throw new Error('pending approval ' + this.key + ' is already settled');
        this._settled = true;
        if (this._signal !== undefined && this._onAbort !== undefined) this._signal.removeEventListener('abort', this._onAbort);
        settle();
      }
    }
    PendingApproval.nextKey = 0;

    async function answerApproval(ctx, owner, request, next, registerPendingInteraction) {
      const sessionId = ctx.sessions.scopeOf(owner);
      if (sessionId === undefined) return next();
      const reason = typeof request.reason === 'string' ? request.reason : '';
      const isPermissionRequest = reason.startsWith(REQUEST_PREFIX) || request.toolName === 'permission_request';
      // First chance: a temporary grant can answer a genuine native sandbox
      // escalation itself. The Host consumes the quota atomically and returns
      // allowed-once; otherwise the ordinary approval UI still appears.
      if (!isPermissionRequest) {
        try {
          const claimed = await callGuard(ctx, 'claimEscalation', { sessionId, reason, callId: request.callId, toolName: request.toolName });
          if (claimed !== null && claimed?.approved === true) return 'allowed-once';
        } catch {
          // Fall back to ordinary user approval.
        }
      }
      const pending = new PendingApproval(sessionId, {
        toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (isPermissionRequest) {
        if (!reason.startsWith(REQUEST_PREFIX) || reason.length <= REQUEST_PREFIX.length) return next();
        pending.permissionRequestId = reason.slice(REQUEST_PREFIX.length);
      }
      let complete;
      const completed = new Promise((resolve) => { complete = resolve; });
      const remove = registerPendingInteraction(pending, async () => { pending.delegate(); await completed; });
      return (async () => {
        try {
          try { return await pending.result; }
          catch (error) { if (pending.isDelegation(error)) return await next(); throw error; }
        } finally {
          remove();
          complete();
        }
      })();
    }

    function useApprovalAnswer(approval, t) {
      const waitingRef = useRef(false);
      const activeRef = useRef(true);
      const [busy, setBusy] = useState(false);
      const [failure, setFailure] = useState(null);
      useEffect(() => { activeRef.current = true; return () => { activeRef.current = false; }; }, []);
      const submit = useCallback(async (outcome) => {
        if (waitingRef.current || !approval.answerable) return;
        waitingRef.current = true;
        setBusy(true);
        setFailure(null);
        try { await approval.answer(outcome); }
        catch (error) {
          waitingRef.current = false;
          if (activeRef.current) { setBusy(false); setFailure(makeT(t)('approval.answerFailed', { message: errorText(error) })); }
        }
      }, [approval, t]);
      return { busy: busy || waitingRef.current, failure, submit };
    }

    function NormalApprovalPanel({ approval, t, resolveReason }) {
      const tt = useMemo(() => makeT(t), [t]);
      const { busy, failure, submit } = useApprovalAnswer(approval, t);
      const cardRef = useRef(null);
      useEffect(() => { if (cardRef.current !== null) cardRef.current.focus({ preventScroll: true }); }, []);
      let title;
      if (approval.displayReason !== undefined && typeof resolveReason === 'function') {
        try { title = resolveReason(approval.displayReason); } catch { title = approval.displayReason.zh || approval.displayReason.en; }
      }
      if (title === undefined || title === null || title === '') title = approval.reason || tt('approval.genericEscalation', { toolName: approval.toolName });
      const onKeyDown = (event) => {
        if (event.defaultPrevented || busy) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target === null || cardRef.current === null || !cardRef.current.contains(target)) return;
        if (event.key !== 'Enter' && event.key !== 'Escape') return;
        if (event.key === 'Enter' && target.closest('button, a[href], [role="button"]') !== null) return;
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
        event.preventDefault(); event.stopPropagation();
        if (event.repeat || event.nativeEvent?.isComposing || event.keyCode === 229) return;
        void submit(event.key === 'Enter' ? 'allowed-once' : 'rejected');
      };
      return h(Fragment, null,
        h('style', { 'data-permission-guard-style': 'true' }, CSS),
        h('div', { className: 'pg-approvalRoot' },
          h('div', { ref: cardRef, className: 'pg-approvalCard', tabIndex: -1, role: 'group', 'aria-label': tt('approval.detailAria'), 'aria-busy': busy, onKeyDown },
            h('div', { className: 'pg-approvalStrip' }, h('span', { className: 'pg-approvalDot', 'data-busy': busy, 'aria-hidden': 'true' }), tt('approval.waiting')),
            h('div', { className: 'pg-approvalBody' },
              h('div', { className: 'pg-approvalHeadline' }, title),
              failure === null ? null : h('div', { className: 'pg-approvalError', role: 'alert' }, failure)),
            h('div', { className: 'pg-approvalActions' },
              h(Button, { variant: 'outline', className: 'pg-rejectBtn', disabled: busy, onClick: () => { void submit('rejected'); } }, tt('approval.reject')),
              h(Button, { variant: 'primary', disabled: busy, onClick: () => { void submit('allowed-once'); } }, tt('approval.allowOnce'))))));
    }

    function typeSummary(request, tt) {
      if (request.grantType === 'count') return tt('req.summary.count', { n: request.count });
      if (request.grantType === 'time') return tt('req.summary.time', { m: request.minutes, s: String(request.seconds).padStart(2, '0') });
      return tt('req.summary.' + request.grantType);
    }

    // Units are suffixes: the reader sees [x] 分 [y] 秒. The aria-label keeps
    // each unlabelled numeric input announceable by assistive technology.
    function buildTimeFields(h, tt, { minutesStr, secondsStr, busy, onMinutesChange, onSecondsChange }) {
      const field = (unitKey, value, onChange) => h('label', { className: 'pg-reqField pg-timeField' },
        h('input', {
          className: 'pg-number pg-timeNumber', type: 'text', inputMode: 'numeric', pattern: '[0-9]*', value, disabled: busy, 'aria-label': tt(unitKey), onChange,
        }),
        h('span', { className: 'pg-timeUnit' }, tt(unitKey)));
      return h('div', { className: 'pg-reqFields pg-timeFields' },
        field('req.minutes', minutesStr, onMinutesChange),
        field('req.seconds', secondsStr, onSecondsChange));
    }

    function PermissionRequestPanel({ approval, t, loadRequest, decideRequest }) {
      const tt = useMemo(() => makeT(t), [t]);
      const activeRef = useRef(true);
      const waitingRef = useRef(false);
      const [record, setRecord] = useState(null);
      const [loadError, setLoadError] = useState(null);
      const [actualType, setActualType] = useState('once');
      const [countStr, setCountStr] = useState('1');
      const [minutesStr, setMinutesStr] = useState('1');
      const [secondsStr, setSecondsStr] = useState('0');
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [warningOpen, setWarningOpen] = useState(false);
      const [permanentAcknowledged, setPermanentAcknowledged] = useState(false);
      const pendingPayloadRef = useRef(null);
      const cardRef = useRef(null);

      useEffect(() => {
        activeRef.current = true;
        let alive = true;
        Promise.resolve().then(() => loadRequest(approval.permissionRequestId)).then((value) => {
          if (!alive) return;
          setRecord(value);
          const request = value.request;
          setActualType(value.relation === 'downgrade' ? 'permanent' : request.grantType);
          setCountStr(request.grantType === 'count' ? String(request.count) : '1');
          setMinutesStr(request.grantType === 'time' ? String(request.minutes) : '1');
          setSecondsStr(request.grantType === 'time' ? String(request.seconds) : '0');
          requestAnimationFrame(() => { if (alive && cardRef.current !== null) cardRef.current.focus({ preventScroll: true }); });
        }, (reason) => { if (alive) setLoadError(errorText(reason)); });
        return () => { alive = false; activeRef.current = false; };
      }, [approval.permissionRequestId]);

      const submitDecision = async (payload) => {
        if (waitingRef.current) return;
        waitingRef.current = true;
        setBusy(true);
        setError(null);
        try {
          await decideRequest(approval.permissionRequestId, payload);
          setWarningOpen(false);
          await approval.answer(payload.approved ? 'allowed-once' : 'rejected');
        } catch (reason) {
          waitingRef.current = false;
          if (activeRef.current) {
            setBusy(false);
            setWarningOpen(false);
            setError(tt('req.decideFailed', { message: errorText(reason) }));
          }
        }
      };

      const approve = () => {
        if (record === null) return;
        if (record.relation === 'downgrade') { void submitDecision({ approved: true }); return; }
        setError(null);
        const payload = { approved: true, grantType: actualType };
        if (actualType === 'count') {
          if (!/^\d+$/.test(countStr) || Number(countStr) < 1 || Number(countStr) > MAX_COUNT) { setError(tt('req.invalidCount', { max: MAX_COUNT })); return; }
          payload.count = Number(countStr);
        } else if (actualType === 'time') {
          const m = minutesStr === '' ? NaN : Number(minutesStr);
          const s = secondsStr === '' ? NaN : Number(secondsStr);
          if (!Number.isInteger(m) || m < 0 || m > MAX_MINUTES || !Number.isInteger(s) || s < 0 || s > 59 || m * 60 + s < 1) { setError(tt('req.invalidTime', { max: MAX_MINUTES })); return; }
          payload.minutes = m;
          payload.seconds = s;
        }
        if (actualType === 'permanent' && record.relation === 'upgrade') {
          pendingPayloadRef.current = payload;
          setPermanentAcknowledged(false);
          setWarningOpen(true);
          return;
        }
        void submitDecision(payload);
      };

      if (loadError !== null) return h(Fragment, null, h('style', { 'data-permission-guard-style': 'true' }, CSS), h('div', { className: 'pg-approvalRoot' }, h('div', { className: 'pg-approvalCard' }, h('div', { className: 'pg-approvalStrip' }, h('span', { className: 'pg-approvalDot', 'aria-hidden': 'true' }), tt('req.waiting')), h('div', { className: 'pg-approvalBody' }, h('div', { className: 'pg-approvalError', role: 'alert' }, tt('req.loadFailed', { message: loadError }))))));
      if (record === null) return h(Fragment, null, h('style', { 'data-permission-guard-style': 'true' }, CSS), h('div', { className: 'pg-approvalRoot' }, h('div', { className: 'pg-approvalCard' }, h('div', { className: 'pg-approvalStrip' }, h('span', { className: 'pg-approvalDot', 'aria-hidden': 'true' }), tt('req.waiting')), h('div', { className: 'pg-approvalBody' }, h('div', { className: 'pg-loading' }, tt('req.loading'))))));

      const request = record.request;
      const targetMode = request.targetMode;
      const targetLabel = labelFor(targetMode, targetMode, tt);
      const currentLabel = labelFor(record.baseMode, record.baseMode, tt);
      const downgrade = record.relation === 'downgrade';
      const topUpKind = record.topUp === true ? record.topUpKind : null;
      const typeIds = topUpKind === 'count' ? ['count', 'permanent'] : topUpKind === 'time' ? ['time', 'permanent'] : ['once', 'count', 'time', 'permanent'];
      const onKeyDown = (event) => {
        if (event.defaultPrevented || busy || warningOpen) return;
        const target = event.target instanceof Element ? event.target : null;
        if (target === null || cardRef.current === null || !cardRef.current.contains(target)) return;
        if (event.key === 'Escape' && target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') === null) {
          event.preventDefault(); event.stopPropagation();
          void submitDecision({ approved: false });
        }
      };

      const typeButtons = h('div', { className: 'pg-reqTypes', role: 'radiogroup', 'aria-label': tt('req.actual') },
        typeIds.map((id) => h('button', {
          key: id, type: 'button', role: 'radio', 'aria-checked': actualType === id ? 'true' : 'false', className: 'pg-reqType',
          disabled: busy, onClick: () => { setActualType(id); setError(null); },
        }, tt('req.type.' + id))));
      const countField = actualType === 'count'
        ? h('div', { className: 'pg-reqFields' },
          h('label', { className: 'pg-reqField' }, tt('req.countLabel'),
            h('input', {
              className: 'pg-number', type: 'text', inputMode: 'numeric', pattern: '[0-9]*', value: countStr, disabled: busy, 'aria-label': tt('req.countLabel'),
              onChange: (event) => setCountStr(event.target.value.replace(/[^0-9]/g, '').slice(0, 7)),
            }), tt('req.countUnit')))
        : null;
      const timeFields = actualType === 'time'
        ? buildTimeFields(h, tt, {
          minutesStr, secondsStr, busy,
          onMinutesChange: (event) => setMinutesStr(event.target.value.replace(/[^0-9]/g, '').slice(0, 4)),
          onSecondsChange: (event) => setSecondsStr(event.target.value.replace(/[^0-9]/g, '').slice(0, 2)),
        })
        : null;
      const typeEditor = h(Fragment, null,
        h('div', { className: 'pg-reqRequested' }, tt(topUpKind === null ? 'req.requested' : 'req.requestedTopUp', { summary: typeSummary(request, tt) })),
        topUpKind === null ? null : h('p', { className: 'pg-reqHint' }, tt('req.topUpHint')),
        h('div', { className: 'pg-reqSection' },
          h('span', { className: 'pg-reqLabel' }, tt('req.actual')),
          typeButtons, countField, timeFields,
          h('p', { className: 'pg-reqHint' }, tt('req.hint.' + actualType))));
      const modes = h('div', { className: 'pg-approvalModes' },
        h('span', { className: 'pg-reqLabel' }, tt('req.target')),
        h('span', { className: 'pg-modeChip' }, tt('req.current', { name: currentLabel })),
        h('span', { className: 'pg-modeArrow', 'aria-hidden': 'true' }, '→'),
        h('span', { className: 'pg-modeChip pg-modeRequested' }, modeIcon(targetMode, false, 14), targetLabel));
      const body = h('div', { className: 'pg-approvalBody' },
        h('div', { className: 'pg-approvalHeadline' }, record.isSubagent ? tt('req.titleChild', { name: record.requesterName || record.ownerId }) : tt('req.title')),
        h('div', { className: 'pg-reqSection' },
          h('span', { className: 'pg-reqLabel' }, tt('req.reason')),
          h('p', { className: 'pg-reqReason' }, request.reason)),
        modes,
        downgrade ? h('p', { className: 'pg-reqHint' }, tt('req.hint.downgrade')) : typeEditor,
        error === null ? null : h('div', { className: 'pg-approvalError', role: 'alert' }, error));
      const actions = h('div', { className: 'pg-approvalActions' },
        h(Button, { variant: 'outline', className: 'pg-rejectBtn', disabled: busy, onClick: () => { void submitDecision({ approved: false }); } }, tt('req.reject')),
        h(Button, { variant: 'primary', disabled: busy, onClick: approve }, actualType === 'permanent' && !downgrade ? tt('req.approvePermanent') : tt('req.approve')));
      const card = h('div', { ref: cardRef, className: 'pg-approvalCard', tabIndex: -1, role: 'group', 'aria-label': tt('req.aria'), 'aria-busy': busy, onKeyDown },
        h('div', { className: 'pg-approvalStrip' }, h('span', { className: 'pg-approvalDot', 'data-busy': busy, 'aria-hidden': 'true' }), tt('req.waiting')),
        body, actions);
      const warning = warningOpen ? h(RiskConfirmation, {
        open: true,
        title: targetMode === FULL_ACCESS ? tt('confirm.title') : tt('req.perm.title', { name: targetLabel }),
        description: targetMode === FULL_ACCESS ? tt('confirm.description') : tt('req.perm.description', { name: targetLabel }),
        acknowledgeLabel: tt('req.perm.acknowledge'),
        cancelLabel: tt('confirm.cancel'), closeLabel: tt('confirm.close'),
        confirmLabel: targetMode === FULL_ACCESS ? tt('confirm.enable') : tt('req.perm.confirm'),
        acknowledged: permanentAcknowledged,
        disabled: busy,
        onAcknowledgedChange: setPermanentAcknowledged,
        onCancel: () => { setWarningOpen(false); setPermanentAcknowledged(false); },
        onConfirm: () => { const payload = pendingPayloadRef.current; if (payload !== null) void submitDecision(payload); },
      }) : null;
      return h(Fragment, null,
        h('style', { 'data-permission-guard-style': 'true' }, CSS),
        h('div', { className: 'pg-approvalRoot' }, card),
        warning);
    }

    function ApprovalPanel(props) {
      const approval = props.matched;
      const t = useMemo(() => makeT(props.t), [props.t]);
      if (typeof approval.permissionRequestId === 'string') {
        return h(PermissionRequestPanel, { approval, t, loadRequest: props.loadRequest, decideRequest: props.decideRequest });
      }
      return h(NormalApprovalPanel, { approval, t: props.t, resolveReason: props.resolveReason });
    }

    const inject = ['sessions', 'remote', 'remote.permissionPresets', 'uiSession', 'slots', 'locale', 'connection'];

    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'permission-guard: dictionaries');

      let temporaryUseMarks = [];
      let labelTemporaryUse = null;
      let marksFrame = null;
      const repaintTemporaryUses = () => {
        marksFrame = null;
        paintTemporaryUseMarks(temporaryUseMarks, labelTemporaryUse);
      };
      const updateTemporaryUseMarks = (uses, labelFor) => {
        temporaryUseMarks = Array.isArray(uses) ? uses : [];
        labelTemporaryUse = labelFor;
        repaintTemporaryUses();
      };
      ctx.effect(() => {
        if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {};
        const observer = new MutationObserver(() => {
          if (marksFrame !== null) return;
          marksFrame = requestAnimationFrame(() => { if (marksFrame !== null) repaintTemporaryUses(); });
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return () => {
          observer.disconnect();
          if (marksFrame !== null) { cancelAnimationFrame(marksFrame); marksFrame = null; }
          for (const row of document.querySelectorAll('[data-permission-guard-temp-use]')) {
            row.removeAttribute('data-permission-guard-temp-use');
            row.removeAttribute('data-permission-guard-temp-label');
          }
        };
      }, 'permission-guard: temporary-use transcript marks');

      const registerPendingApproval = ctx.uiSession.registerPendingInteraction(() => 0);
      const clientRequests = new Map();
      const finishedClientRequests = new Set();
      const presentClientRequest = (sessionId, summary) => {
        if (clientRequests.has(summary.id) || finishedClientRequests.has(summary.id)) return;
        const pending = new PendingApproval(sessionId, { toolName: 'permission_request', reason: REQUEST_PREFIX + summary.id });
        pending.permissionRequestId = summary.id;
        const entry = { pending, remove: null, sessionId };
        clientRequests.set(summary.id, entry);
        const release = () => {
          if (clientRequests.get(summary.id) === entry) finishedClientRequests.add(summary.id);
          clientRequests.delete(summary.id);
          try { if (typeof entry.remove === 'function') entry.remove(); } catch { /* already removed */ }
        };
        pending.result.then(release, release);
        try {
          entry.remove = registerPendingApproval(pending, async () => { pending.delegate(); });
        } catch {
          clientRequests.delete(summary.id);
          throw new Error('could not register permission request panel');
        }
      };
      const syncClientRequests = (sessionId, summaries) => {
        const live = new Set(summaries.map((summary) => summary.id));
        for (const record of summaries) presentClientRequest(sessionId, record);
        for (const [id, entry] of Array.from(clientRequests.entries())) {
          if (entry.sessionId === sessionId && !live.has(id)) entry.pending.delegate();
        }
      };

      // Shadowing rule (SlotCore.register): lower priority wins a single cell.
      // The shipped control is 0; a negative priority is required to replace it.
      ctx.slots.inject('conversation.input.permission', () => ctx.slots.register({
        name: 'conversation.input.permission',
        priority: -100,
        locale: NS,
        inject: (sessionId) => {
          const isLive = () => {
            if (sessionId === undefined) return false;
            try { return ctx.sessions?.binding?.(sessionId)?.session !== undefined; } catch { return false; }
          };
          return {
            isLive,
            loadCatalog: () => fetchCatalog(ctx),
            // DSH materializes only live sessions. An idle archived subagent is
            // read-only: do not poll or display UNKNOWN_SESSION transport errors.
            snapshot: () => isLive() ? callGuard(ctx, 'snapshot', { sessionId }) : Promise.resolve(null),
            manualSwitch: (preset) => callGuard(ctx, 'manualSwitch', { sessionId, preset }),
            revokeTemporary: () => isLive() ? callGuard(ctx, 'revokeTemporary', { sessionId }) : Promise.resolve(null),
            syncPendingRequests: (summaries) => syncClientRequests(sessionId, summaries),
            markSnapshotUses: (uses) => {
              if (sessionId === undefined) return;
              updateTemporaryUseMarks(uses.filter((use) => use.ownerId === sessionId), (use) => temporaryUseLabel(use, makeT(ctx.locale.bind(NS))));
            },
          };
        },
      }, PermissionControl));

      ctx.slots.inject('conversation.composer', () => ctx.slots.register({
        name: 'conversation.composer',
        priority: -100,
        locale: NS,
        select: ({ pendingInteraction }) => pendingInteraction instanceof PendingApproval ? pendingInteraction : null,
        inject: () => ({
          resolveReason: (reason) => ctx.locale.resolveText(reason),
          loadRequest: (requestId) => callGuard(ctx, 'getRequest', { requestId }),
          decideRequest: (requestId, payload) => callGuard(ctx, 'decide', { requestId, ...payload }),
        }),
      }, ApprovalPanel));

      ctx.remote.$on('approval/request', function (request, next) {
        return answerApproval(ctx, this, request, next, registerPendingApproval);
      });
    }

    return { inject, apply, __test: { buildTimeFields } };
  },
});
