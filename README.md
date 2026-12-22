# dsh-baton-local

English · 中文

Hand a task from one DeepSeek Harness conversation to another — all inside the same Harness window. There is no external CLI, no MCP server and no local socket: the plugin registers native `dsh_*` tools that the model in any conversation can call.

- **New conversation in the sidebar:** `dsh_send` creates (or continues) a normal Harness conversation, with its own model, reasoning effort, workspace/cwd, preset and live UI. Without `session_id`, a task for a folder this conversation already used an idle session for continues that session (`continued_session` in the result; pass `new_session: true` for an unrelated task); a busy session is never reused. You can watch it, type into it, or stop it there.
- **Message shows where it came from:** the instruction injected into the target conversation is labelled `Sent from "…" (another conversation)` above the user message.
- **Model, effort and workspace per send:** `model`, `reasoning_effort`, `cwd`, `workspace_id`, `session_id`, `mode` (`followup`/`steer`), `team`, `/goal`, `checks` — the same parameters as dsh-baton.
- **Result comes back with evidence:** `dsh_wait` returns the final reply, the files created/changed/deleted and the output of the check commands you passed, plus the same hints for handling questions, failures and goals.
- **Same workflow tools:** list workspaces/sessions/models, read a session, status, wait (one run, several runs, or follow a goal), answer a run's question, cancel, rename, update a queued message, list runs, act on an action card.

## Install from source

```bash
git clone https://github.com/WANGJH9953/dsh-baton-local.git
```

In DeepSeek Harness open **Plugins → Add plugin**, paste the absolute path of the cloned `dsh-baton-local` folder, then **Install** and **Enable now**. It is a local directory bundle, so editing the files later takes effect after toggling the plugin or restarting Harness.

## Usage

1. Enable **dsh-baton local** in Plugins.
2. In any conversation (for example one running a GPT model), ask the model to hand the task to another conversation. It will call `dsh_send` and then `dsh_wait`. A minimal call looks like:

   ```json
   dsh_send { "message": "...self-contained task...", "workspace_id": "...", "model": "...", "reasoning_effort": "high" }
   ```

   `dsh_list_workspaces`, `dsh_list_sessions`, `dsh_list_models` are read-only helpers. `dsh_create_workspace` and other less used tools are reachable through `dsh_call`.
3. The target conversation appears in the sidebar. Its first user message carries the source conversation's title in the label. Later sends to the same folder reuse that conversation once it is idle (`new_session: true` forces a new one). When the run ends, the waiting call returns the state, final text and evidence.

## Plugin page

**Plugins → dsh-baton local** sets the defaults used by a new target conversation when `dsh_send` names no model/effort: default model, reasoning effort and whether approvals asked during a delegated run are allowed automatically or left to you in the Harness window. Settings live in `~/.dsh-baton-local/settings.json`.

## Updating from upstream

This plugin is a fork of dsh-baton pinned at v0.7.1. Upstream updates can be merged with a 3-way merge:

```bash
node scripts/sync-upstream.mjs --ref v0.7.3 --dry-run
node scripts/sync-upstream.mjs --ref v0.7.3
```

See [UPSTREAM.md](UPSTREAM.md) for the file mapping, local changes and the conflict checklist.

## Limitations

- Requires the Harness Web host (`sessionController`, `workspaceRegistry`, `tools`) — DeepSeek Harness 0.3.0-rc.4 or later, and the desktop/Web profile.
- The target conversation does not see the source conversation's history: send a self-contained task.
- A `dsh_wait` call blocks the source conversation's turn (up to 1 hour per call; call it again after `timed_out`). Press Stop in the source conversation to cancel the wait; the target keeps running.
- The label is shown on ordinary (non-steering) user messages. Steering messages are delivered but not labelled.
- Adapted from [dsh-baton](https://github.com/JialaoLiu/dsh-baton) (MIT). It coexists with `dsh-baton-host`, but does not need it.

## 中文

- 在当前对话里用原生 `dsh_*` 工具，把任务交给 DeepSeek Harness 的另一个对话；不需要 Codex/Claude Code、MCP 或本地 socket。
- 新对话出现在侧边栏，带自己的模型、推理强度、工作区和实时界面，可以直接观看或插手；同一来源对话对同一文件夹再次发送任务时，会自动续用该文件夹里上次使用且空闲的对话（`new_session: true` 可强制新开，忙的对话不会复用）。
- 目标对话收到的指令上方显示来源标签“来自对话「…」”；`dsh_wait` 返回最终回复、改动文件、检查命令结果，以及与原插件一致的后续操作提示。
- 支持按次指定 `model`、`reasoning_effort`、`cwd`、`workspace_id`、`session_id`、`mode`、`team`、`/goal`、`checks`。
- 插件页可设置新对话默认模型、推理强度及委派运行的审批策略；配置保存在 `~/.dsh-baton-local/settings.json`。
