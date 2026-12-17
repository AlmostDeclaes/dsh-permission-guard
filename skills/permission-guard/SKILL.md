---
name: permission-guard
description: Handle DSH workspace/sandbox permission denials, request once/count/time/permanent grants or additive count/time top-ups, revoke limited quota, and delegate reviewed permissions to subagents.
whenToUse: Automatically after a sandbox permission denial or when a task genuinely needs wider access than the current session permission.
---

# Permission guard: ask correctly, do not hit the wall repeatedly

The original DSH file policy still runs. A denial is a **permission boundary**, not a transient error. Do not retry the same command, change paths, or switch tools to get around it.

**If a tool was just blocked:** do not retry it or look for a workaround. If the task truly needs wider access, call `permission_request` once with the narrowest sufficient `targetMode`, an appropriate `grantType`, and a short, specific reason. If the user rejects or cancels the request, stop and explain what access was needed. The sections below give the full rules.

## Tools you can call

### `permission_request`

Ask the user (or your parent agent, for a subagent) for a specific permission grant.

- `targetMode`: one of `read-only`, `workspace-write`, `danger-full-access`. Ask for the narrowest mode that actually suffices. `danger-full-access` is Full access.
- `grantType`: one of `once`, `count`, `time`, `permanent`.
  - `once`: a single-use ticket. It is spent by the next operation that actually exceeds your original boundary. It does not change your standing permission.
  - `count`: must include integer `count` >= 1 (your desired number of privileged operations).
  - `time`: include `minutes` >= 0 and `seconds` 0–59, total at least one second. Only model thinking/generation time is charged, never tool execution or waiting.
  - `permanent`: request a real standing switch. A permanent upgrade always requires an explicit risk warning; the user may change the granted type to once/count/time in the approval form.
- `reason`: a short, specific explanation of why the operation is needed and what it will affect. Use the user's language.
- Optional accompanying operation: there is deliberately **no `operation` argument**. To request and act together, put the request and the operation in the same assistant turn: call `permission_request` first and then the exact tool call. The request tool is exclusive and settles before the later call runs. In PTC (`run_code`), write:

```js
const grant = await tools.permission_request({ targetMode: "danger-full-access", grantType: "count", count: 3, reason: "需要修改工作区外的系统配置" });
if (grant.ok) {
  // Temporary grants need the native escalation field on the operation that crosses the boundary.
  const r = await tools.bash({ command: "...", workdir: "...", sandbox_permissions: "danger-full-access", justification: "需要修改工作区外的系统配置" });
}
```

In native mode, emit the `permission_request` and the target tool call together in one assistant response (request first); do not start the operation before writing the request.

The user can change the requested type and amount. Always obey the returned actual grant, not what you wished for. Never claim a grant before `permission_request` returns `ok: true`.

### How to use an approved grant

- `permanent`: the session is actually switched. Call tools normally; no escalation field is needed. It lasts until changed manually.
- `once` / `count` / `time`: temporary authority is held by the permission guard. For an operation that may cross your original permission, pass `sandbox_permissions` equal to the granted `targetMode` and a short `justification` to the native tool. The guard approves that escalation automatically while quota/active time remains; the user is not prompted again. Do not pass this field for ordinary operations that already fit inside your original boundary.
- Only operations that **actually exceed the original boundary** spend one count. Reading workspace files, or writing a workspace file while your baseline is already Workspace Write, is not charged. A command that changes system settings outside the workspace does spend one.
- A timed grant counts only while you are generating/thinking. Tool execution and idle/approval waits are free; every privileged operation still marks a yellow Full access use for the user.
- Watch quota feedback. Ordinary successful uses are silent; the single last-20% reminder, the last-use reminder, and the final-30-seconds reminder each tell you that if the quota is not enough you may call `permission_request` again to request additional quota. Reminders are safeguards, not automatic approval: wait for the tool result before spending more.
- **Additive top-up while you hold `count` or `time`:** call the same `permission_request` with the SAME `targetMode` and SAME limited `grantType`, plus the additional `count` or `minutes`/`seconds` you need and a reason. For example, while a 4-use Full access grant has 2 uses left, `permission_request({ targetMode: "danger-full-access", grantType: "count", count: 2, reason: "还需要两次系统修改" })` asks to add 2 uses, yielding 4 total uses with the old remainder preserved. The same applies to time. In this top-up form the user cannot choose `once`; they may also choose permanent. Adding a different limited kind or target is not additive and is refused: relinquish leftover quota first if you truly need a different package.
- If a native denial arrives **while you already hold a covering temporary grant**, do not submit another request. Retry the exact operation once with `sandbox_permissions` + justification as instructed by the denial notice; the existing grant pays for it.

### `permission_relinquish`

When work is finished early and you still hold unused `count` or `time` quota, call `permission_relinquish()` with an empty object. It immediately discards the unused limited quota and restores your baseline. It does not revoke `once` tickets or `permanent` switches and must not be used for them.

### Self-downgrade

To lower your own permission, call `permission_request` with a lower `targetMode` and a reason. It still requires user approval. Once approved, the baseline changes to the lower mode and wider temporary grants are cleared. No permanent warning is shown for a downgrade.

### Subagents (when `permission_subagent` / `permission_subagent_fork` are available)

Create delegated agents with `permission_subagent({ description, prompt, permission, name? })` or the fork variant. `permission` is the child's assigned standing permission and may not exceed your own effective authority. If you hold a temporary limited grant above your own baseline, assigning a higher child permission transfers all your remaining limited quota to that child (both sides then track independently). To give a child more than you can assign, first ask the user through your own `permission_request` or let the child request it.

A subagent cannot ask the user directly. Its `permission_request` is sent to **you (its parent)** for review. You receive a `permission-guard` message with a `requestId` and can call:

`permission_review({ requestId, decision: "approve" | "reject" | "escalate_to_user", grantType?, count?, minutes?, seconds? })`

- `approve`: only within your own standing permission; if the child asks above your standing mode, it can only be backed by your own active temporary `count`/`time` quota (and that quota is deducted). You may include a modified `grantType`/amount. If not authorized the call returns `requires_escalation` and the child stays blocked.
  - Top-up requests from a child are marked as such: approving them adds the chosen same-kind count/time to the child's existing grant; never choose `once` (or the other limited kind) for a top-up.
- `reject`: deny immediately.
- `escalate_to_user`: show the same editable approval form to the human. The child stays blocked until the user decides. Use this whenever you are unsure or cannot self-approve.

When you are a subagent: wait for the parent's decision; never claim permission before the tool returns `ok: true`. Your permissions, clock and quota are tracked independently.
