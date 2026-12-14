# 门房 · Doorman

定时跑脚本，脚本给绿灯才叫 agent；也可以不要脚本，直接定时叫 agent，兼容 Paseo 内置 schedules。

大多数定时任务到点就唤醒一个 AI 会话，哪怕根本没有活。Doorman 把「便宜的问题」和「贵的动作」分开：脚本用一个很小的 JSON 回答「现在有没有活」，只有 `launch: true` 才起 agent。没活的运行只是一个短命进程。**agent** 模式的 job 完全不跑脚本，到点直接把固定 prompt 发给 agent。

## 工作方式

- 定时器跑在 daemon 里的插件进程中，和 Paseo 内置 schedules 同一套生命周期：30 秒 tick 一次，daemon 活着才跑。
- 每次到点先原子地推进 `nextRunAt`，再开始运行，所以两轮 tick 不会撞上同一次。
- job 定义放在插件 settings（host scope），同一个 daemon 的所有客户端共享。运行态放在
  `$PASEO_HOME/plugin-data/doorman/`：
  - `state.json` — 下次/上次运行时间、连续失败数、上次起的 agent。
  - `runs.jsonl` — 一行一次运行，最多保留最近 200 次（1 MB 轮转）。
- daemon 启动时，已过期的游标只补跑一次；停机时还在运行的那次记为 `failed`，原因写
  “Daemon restarted before the run completed”。

## 安装

这个仓库就是插件源。在 Paseo 里用 **Settings → Plugins → Install from source** 填
`github:kuicao55/Doorman`，或者用 CLI：

```sh
paseo plugin install github:kuicao55/Doorman
paseo plugin ls doorman
paseo plugin update doorman          # 拉新提交
```

开发时改为装本地目录，改完源码先 `npm run typecheck && npm test`，再
`paseo plugin reload doorman`：

```sh
paseo plugin install /path/to/Doorman
```

### 更新

界面顶部的 **Check update** 会在 daemon 主机上执行 `paseo plugin update doorman --check
--json`，把已安装版本和源里的最新提交对比。发现新版本时出现 **Update now**，点击后执行
`paseo plugin update doorman --yes`；daemon 会停掉插件、装载新版本，界面自动重连。终端里
也可以直接跑：

```sh
paseo plugin update doorman --check
paseo plugin update doorman
```

侧栏打开 Doorman 界面，或在 Command Center 里搜 “Doorman”。

### 任务到底跑在哪台机器？

插件装在**某一个 Paseo daemon** 里，job 就在那台 daemon 上跑，界面标题会显示当前 host。
要在 Mac mini 上跑，就在 mini 上单独安装一次，然后用 mini 的项目和 profile 建 job。如果
另一台机器打开 Paseo 后看到了 Doorman，说明那个 app 连的是已经装了插件的 host；job 不会
在“正在看界面的客户端”上执行。

## 界面

- **任务列表** — 名称、计划、下次运行、上次结果和一行原因。侧栏红点表示有 job 在失败，
  打开界面即清除。
- **任务详情** — 状态、最近 20 次运行（每次一根细条）、运行输出、脚本或 prompt、项目、
  agent、时间窗和超时。**Run now** 立即跑一次。
- **新建任务** — 名称、每次运行做什么、项目、脚本（可在 daemon 主机上浏览文件）、计划、
  agent。脚本有两种编辑方式：**Script file** 把选中的脚本路径留在 Script 里，Arguments 只
  填额外参数；`.py`、`.sh`、`.js`、`.rb` 会自动选解释器（可在选填的 Interpreter 里改）。
  **Command** 用来直接填任意可执行命令和参数。Advanced 里放环境变量、超时、时区和自定义
  provider/model。
- **Agent 选择器** — 搜索 Paseo 里保存的 profile，或任意已启用 provider 的模型，按
  provider 分组（Claude、Codex、Pi、Cursor……）。选模型会保存 `provider` + `model`；选
  profile 会复制完整的 profile 配置。列表里没有的，可以在 Advanced 里直接填
  `provider/model`。目标有三种：每轮新建、**managed agent**（按天/周/月复用，过期或上下文
  将满才换新）、固定一个已有 agent。任务还可以绑定一个 Paseo **Workspace**：此后这个任务
  新建或 managed 轮换出来的 agent 都只落在该 Workspace 里。之前保存的任务保持 **Auto**
  （Paseo 为每个新 agent 建 Workspace），不会被打扰；在任务里 Edit 即可指定 Workspace。

## 运行模式

