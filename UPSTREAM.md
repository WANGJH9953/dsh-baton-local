# 上游跟踪：dsh-baton → dsh-baton-local

本插件是 [JialaoLiu/dsh-baton](https://github.com/JialaoLiu/dsh-baton)（MIT）的本地改造版，当前基线：

| 项目 | 值 |
|---|---|
| 上游版本 | `0.7.1` |
| 上游 ref | `v0.7.1` |
| 上游 commit | `86e1ae9b1065fd916a028d492e776c8f7daa2eca` |
| 同步日期 | 2026-12-22 |

这不是自动跟随上游的插件：上游代码是以**快照 + 本地修改**的方式内置在 `lib/` 里的。但改造部分被有意限制在很窄的范围内，并且 `scripts/sync-upstream.mjs` 会用三方合并把新版本合并进来。

## 文件对应关系

| 本插件 | 上游文件 | 本地改动 |
|---|---|---|
| `lib/index.js` | `host/lib/index.js` | 去掉本地控制 socket、文件请求 RPC、`/dsh-baton/status` 和 MCP 自动注册（以及 `socketPath`/`claimSocket`/`probe`/`serverRoot`/`harnessDir`）；`requestIdFor` 改为 `dsh-relay.<token>.<uuid>`；`SENDER_RE` 放宽为 base64url；`publicRun` 不再暴露 `sender`；在 `methods` 定义后调用 `registerNativeTools(ctx, methods)`；hand-over 路由改到 `/dsh-baton-local/handover`、请求头 `x-dsh-baton-local: handover`；启动时直接启用 run store（不再等 socket）。 |
| `lib/client.js` | `host/lib/client.js` | 移除 MCP 注册状态/激活弹窗相关代码；`conversation.chat.user.before` 标签改为解码 `dsh-relay.<token>` 并显示来源对话标题；插件页设置改用新路由/请求头。 |
| `lib/core.mjs` | `src/core.mjs` | 仅把 `./harness.mjs` 导入改为 `./local-harness.mjs`。 |
| `lib/evidence.mjs` | `src/evidence.mjs` | 无改动。 |

完全属于本插件、上游没有对应物的文件（更新时不用动）：

- `lib/tools.js`：原生 DSH `dsh_*` 工具定义与注册。
- `lib/local-harness.mjs`：替代 `src/harness.mjs`，把 `hostCall()` 指向同进程的 `methods`。
- `lib/config.js`：`~/.dsh-baton-local` 与 `DSH_BATON_LOCAL_*` 设置。
- `cordis.patch.yml`、`package.json`、`locale/`、`icon.svg`、`README.md` 等。

## 上游发新版本后怎么更新

基线快照在 `upstream/base/`，最近合并的上游版本记录在 `upstream/meta.json`。

```bash
cd /path/to/dsh-baton-local
# 先干跑，看能否无冲突合并（需要网络访问 GitHub API）
node scripts/sync-upstream.mjs --ref v0.7.3 --dry-run

# 确认没问题后正式合并
node scripts/sync-upstream.mjs --ref v0.7.3
```

如果本地已有 dsh-baton 的 clone，也可以完全离线合并：

```bash
node scripts/sync-upstream.mjs --upstream-dir /path/to/dsh-baton --ref v0.7.3
```

脚本对每个上游文件执行：

```
git merge-file current  upstream/base/<file>  upstream-new/<file>
```

- 无冲突：更新 `lib/` 中的对应文件、`upstream/base/` 和 `upstream/meta.json`，并自动跑 `node --check`。
- 有冲突：**不会覆盖任何文件**，冲突结果写到 `lib/<file>.conflict`（含 `<<<<<<< / ======= / >>>>>>>` 标记），退出码 1。手工合并后覆盖原文件，并把新版上游文件同步进 `upstream/base/` 和 `upstream/meta.json`。

合并后需要人工确认的少数点：

1. `lib/core.mjs` 的两处导入必须保持 `./local-harness.mjs`（上游若改了导入行可能产生冲突）。
2. 上游若在 `host/lib/` 或 `src/` 新增了被 `index.js` / `core.mjs` 引用的辅助文件，需要按需复制到 `lib/` 并在 `local-harness.mjs` 里补上对应导出。
3. 上游若改了 `host/package.json` 的 `engines.dsh`、依赖或新增配置项，检查本插件 `package.json` 是否需要同步。
4. 上游若改了 `methods` 表之外的内部函数（本插件 `tools.js` 主要只依赖 `methods` 和 `core.api`，一般不受影响）；若新增/改动了方法或工具行为，`tools.js` 的描述可按需跟进。

## 验证清单

更新后按以下顺序确认：

```bash
for f in lib/*.js lib/*.mjs; do node --check "$f" || exit 1; done
```

然后在 Harness 里重载插件（插件页开关，或 `plugin_manager set_plugin include:dsh-baton-local enabled:true`），再做一次冒烟测试：

1. `dsh_list_models` / `dsh_list_workspaces` 能返回结果；
2. `dsh_send` 新建一个临时对话并 `dsh_wait`，确认返回 `final_text`、`evidence`；
3. 打开目标对话确认来源标签仍在；
4. 插件详情页的设置区域仍能加载。

## 可维护性说明

- 本插件对上游的改动是**替换通信层**（MCP/socket → 进程内调用）而非重写核心逻辑，因此上游对 `send`/`wait`/队列/目标/审批/证据等核心逻辑的改进，绝大多数能通过三方合并自动带入。
- 反之，上游如果大规模重构 `methods` 或 `sessionController` 调用方式，`lib/index.js` 的合并冲突会集中在本地改动处，按上面的冲突流程处理即可。
- 本目录已初始化为独立 git 仓库；每次同步前后可用 `git diff` / `git log` 审阅。