每个 job 到点时做两件事之一：

- **跑脚本（闸门）** — 默认模式，由脚本决定要不要起 agent。
- **直接起 agent** — job 保存一段 prompt，到点直接发给 agent，中间没有进程。这和 Paseo
  内置 schedule 的形状一样：选项目、选 agent、定时发 prompt。

两种模式共用定时、时间窗、目标和运行历史。

## 脚本契约（闸门模式）

一条 job 就是一条命令加参数，**不经过 shell**。命令和 Doorman 的唯一接口是退出码加 stdout 上的一个 JSON：

```json
{
  "launch": true,
  "prompt": "要推给 agent 的内容",
  "title": "可选的 agent 标题",
  "reason": "给人看的一句话",
  "target": { "kind": "new", "provider": "pi", "cwd": "/abs/path" }
}
```

只有 `launch` 是必须的。prompt 可以来自脚本、job 里选填的 **Prompt**，或两边都有：Doorman 会先把 job 的 prompt 放前面，空一行，再接脚本的 prompt，总长度上限 8 KB。`reason` 可选；`title` 和 `target` 只覆盖这一轮的 job 默认值。

| 脚本情形                                             | 运行状态           | 起 agent？                    |
| ---------------------------------------------------- | ------------------ | ----------------------------- |
| 退出码非 0                                           | `failed`           | 否                            |
| 退出码 0，stdout 不是 JSON 或缺 `launch`             | `invalid_contract` | 否                            |
| `launch: false`                                      | `quiet`            | 否                            |
| `launch: true`，但脚本和 job 里都没有 prompt         | `invalid_contract` | 否                            |
| `launch: true`                                       | `launched`         | 起新 agent，或给已有 agent 排队 |
| `launch: true`，但起 agent 失败                       | `launch_failed`    | 否                            |

默认一律不起 agent。原始 stdout 永远不会被自动当成 prompt。

起 agent 失败后，**下一次**运行会给脚本环境加 `DOORMAN_LAST_LAUNCH_FAILED=1`。脚本如果在这之前就把那批数据删掉/标记已处理，必须检查这个变量，否则这批活就丢了。

Doorman 还会把 `DOORMAN_JOB_ID` 和 `DOORMAN_JOB_NAME` 传给脚本。

### 跑一下示例

```sh
rm -f /tmp/doorman-demo-trigger
python3 examples/gate.py /tmp/doorman-demo-trigger     # quiet
echo "总结一下最新 release notes" > /tmp/doorman-demo-trigger
python3 examples/gate.py /tmp/doorman-demo-trigger     # launch
```

建一条 job：命令 `python3`，参数 `examples/gate.py /tmp/doorman-demo-trigger`，点 **Run now**。触发文件不存在或为空 → `quiet`；有内容 → 起一个新 agent。在 job 环境里设 `DOORMAN_DEMO_FAIL=1` 可以看 `failed` 路径。

### 定时

- **Cron** — 5 段：分、时、日、月、周。每段支持 `*`、`a-b`、`*/n`、`a-b/n`、逗号列表、单个数字。不支持秒、名字（`jan`/`mon`）、无基数的 `n/step`、`L`/`#`/`W`。日与周两个字段都被限制时取**或**；只要有一个是 `*` 就取**与**。时区用 job 的 IANA 名（默认 daemon 本地），和 Paseo 一样逐分钟找下一个匹配点。
- **固定间隔** — `every` 若干毫秒。错过的间隔往后滚，不会一次补一堆。
- **每日时间窗** — 可选的本地时间范围（`"window": {"startMinute": 360, "endMinute": 1380}` 表示 06:00–23:00）。两端都算在内；起点晚于终点表示跨午夜。固定间隔的 job 每天从窗口开启时重新起算，cron 在窗口外的匹配点直接跳过。时间窗和 cron 用同一个 IANA 时区；`null` 表示全天运行。

### 占位符与迁移

`cwd` 和每个环境变量的值都会在运行时用 daemon 进程环境展开 `${VAR}`。所以同一份导出的 jobs JSON 可以跟着不同机器上的仓库路径走。**Export** 导出 JSON，**Import** 接受 `{"jobs": [...]}` 或裸数组。

### 任务绑定的 Workspace

job 有可选字段 `workspaceId` 和 `workspaceName`。设置 `workspaceId` 后，`new` 和 `managed`
目标改用 `paseo.workspaces.ref(id).agents.create(...)` 创建 agent，而不是
`paseo.agents.create(...)`，所以每轮运行和每次 managed 换新都留在同一个 Workspace 里。
绑定后 managed 轮换按 Workspace 判断是否需要换新，不再比较工作目录。如果之后删掉/归档了这个
Workspace，下次启动会记为 `launch_failed`，需要重新选一个 Workspace 或改回 Auto。
`workspaceId` 为 `null`（默认值，也是已有任务保留下来的状态）时行为不变：Paseo 为每个新
agent 建一个 Workspace。`agent` 目标不受影响。

### 目标

- `{ "kind": "new", "profileId": "<id>" }` — 用 Paseo 里保存的 agent profile 起新 agent。Doorman 复制 profile 的 provider、model、mode、thinking、options 和 system prompt，再填入 prompt（闸门模式用脚本给的，agent 模式用 `agentPrompt`）。profile 必须存在于这台 daemon；`profileName` 只用于显示，`cwd` 默认用 job 的工作目录。
- `{ "kind": "new", "provider": "pi" }` — 不用 profile，直接起新 agent。`provider` 可以写成 `provider/model`；只写 provider 时，Doorman 会向 daemon 要该 provider 的模型列表并取第一个，除非 job 指定了 `model`。agent 会带上 label `doorman/job=<job id>` 和 metadata `{ jobId, runId }`。
- `{ "kind": "managed", "provider": "pi", "maxAgeMs": 604800000, "rotateAtContextPercent": 90 }` — **managed agent**。每次启动前，Doorman 用 label `doorman/managed=1` 找到这个 job 最近创建的 agent，满足以下条件就复用它：未超过 `maxAgeMs`（`null` = 不限时间）、上一轮使用的上下文低于 `rotateAtContextPercent`（`null` = 不按上下文换）、provider/model 和工作目录仍与 job 一致。否则归档旧 agent，再建新的。新 agent 的标题是 `<Agent title 或 job 名称> · <周期>`，周期按寿命取日（`2026-12-13`）、ISO 周（`2026-W50`）、月（`2026-12`）或年；不限时间时用 `persistent`。它们还会带 label `doorman/job` 和 `doorman/period`。`archiveOnFinish` 对 managed agent 不生效——它必须活着才能被复用。
- `archiveOnFinish`（默认 `true`，仅 `new` 目标）— 和 Paseo 内置 schedule 一样：每轮运行有自己的 agent，第一轮结束（`turn_completed`、`turn_failed` 或 `turn_canceled`）后这个 agent 会被归档。所以反复运行不会越积越多。设为 `false` 可以保留每一轮的对话。
- `archivePrevious`（旧字段，默认 `false`）— 下一轮起新 agent 时归档上一轮那个。适合关掉 `archiveOnFinish`、但仍只想留最新一轮的情况。
- `{ "kind": "agent", "id": "<agent id>" }` — 给已有 agent 发一条。消息排在它当前轮之后（`activeTurnBehavior: "queue"`），绝不打断。这也是避免产生新对话的另一种方式：每轮都落在同一个 agent 里。

## 限额

- stdout / stderr 各最多 1 MB。
- prompt 超过 8 KB 截断，运行记录标 `prompt_truncated`。
- 默认超时 300,000 ms（可配，1 秒 – 1 小时）。
- 界面显示最近 20 次运行；历史保留 200 次。
- 通知：`launch_failed` 立即发；连续失败 3 次发一次。

## v1 的边界

- 这是一个本机的、无沙箱的命令执行器。不发布到 Paseo 插件目录，从 Git 源或本地 checkout 安装。
- job 和脚本路径都属于 daemon 主机：文件浏览器列的是那台机器的文件系统，agent profile 也读那台机器的 daemon 配置。
- 插件 server 只在 handler/hook 上下文里拿到 Paseo SDK 连接，定时运行用最近一次。daemon 在跑但完全没有 Paseo 客户端连着、也没有 agent 活动时，起 agent 可能报 `No Paseo connection yet`；打开一次 app 即可。quiet 和 failed 运行不需要连接。
- job settings 是 host scope：每台 daemon 各一份。跨机器用 Export/Import。
- managed agent 换新时归档的是旧 agent 会话。Auto 模式下 Paseo 为它创建的 Workspace 不会归档；
  任务绑定 Workspace 后，换新只是在同一个 Workspace 里更换 Agent Session。归档对话默认不显示，但历史仍可查询。

## 开发

```sh
npm install
npm run typecheck
npm test
```

测试覆盖 cron 子集（含两次 DST 切换）、日字段的或/与规则，以及契约解析与限额。