# 变更日志

> **本文件记录 Haruyuki 自己的版本变化**，从分家后的第一个自有版本号开始，**并保留分家前的 `-better` 谱系**（见文末）。
> 格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。
>
> **来源**：各版本条目由 `git log` 的 conventional commits 回溯整理（`feat` → 新增、`fix` → 修复、`perf` → 性能、`refactor`/`chore` → 变更、`docs` → 文档）。
> 分家前的条目只记 **fork 自己的改动**；上游 `letta-code` 的历史不在此重复。
> **版本号谱系说明**：本 fork 早期使用 `0.35.0-better` … `0.36.2-better` 命名；分家后**重起为 `0.1.0`**（见 `0.1.0` 条目）。
> 因此语义化排序上 `0.36.x-better` 早于 `0.1.0`，这是**刻意的重编号**，不是版本回退。

## [0.7.0] - 2026-12-07

> 0.7.0 是 **上下游同步版本**：把下游桌面协议（P-02…P-09 与 N-01）和上游
> `letta-code` `v0.34.2`→`0.34.56` 里决定回填的能力一次装完，同时收一封**安全批**与
> **稳定性批**。**不发布 0.6.1**——安全项随本版发出。渠道组（U-15）本版裁掉；
> Cursor worker 单列 0.7.1。`@earendil-works/pi-ai` 跨大版本升到 **1.5.2**，
> 模型目录与 provider 适配面按新版本重建。
>
> 同版补齐 **app-server 协议族扩容**（hooks、MCP 服务器、memfs 维护、记忆远端、召回构建、
> workflow 运行列表、话题索引、向量空间重置、梦游预算与清理），并把定时运行的档位锁与
> mod 命令回执并入本版。

### 新增

- **下游协议（app-server v2）**
  - `context_pending {agent_id, conversation_id, full?}`：返回已登记未应用的冻结前缀差异
    （9 个顶层字段；`has_pending` 与「未知」分开；`full_diff` 上限 256 KiB）。
  - `UpdateModelResponseMessage.pending`：模型/模型设置切换的待生效状态（`applied`/`live`/`changed`）；
    工具集半边不做（`update_toolset` 今天不读 pending）。
  - `device_status.permission_rules[]`：只读权限规则投影，标明 `session` 与持久作用域；
    磁盘规则 5 秒 TTL、session 规则实时。
  - `usage_aggregate` 增可选 `buckets[{tsHour} & totals]`：按本地时区的小时桶；桶不连续，
    无记录的小时不补空桶。
  - `topic_list` / `topic_mark`：列出话题块与锚点、按锚写话题标记；hidden 会话可读不可写，
    未知会话回 `not_found` 且不建目录；同锚可重复标记，`createdBy: "user"`。
  - `launch_subagent` 支持 `context_mode`（`inherited-history` / `inherited-context`）。
- **`--ws-url-file <绝对路径>`**：ws 监听地址写入文件（临时文件 + rename），内容
  `{url, controlUrl, pid, started}`，三条退出路径都清理；只接受绝对路径。
- **安全批（U-01…U-07）**
  - 文件路径参数统一做 `~` / `$VAR` / `${VAR}` 展开（Read/Write/Edit/Glob/Grep/LS/ViewImage/ReadLSP
    与 `additionalDirectories` 同一规则）；展开后越出允许目录的 `~` 必须询问。
  - 文件路径越界判定抽成 `path-boundary`，checker 与 analyzer 共用；shell 允许根同源。
  - `env VAR=x cmd` 不再被当成只读命令。
  - vault 密钥值并入工具返回的脱敏集合；发送给模型的用户消息同样清洗。
  - `pgrep`/`ps` 的自我匹配不再把自己的命令行算作匹配（linux-only 门禁）。
  - 工具必填参数区分「显式 null」与「缺参」；支持 `type` 数组、`anyOf`/`oneOf`、`enum`/`const`。
- **用量台账补齐**：app-server 与 headless 的交互回合、审批恢复/取消/错误终态都写一行
  （cron 由 cron-host 单写，不再双记）；恢复轮用量并入同一行。
- **上游 M3 能力同步（2026-11-14）**
  - **子代理**：子代理自动继承父级的 MCP 服务器；子代理能看到父代理记忆目录的只读指针；
    深度 2 起不允许继续派生子代理；子代理内的 `Task`/Agent 调用改为前台阻塞并直接返回报告；
    `general-purpose` 可获得一层派生能力与 `SendAgentMessage`；`Task` 新增 `context_mode`
    （`inherited-history` / `inherited-context`），`/btw` 改为只复制当前 context。
  - **Agent 间留言**：新增 `SendAgentMessage`——目标在同进程运行时入队，否则写进目标待办队列，
    在它下一轮开头以提醒显示；限 50 条/2000 字符，带 hop 与幂等保护，不写入记忆或转录。
  - **子任务事件日志**：`Task` 的外部 coding worker（Claude Code / Codex / OpenCode）工具调用与
    文本进入 `<output>.jsonl` sidecar（seq、脱敏、256 MiB 上限、base64 省略），Task 结果头显示
    `events_file=`。
  - **OpenCode worker**：`subagent_type: "opencode"`——本机私有 loopback 服务（随机口令）、
    会话 turn/steer/stop，`opencode_<session>` 可 follow-up。
  - **CodeMode**：新增 `code` 工具，在一段纯 JavaScript 里通过 `tools.call/list/describe`
    调用本 turn 可见的内置工具；审批类工具在脚本内一律失败（请直接调用）。
  - **Workflow**：新增 `maxCostUsd` 预算（按 SDK 上报 USD 估算，超限中止并中断 in-flight）与
    `tools` 白名单（脚本内工具），运行结果回执带 `total_cost_usd`/`unpriced`。
  - **Monitor 脚本源**：`Monitor` 支持 `source: "script"`——一段长驻脚本，用 `emit()` 发事件、
    `await sleep(ms)` 轮询，脚本结束/超时结束监视；输出走脱敏与 30k 截断。
  - **协议/CLI**：`write_file` 支持 `encoding: "base64"` / `append` / `move_to` 与
    `write_file_base64` 能力广告；`agents create --body <file|->` 接受完整创建 body；
    Bash/`exec_command`/Monitor 的 shell 命令可读取 per-agent 变量（与 secret 同名时 secret 优先）；
    提交示例支持 `BASH_COMMIT_TRAILER`。
  - **召回**：父会话与可见 fork 的同一消息只召回/注入一次，优先当前会话副本。
- **工具执行意图落盘**：每个已批准工具在**副作用之前**写一行开始记录（`listener-state/pending-tool-calls.jsonl`），
  返回/异常/中断后写结果。重启恢复据此三分流：已完成 → 直接回放结果不重执行；已开始未完成 → 默认拒绝并
  附拒绝原因；从未开始 → 走正常审批。坏行/不可读一律按「已开始」保守拒绝；**账本不存在**（旧版本升级或
  文件被删）同样整批拒绝，避免把旧版本可能已执行过的副作用再执行一次；恢复轮自身执行也会写意图与结果。
- **已确认输入落盘**：ack 之前把入站消息写进 `listener-state/input-disposition.json`（临时文件 + fsync +
  原子 rename，跨进程文件锁）。进程在 ack 后崩溃时，下次启动经 hidden 门与会话存在性检查后回放入队；
  TUI/headless/cron 与 **app-server attach** 两条启动路径都回放，且回放保留整个入站信封
  （`noCoalesce`/`processOwnedTurn` 等）；容量/锁/写失败会以 `listener_state_capacity` /
  `listener_state_busy` / `listener_state_write_failed:<code>` 出现在 ack 的错误里，而不是只进日志。
- **本地低盘提醒**：本地运行同样在磁盘 ≥90% 或可用 <1 GiB 时收到 `LOW DISK SPACE` 提醒（每个低盘
  episode 一次，空间恢复后重新武装）。
- **agent-free 会话可被协议命名**：会话列表为 agent-free 行补 `execution_agent_id`
  （`agent-free:<会话 id>`），`agent_id` 公开值仍为 null。`context_pending`/`topic_list` 据此校验
  客户端给的 agent：等于执行 agent 才放行，异名回稳定的 not-found。
- **app-server 协议族扩容**
  - `hooks_config_get` / `hooks_config_set`：按 `scope`（`user` / `project` /
    `project-local`）读写 hooks 层；请求只给 scope 不给路径，避免把写入指向别的目录。
  - `mcp_servers_get` / `mcp_servers_set`：读、替换单个 agent 的本地 MCP 服务器列表，
    校验、持久化与读回都在引擎侧；`env` / `headers` 按存储原样返回（与 `secret_list` 同口径）。
  - `disable_memfs` / `sync_memfs` / `reset_memfs`：关闭只翻 per-agent 设置（文件与 git 历史留盘，
    回执列出因此拒绝的运行）；同步校验并（缺失时）创建本地仓库、报告位置，不联网；重置先备份
    并校验副本，再重建。
  - `memory_remote_set` / `memory_remote_unset` / `memory_remote_status` / `memory_remote_push`：
    记忆仓库的可选额外 git remote，per-agent，输出统一脱敏。
  - `recall_build` / `recall_now`：后台重建召回索引，以及「这条查询会召回什么」的只读试跑
    （结构化结果，替代 TUI 的预格式化文本）。
  - `workflow_executions_list`：按会话列出仍在保留窗口内的 workflow 运行；`retention_ms`
    让客户端区分「从未运行」与「运行过但已过期」。
  - `topic_index`：agent 级的派生话题索引（`/topic list --all` 的线上形态），只读、不复述
    hidden 会话，并标出锚点是否已被压缩掉。
  - `embedding_space_reset`：按 `current` / `model` / `all` 删除已存的向量空间；不带 `confirm`
    只做预览，带 `confirm` 时必须带 `expected_spaces`，集合在删除时重算、不一致整条拒绝且不删。
  - `dream_notes_clear`：一次原子清空梦游笔记队列（单次临时文件 + rename，不暴露半清状态）；
    `dream_run` 接受单次运行的 `budget`（token），与设置层同上限。
  - `cron_trigger` 回执带 `run_id`：客户端可据此跟随这次触发产生的运行；即使
    `success: false`，只要引擎写过运行记录也带 `run_id`。
- **`device_status.permission_mode_locked`**（可选布尔）：scoped 状态里始终出现，定时运行
  持有该会话档位期间为 `true`。锁窗口为「运行入队前 → 运行 `finally`」，两端各推一次
  `update_device_status`。
- **稳定拒绝标记 `error_code: "permission_mode_locked"`**：`change_device_state` 只拒
  `mode`（同一条命令里的 `cwd` 照常生效），以 `loop_error.error_code` 作答；
  `runtime_start` 不整条失败，回 `success: true` + `mode_applied: false` +
  `permission_mode_locked: true` + `error_code`。请求里没有 `mode` 时三个字段都不出现。

### 变更

- **`@earendil-works/pi-ai` 升到 1.5.2**：按新版本 API 重写 plain JSON Schema 与 provider 注册
  （`azure` 取代 `azure-openai-responses`），模型目录默认值与测试夹具同步更新；三 provider 的实网
  payload 对比仍属用户侧 L2。
- **入站输入统一走队列**：所有带内容的入站载荷（WebSocket、app-server、HTTP）经同一条队列与同一个泵，
  ack 的 `disposition` 为 `queued`；此前空闲时直接开回合的路径已删除。
- **`max_turns` 在审批停顿时生效**：达到上限的待批工具被记为拒绝（随下一请求发出），turn 以 `max_steps`
  结束，不再无限续跑；headless 的审批恢复轮在答复完成后同样受预算约束。
- **`--listen` 失败可操作**：端口被占用/无权限时给出「停止占用进程或换 `--listen host:port`」的文案，
  错误保留 `code` 与原错误 `cause`；其它 listen 错误原样抛出。
- **OpenAI 兼容 `/v1/models` 每页最多 200 个 agent**（`agent_list` 不受影响）。
- **审批恢复读取后端失败不再当作「没有待批」**：失败会向上抛出，不会被静默当已解决；后停审批恢复的读
  失败终结该轮，而不是用空拒绝理由继续发送。
- **Node 运行下限**：`^22.23.4 || ^24.22.1 || ^26.12.1`（`.node-version` 固定 22.23.4）。
- 回合级权限档绑定不设条数上限：`bind` 在回合开始处同步取走、在 dispatch 的 `finally`
  释放，最多只有正在派发的批次在表中；超限清表会把定时回合**悄悄退回用户档位**。
- `FAIL_CLOSED_PERMISSION_TIER` 从 `src/cron/task-run.ts` 迁到依赖更少的
  `src/cron/cron-types.ts`（`task-run.ts` 原样再导出，调用方不变），让 listener 无需
  引入 task-run 的后端依赖。
- `permission-mode.ts` 里 `unattended` 的注释改为「由回合级 detached 状态承载，运行不再
  写存储状态」；`ConversationPermissionModeState` 的注释补充「无存条目的读取是会话默认档
  回退，不是保留的档位」。
- **规模基线按「接线例外」上调**（可选字段接线，行为在新模块）：`src/types/protocol_v2.ts`
  2742 → 2812（协议族 union 与 `DeviceStatus.permission_mode_locked?`）、
  `src/websocket/listener/protocol-inbound.ts` 2188 → 2232（family 守卫接入 OR-chain）、
  `src/websocket/listener/protocol-outbound.ts` 999 → 1001（scoped 状态投影），后者首次进入基线。

### 修复

- **审批竞态**：发送拒绝前重新读取待批集合，只拒绝仍待批的调用；另一客户端已解决的调用不再触发误报，
  发送阶段的「已解决」拒绝也不再被当作错误。
- **输入账本只消费一次**：清单条目在 `consumeQueuedTurn`（恢复/发送/审批续跑共用的出队点）退役，
  重启后不会把已消费的输入再跑一遍；两个账本的临时文件都在启动清扫范围内。
- **本地代理记录损坏**：0 字节或不可解析的 `agents/*.json` 被隔离为 `.corrupt` 并告警，不再让整个本地
  store 加载失败；损坏记录不会在下次加载时被重复扫描。
- **Windows 状态写入**：状态文件发布遇 `EPERM`/`EACCES`/`EBUSY` 时重试（10 次递增退避），删除了「rename
  失败就覆盖写」的降级；shell 候选检测改用 `lstat`，悬空符号链接按「存在但不可用」处理。
- **转录搜索内存**：搜索改为单次逐行流式聚合，不再整读两份大文件；上下文外图片在历史读取里替换为占位，
  不改变磁盘上的转录。读取预算受限的尾窗口不再把仍在上下文里的消息 id 当成已删除。
- **app-server 升级被拒时带 JSON 正文**：`unexpected-response` 错误包含状态码与 ≤2 KB 的响应体文案。
- **base64 `write_file` 路径约束**：`~/../x` 这类展开后越出 home 的目标被拒绝；`move_to` 发布走
  Windows 重试，避免共享冲突把已落盘的写入判失败。
- **长时间运行的资源边界**：前台 `Agent` 调用有 10 分钟墙钟上限；任务事件日志的状态表有 512 条 LRU；
  agent 留言 seam 记住 `clientMessageId` 并对 hidden 目标返回明确的拒绝态（不再降级到 notes 写路径）；
  脚本 Monitor 保留的 tool context 不会被 4096 淘汰指针删掉。
- **agent 变量不得覆盖保留环境名**：`PATH`/`LD_PRELOAD`/`NODE_OPTIONS`/harness 自身开关等被忽略，
  防止变量文件劫持子进程可执行文件解析或沙箱开关。
- **notes 队列原子重写**：删除「rename 失败就整文件覆盖」的降级，避免崩溃留下截断队列。
- **为 app-server mod 命令提供请求回执**：执行结果带原 `request_id` 只回给发起连接；
  注入 prompt 的成功回执表示会话已接收该回合，后续结果仍通过消息流传递。客户端可从
  `app_server_info.capabilities.mod_command_receipts` 判断是否支持该回执。
- **定时运行的档位不再改写会话偏好**：`prompt` 任务的权限档改为**回合级**状态
  （`src/websocket/listener/scheduled-turn-permission.ts`），不再写
  `permissionModeByConversation`，也不再靠 compare-and-restore 归还。修掉三类静默丢失：
  档位等于会话默认档时回合结束的 prune 会**删掉**用户条目；档位不等于默认档时该档会被
  **写进** `remote-settings.json`；用户写入与运行档位相同时恢复会**覆盖**用户选择。
  回放、取消、完成都不再触碰用户偏好；权限规则仍只读。
- **已出队但运行被取消的定时项不回落到用户档位**：队列项被消费进批次、运行在回合开始前
  结束（取消/超时）时，该回合按 fail-closed 档 `standard` + `unattended` 执行，而不是
  继承用户偏好——没人看着，不能变得更宽，也不能弹审批。同一批里「有活的运行 + 有失主项」
  时按更严者取（`standard` 起），不会让 `unrestricted` 的运行把孤儿项带上宽档。
- **定时回合内的审批恢复不再读用户偏好**：`send.ts` 的发送前恢复与 `recovery.ts` 的
  审批恢复原本各自 `getOrCreateConversationPermissionModeStateRef` 取用户档位；现在都走
  `getTurnPermissionState`，即该回合真正在用的状态，所以恢复出的审批不会被当成交互式回合处理。
- **`runtime_start` 回执里的锁是决策时刻的快照**：此前决定档位后构造回执时又读了一次实时锁，
  若运行恰在 `wait_for_replay` 等 await 期间开始或结束，回执会自相矛盾；现在锁在决策处只取
  一次并随决定返回，`device_status` 仍是实时权威。
- **派发在 take 之后、回合 try 之前抛错时不再泄漏回合状态**：派发的 `finally` 按**属主
  （batchId）**只释放自己那一次激活，既盖住这个窗口，也不会误清更新的回合。
- **锁发布是原子的**：注册成功但状态推送抛错时回滚注册并重抛（运行不启动）；解锁推送失败
  也必须先清锁、且不掩盖运行自身错误。
- **`set_dream_settings` 的非法帧现在作答而不是丢弃**：守卫曾整包校验，`silenceMinutes: -1`
  或非法 `scope` 的帧根本到不了 `parseServerMessage` 的 OR-chain，客户端只能等超时；现在
  这类帧进入 family 处理器，按全有或全无的规则回一个带原因的失败。

### 已知限制

- **Cursor worker** 不在本版（0.7.1 单列，需先裁定是否引入 `@cursor/sdk`）；渠道组（U-15）本版裁掉。
- **pi-ai 1.5.2 的三 provider 实网 payload** 未由本仓验证，属用户 L2。
- **agent-free 会话**：旧 store 写出的行没有 `execution_agent_id`，仍可匿名读，但无法与具名 agent 配对；
  `context_pending` 的 `full_diff` 是同步 git 调用，大仓库下较慢。
- **`workflow` 脚本的同步死循环**没有超时（`while(true){}` 会占住线程），加超时需先做设计裁定。
- **`SendAgentMessage` 跨进程运行中不承诺**（只保证同进程队列与下一轮 notes）；外部 worker 目标不支持。
- **MSIX 真机验收**需先安装 PowerShell 7，登记为用户动作。
- **`recall_build` 没有取消线**：客户端停止等待即可，重复调用本来就会重新灌入；没有取消语义是刻意的。

## [0.6.0] - 2026-11-06

> 0.6.0 是 **性能自适应向量嵌入增强召回**：在既有的**同步词法召回**旁边加一条**语义召回臂**——
> 转录与记忆两个语料各自两路检索，按**加权 RRF** 融合；嵌入模型可以用内置的（首次按需下载、编码在独立
> 子进程里），也可以接你自己的 OpenAI 兼容 / Ollama 端点；索引在后台**增量**构建，查询期只做本地向量
> 比较，失败**静默回退词法**并给出一行可解释的原因。
> 同一版本新增只读检索工具 **RecallSearch**，并把 app-server 的 `embedding_*` 协议族**破坏性**改名到与
> CLI 一致。**向量臂默认关闭**，首次开启走四步向导；不开启时不会替你做任何嵌入或下载。

### 新增

- **两路召回（向量臂 + 词法臂）**：两臂并行、各自覆盖转录与记忆，按**加权 RRF**（`k=60`、默认等权
  `weight=0.5`、两臂候选等深 `50`）融合；同一父单元的两路命中合并而不是重复注入。向量命中以命中块为中心
  取 **300 字焦点 + 100 字邻居**（总长仍 ≤400 字），不再套用词法命中的「从头截 400 字」，长消息里指错
  位置的概率明显下降。词法臂与融合沿用 `ratio`（默认 0.35）的相对分数下限；向量候选另有一道 0.35 余弦
  安全阀，只拦「基本无关」的段落（bge 系相似度压缩在 0.6–1 之间，阈值再高会误杀真实命中）。
- **内置模型与外部端点二选一**：内置三款 ONNX 模型——`bge-small-zh-v1.5`（512 维，q8 权重 24,010,842 字节，
  默认）、`bge-m3`（1024 维，CLS 池化）、`Qwen3-Embedding-0.6B`（1024 维，实验 / 手选）；外部端点支持
  OpenAI 兼容 `/v1/embeddings` 与 Ollama 原生 `/api/embed`，写入时探测维度，只接受 `https://` 或回环
  `http://`。**运行时与权重都不进 npm 包**：首次使用按需下载运行时（`onnxruntime-node@1.31.1` 等，向导
  预计 ~115 MB）与模型文件（hf-mirror → Hugging Face → ModelScope 同一 LFS，断点续传、sha256 校验、
  支持手动导入）。内置模型 + 本机端点可全程离线。`bge-m3` 与 `Qwen3` 的清单尚未钉 sha256，下载时按体积
  校验并在向导里明确披露。
- **按机器自适应（校准）**：开启时做一次有界校准（≤5 秒、可跳过）：测单条查询延迟、批量吞吐、内存余量、
  GPU 可用性，据此选线程 / 量化 / GPU 角色并派生查询预算；测量结果**写回生效值**而不是只打印，没测到就
  如实记「未测量」。校准结果按硬件指纹缓存。**查询恒定 CPU**——batch=1 时 GPU 的固定开销远大于计算；
  GPU 只在建索引时用，且**只在 Windows 上试 DirectML**，初始化失败自动回 CPU 并记录原因。
- **后台增量构建**：默认只重嵌落后的部分（`build --full` 才全量）；进度、覆盖率、速率与 ETA 可见；
  checkpoint + lease 让它打断后续跑而不是从头再来；原生编码在独立子进程里跑（`embedding-worker.js`，
  原生库不加载进主进程）。`build --keep-after-exit` 让构建以 detached 子进程活过主进程（默认随宿主退出，
  checkpoint 保留）。取消是协作式的（≤1 批见效）；跨进程取消写空间目录里的 `.build.cancel` 哨兵，
  另一个进程会在下一个 unit 边界停下。
- **回合结束补齐 + 空闲自检**：每轮结束在后台补一次（5 分钟冷却，避免每轮都建）；冷却到期后再做一次
  stat 级自检，直到追平、关闭或失败为止（链上限 3 次，定时器不阻止进程退出）。TUI / headless / websocket
  三路径走同一入口，行为一致。
- **规模：int8 + 原生 IVF + 分片**：精度在 `connect` 里选——`float32`（默认）或 `int8`（只存码、不存
  float32 原件，512 维约 0.5 KB/块）。单分片超过 **20 万块或实测 p95 > 150 ms** 自动切 ANN（分片 IVF），
  int8 空间用**原生 int8 IVF**（只反量化抽样行训练质心，不反量化整库）。低于阈值走精确扫描；sidecar
  缺失 / 陈旧 / 量化不匹配时自动降级回精确扫描，不会误读字节。
- **空间、档案与生命周期**：空间 id 现在包含后端、端点指纹与 `max-chunks`——换端点或改切分不再静默复用
  旧索引（内置旧空间自动改名迁移；端点旧空间无法证明来源，首次构建会重新嵌入）；每个空间写 `profile.json`
  （模型 / 端点指纹 / 精度 / 切分参数 / pin，**不含密钥**）；`keepSpaces`（默认 2）只清理「未激活且未 pin」
  的旧空间；端点密钥按档案独立存放（`EMBEDDING_ENDPOINT_API_KEY.<profileId>`，读不到回退旧名），多档案
  不再互相覆盖。
- **命令面**：`/recall config` 收拢 10 个召回参数（`timeout` `dedup` `limit` `excerpt` `chars` `ratio`
  `diversity` `display` `weight` `depth`），裸命令在 TUI 打开选面、`config <key>` 打印、
  `config <key> <value>` 设置，子命令补全覆盖全部键（值仍为自由文本）。`/recall embedding connect` 是唯一
  的「添加 / 连接向量来源」入口：`1/4 Backend` → `2/4` 配置（GPU / 精度 / 模型或端点）→ `3/4 Calibration`
  → `4/4 Finish`，取消不写任何东西。`model` 是模型选择面（Enter 选择、`D` 两段确认删除、`P` pin/unpin；
  非 TUI 用 `--select/--delete/--pin/--unpin/--confirm/--json`）；`build [--full | --keep-after-exit |
  --cancel]`；`device [--test]` 只读显示或实测执行提供器与吞吐；`reset [--all | --model <id>] [--confirm]`
  **先预览后删除**，只删向量，转录、记忆与设置保留。
- **RecallSearch 工具（只读）**：agent 可以主动检索自己的索引，而不是等被动召回捎带。参数
  `query` / `scope`（`transcript` | `memory` | `both`，默认 both）/ `limit`（默认 5，上限 20）；命中带语料、
  精确坐标（会话 + 消息号，或记忆路径 + 行范围）、余弦分与正文。每次回答首行披露**索引截至时间、落后时长、
  精度与覆盖**（落后 ≥5 分钟时提示跑 `build`），过期索引要当成「当时知道什么」而不是当前状态。索引不可用
  时返回错误与修复命令，**绝不悄悄回退词法**——「没工作」不能伪装成「没命中」。只读、免审批、不读隐藏
  会话，当前会话包含在内。
- **TUI 与状态面**：product-status 与侧栏显示构建进度与向量臂状态；`/recall embedding status` 增加
  `Device:`（requested / initialized provider、降级原因、线程、warmup）、`Egress:`（查询是否出网）与
  `Ready:` 行，降级改报「最近一轮 + 连续次数」而不再只报生命周期累计；设置页与 `RecallOverlay` 覆盖全部
  10 个召回键，并新增 Build settings 子页（6 个构建键读写，非法值留在编辑器）。
- **app-server 协议**：`embedding_*` 命令族进协议（14 条，破坏性改名见下节），并补上 `AppServerClient`
  对应 helper；首次 `embedding_enable` 没启动构建时回传可选 `reason`，客户端能区分「已建好」与「模型缺失」。

### 变更（破坏性请先读）

- **协议改名（breaking，无别名）**：`embedding_configure` → `embedding_connect`（响应多 `space_id`）；
  `embedding_reset` → `embedding_profile_delete`（`scope` + `confirm`，预览 / 删除分离）；
  `embedding_calibrate` → `embedding_device_test`（只读测量，不再写设置）。新增
  `embedding_profiles_list` / `embedding_profile_select` / `embedding_profile_pin` / `embedding_config_get` /
  `embedding_config_set` / `embedding_device`；`embedding_status` / `enable` / `disable` / `build` / `cancel`
  保留名字并按新语义扩展字段。仍按旧名发送的客户端必须改。
- **CLI 旧动词全部删除（breaking，无别名）**：`/recall` 的顶层配置动词改走 `config`
  （`/recall timeout 500` → `/recall config timeout 500`，其余键同理）；`/recall embedding` 删除
  `setup`（→ `connect`）、`use` / `remove`（→ `model --select/--delete`）、`spaces`、`quant`、`backend`、
  `endpoint`、`cancel`（→ `build --cancel`）、`calibrate`（→ `device --test`），以及 embedding 下的
  `weight` / `depth` / `chunk*` / `max-chunks` / `threads` / `gpu` 旧拼写（分别归 `/recall config` 与
  `/recall embedding config`）。`reset` 保留（裸命令只预览）。精度不再有 `config precision`，只能经
  `connect` 选。脚本、别名与旧笔记里的写法需要改。
- **`ratio` 语义扩展**：一个 `ratio` 现在同时约束词法臂阈值与融合输出（此前融合阈值固定 0.35）。
- **GPU 值域收成 `auto | off`**：`index-only` 从命令行消失，旧设置值读入时按 `auto` 处理（两条路径本来
  就等价）；查询任何情况下都在 CPU。设置页下拉里仍残留 `index-only` 选项（读回会被规范化），属已知小缺口。
- **启动旗标真正生效**：`--recall-embedding*` 五个旗标在交互（TTY）路径以前被解析后静默忽略，现在会生效；
  脚本里带着它们启动 TUI 的行为会变。
- **索引空间变了**：`backend`、`max-chunks` 与端点指纹进入 space id，改这些键等于换空间（旧索引保留直到
  重建或清理）。
- **产物多一个 `embedding-worker.js`**：构建与发布包因此多一个产物；主包仍不内联模型与运行时。

### 修复

- **安全阀与融合口径**：0.35 余弦下限此前根本没传给搜索，现在真正生效；两臂候选深度统一（此前词法 12 /
  向量 50，RRF 按位置投票会结构性偏向向量）；每臂先按自己的分数排序再融合（此前记忆命中被排到全部转录
  命中之后）；「没命中」不再被记成 degraded。
- **注入预算**：向量邻居 clamp 到 100 字（短消息命中不再被上一条用户消息填满 400 字预算）；上下文内消息
  不再被向量臂重复注入。
- **构建与并发**：并发启动同一空间只放行一个（第二个明确回 `already_running`），不再开两个 runner 或两个
  detached 子进程；启动探测窗口里的 `cancel` 不再谎报「没在跑」，而是记意图并真的 aborted；构建锁在批之间
  续心跳；`embedding_cancel` 认 `build_id`，过期 id 不再取消无关构建。
- **编码正确性**：按 manifest 池化（`bge-m3` = CLS、`Qwen3` = last，此前恒 mean）；补 `token_type_ids`
  并按名解析 ONNX 输入；worker 的 stdout / stderr 独立解码，多字节 UTF-8 跨块不再破坏 JSON-Lines；
  分块响应头限制在 8 KiB；失败的 worker init 会被真正释放。
- **端点与密钥**：端点密钥按档案隔离（多档案不再互相覆盖）；调用方主动取消不再计入端点熔断；端点配置
  校验改用合并后的设置（先填端点再切 backend 的合法两步配置不再被拒）；表单改动会作废已通过的端点测试。
- **模型与数据**：模型导入失败不再遗留整份权重副本；提交后清理被取代的旧索引世代；空 int8 世代不再留下
  幻影 float32 文件；`keepSpaces` 此前只声明不执行，现在构建前真的清理。
- **状态面**：跳过的校准不再被画成 0 延迟；`Remaining: 0` 不再打印 ETA；`device --test` 打印实测吞吐
  （失败如实写 not measured）；会话数与记忆文件数分开统计。
- **发布完整性**：缺少 `embedding-worker.js` 的构建不再通过发布预检（否则装完才在 spawn 处 ENOENT）。

### 已知限制

- **默认关闭**，首次使用必须先 `connect`；**首次启用需要联网**下载运行时（向导预计 ~115 MB）与模型
  （`bge-small-zh-v1.5` 四个文件约 24.4 MB；`bge-m3` / `Qwen3` 更大），下完即可离线。
- **平台**：Windows 是唯一实机承诺（建索引可试 DirectML，查询恒 CPU）；**Linux / macOS 纯 CPU**；Linux
  CUDA 不在本版（需要 CUDA/cuDNN + CUDA 版 ONNX Runtime，npm 包不提供）；**Intel Mac 不支持**（运行时
  没有 `darwin-x64` 目标）；mac CoreML 未验证。
- **远程端点每轮会把查询文本发出去**（状态面 `Egress:` 明示，只警告不拦截）；本机端点仅限回环地址；
  没有独立的「禁网」开关。Node 发布包里端点密钥退回 0600 明文文件（Bun 下走系统密钥链），界面与状态会
  披露；密钥永不出现在状态或协议响应里。
- **索引是派生缓存**：不进 `haruyuki export` 快照（连同模型与运行时缓存一起排除），恢复后缺失需重建；
  删除会话 / agent 会级联删除对应向量；`reset` 只删向量。
- **`bge-m3` / `Qwen3-Embedding-0.6B` 的清单未钉 sha256**（体积校验 + 向导披露），属实验 / 手选；Qwen 另需
  ~2.09 GB 外部数据。
- **int8 原生 IVF 的真实效果待实测**：合成语料上 nprobe=nlist 与暴力码扫描逐条相等，真实大规模语料的
  recall@10 与 p95 仍需实机验证；**p95 是目标值，不是运行时强制预算**（状态面只报 p50/p90）。
- **设置只有全局一层**：向量召回的所有键都没有 project / agent 覆盖，per-agent 的只是磁盘上的空间目录。
- **websocket listener 退出时不取消同进程构建**（已登记、不修）；`--keep-after-exit` 之外的构建随宿主退出
  停止，但 checkpoint 保留。
- **RecallSearch 不走 ANN**：显式检索走精确扫描（足够快且不依赖 sidecar），与被动召回的 ANN 路径不同。

## [0.5.1] - 2026-11-02

> 0.5.1 是 **TUI 显示与操作优化 I**：把每天要看的显示面与每天要用的操作面补齐——
> 梦游状态可见、命令能补全到子命令与枚举、选择器能用鼠标、设置/用量/侧栏数字看得懂，
> 顶栏新增 `+` 两级总览面；同时修掉两个 Windows 上「看不见」的问题：无连接启动静默失败、
> cmd / Windows PowerShell 的字体被工具调用翻成点阵。

### 新增

- **梦游状态行（T-01）**：product-status 行合并显示 `reflecting` 与 `dreaming`，含当前 tier、
  运行时长与预算百分比；窄屏逐级降级；run 结束保留 30 秒完成态。
- **命令补全（T-02）**：斜杠命令补全覆盖二级子命令与三级/枚举参数；Tab 填词、Enter 在完整
  候选上直接执行、Esc 关层优先、点击候选＝填词；补全与执行共用一份结构化规格表。
- **选择器鼠标（T-03）**：overlay 列表 picker 支持 hover / 点击＝Enter / 滚轮，含自渲染的
  ModelReasoning；modal 打开时指针不穿透；键盘路径不变。
- **设置面板（T-04）**：补齐 settings-manager 三层缺口，并把其他模块的可调项以只读＋跳转
  列出；Enter 只预填命令不执行，窄屏页头显示完整命令。
- **Usage 明细（T-05）与侧栏（T-06）**：自动任务与 by model 拆 `in/hit/out` 定宽表；context
  三成分改 `sys+mem` 并加 `~` 估算；侧栏两列左对齐、百分比、命中率 2 位小数；窄屏 `f` 展开
  完整表。
- **`+` 总览面（T-10）**：顶栏第三个固定页，agent→会话两级；鼠标/键盘/滚轮/面包屑；
  New Session 等价 `/new`，New Agent 页内行内命名；会话预览懒加载、30 秒缓存、`r` 刷新；
  `/tabs` 里显示为 `Agents`。
- **`--no-provider` 空态启动（T-07）**：无 provider 时可不建 agent 启动，空态面连接 provider
  后自动建默认 agent 并进入会话；空态下发消息给一行连接提示。

### 修复

- **无连接首启静默失败（T-07）**：可在挂载前判定时走 stderr 纯文本＋非 0 退出（不进
  alternate screen）；挂载后的任何启动失败统一 `unmount()`→stderr→非 0 退出。
- **cmd / Windows PowerShell 字体保护（T-08）**：管道 spawn 的 pwsh/powershell/cmd 加
  `windowsHide`，child 退出后立即补修；守护不再因连续 2 次失败永久停，改退避重试并保留
  attach 失败原因。
- **Usage context 口径（T-05）**：messages 改为纯转录估算，三成分与总值同口径；旧台账不
  回溯，照原值并加 `~`。
- **多行列表与鼠标**：页行模型支持 2–3 行项与按项光标；修复 `↑ N more` 场景鼠标命中偏
  1 行、多行时 `End`/`PgDn` 不能滚的问题。
- **`+` 总览页的打开光标**：两级列表打开时落在第一个真实条目（最近使用的 agent / 会话），
  而不是固定首行的 `New Agent` / `New Session`，回车不会误建；列表为空时仍停在 New 行。
- **页行折行**：页行的标签列与 scope 列按**终端列宽**补齐（不再按 UTF-16 计数），中文标题
  的会话行在鼠标悬停时不再把时间列挤出边界而折行。

### 变更

- 可见文案统一英文；状态标签用动词 `reflecting` / `dreaming`；`system` 成分改名 `sys+mem`。
- 命令子命令数据收拢为单一事实源，配双向 drift 测试。
- T-09（think 提示词改写）已实施：议论式自然文章、去掉行内状态标记与置信度、引用改为转述＋指针、允许无产出；九段报告模板不变。

## [0.5.0] - 2026-10-31

> 0.5.0 是**梦游（dream）**的首个版本：agent 在闲置窗口里自己醒一次，按四个层级
> （`tidy` → `think` → `task` → `wander`）整理记忆、写运行报告；预算、权限、可触发条件
> 与层级全部可配，一次 run 落在一个**隐藏会话**里，事后可回看。
> 同一版本把 **app-server 协议一次性补齐**到 F-01–F-06 的完整面（梦游、用量、压缩多步、
> 调度全字段、反思设置），并收紧了**隐藏会话的只读边界**。

### 新增

- **梦游（F-06）**：四层级的自主记忆整理。一次 run 由调度信号触发（闲置窗口 + 静默 +
  记忆压力），在隐藏会话里按层级推进，预算按「压力 × 系数（默认 0.8）」计算并有单次上限
  （默认 100,000 tokens）；超出预算先请求一次自动批准，仍超则 `budget_exhausted` 收尾并
  留下 handoff。**显式配置是硬门**：没在 `/dream on`（或设置页）配置过就不跑。
- **梦游的权限与无人值守**：三档权限（`standard` / `acceptEdits`（默认）/ `unrestricted`）；
  无人值守下的审批请求一律拒绝（reason `unattended`），梦游不得静默提权。
- **梦游的工具与产出**：`MemoryCommit`（唯一记忆写入口，带 `acceptEdits` 门）、`SessionRead`
  （只读、拒隐藏）；运行报告固定写 `maintenance/dream-report.md` 并自建记忆索引；
  授权条目落在记忆根的 `authorization.md`（`scope` / `expires` / `source` / `quote`，坏条目
  整条忽略）。run 的 lease、baseline 与回滚保证崩溃后不写坏记忆。
- **调度接入**：`dream` 成为第三种任务类型（`prompt` / `command` / `dream`），由信号源评估、
  短命宿主执行，与既有调度共用任务级租约、补跑与自动暂停；`/dream on` 懒建 carrier 任务。
- **TUI 用户面**：`/dream status|run|on|off|config` 四个入口、设置页的梦游分组与首次配置
  向导（4 步）、隐藏会话在会话列表/详情里的浏览、侧栏与状态行的梦游摘要。
- **app-server 协议补齐（M5-A）**：新增 `dream_status` / `dream_run` /
  `get_dream_settings` / `set_dream_settings`；`usage_aggregate`（只读账本聚合，按 agent，
  可按 `run_id` / `session_id` / 时间窗收窄）；`compaction_prepare` / `compaction_commit` /
  `compaction_cancel`（多步压缩，桌面可展示选块表并自选切点）；`cron_*` 十条命令补齐 F-05
  全字段（任务类型、目标、权限、补跑、超时/等待）；`get/set_reflection_settings` 补
  `onCompaction` / `everyUserMessages` / `deleteSessionOnSuccess` / `timeoutMinutes`。
- **`AppServerClient` 全家族 helper**：cron 十条、dream 四条、compaction 三条、`usage_aggregate`，
  以及 `conversation_retrieve` / `conversation_messages_list`；每个命令都有客户端方法与
  请求/响应关联测试。

### 变更（破坏性请先读）

- **`execute_command "dream"` 语义变更（breaking）**：`dream` 现在只指梦游，不再是反思的
  别名。文本入口只接受 `status`（默认）与 `run`；`/dream on`、`/dream off`、
  `/dream config` 已迁到结构化的 `get_dream_settings` / `set_dream_settings`，文本入口会给
  明确用法错误。**反思走 `/reflect`（`reflect` / `reflection` 两个 wire id 不变）**。
  仍按旧语义发送 `dream` 的客户端必须改。
- **隐藏会话只读（breaking）**：`runtime_start` 拒绝 `hidden === true` 的会话；向隐藏会话的
  runtime 发 `input` 会在 ack 前被拒绝（`accepted:false` + 只读文案），直连与排队两条路径
  都兜底。以前能写隐藏会话的客户端会看到明确的拒绝。
- **`cron_add` / `cron_update` 的任务字段**：请求侧新字段名是 **`task_type`**
  （`type` 二义性太强，沿用 `background-process-protocol` 的口径）；响应侧 `CronTask.type`
  取值扩为 `prompt|command|dream`，并新增 `payload` / `target` / `permission` / `catch_up` /
  `timeout_minutes` / `wait_minutes` / `paused_reason` / `last_outcome_v2` /
  `last_run_reason_v2`。只发 `prompt` 的旧客户端行为不变（`prompt` 仍必填，command/dream 传空串）。
- **`CompactionTopicReport.applied` 变为可选**：`compaction_prepare` 尚未写回上下文，响应只带
  预览（块表/概览/用量）；`compaction_commit` 与旧的 `conversation_compact` 才带 `applied`。
  自己构造该类型的消费者需要处理缺省。
- **`conversation_compact` 语义不变**：仍是一次 prepare→默认 commit 的快捷路径（响应形状
  与旧版一致，`body.topic_block` 依旧被忽略）；要选切点请用
  `compaction_prepare`/`compaction_commit`（`block_index`）或 `execute_command compact <n>`。
- **`set_dream_settings.scope`**：梦游只有 **global** 与 **agent** 两层，没有 project 层；
  缺省写 global（与 TUI `/dream on`、设置页一致）。
- **隐藏会话的 run 记录**：梦游 run 的元数据写在会话 provenance 的 `dream` 字段上（只经
  `writeDreamRunMetadata` 一个写入口），不影响既有 `reflection` 记录。

### 修复

- **梦游启动时的 Windows 控制台闪窗**：梦游/委托 tick 宿主以 detached 方式启动，Windows
  上它没有可继承的控制台，运行期间执行的几十次 `git`（记忆 baseline、提交、校验钩子）每次
  都会新开一个可见控制台窗口。现在两个 detached 宿主与非交互子进程（git、fd/rg、npm/unzip、
  signal-cli/ffmpeg、剪贴板、LSP 探测等）统一带 `windowsHide`；交互式/pty/继承终端的路径
  保持原样。（Bun 1.3.14 与 Node 22.19 实机验证过 `detached` 子进程的行为。）
- **梦游的 idle/中断判定改为按「是否发送 LLM 请求」**：以前每次非 system 提交（包括
  `/status` 这类不发请求的命令）都会重置静默计时并打断正在运行的梦游；现在只有交互式用户
  回合真正派发模型请求才算活跃，长回合用 in-flight 标记持续抑制触发，dream/reflection/
  subagent/cron 等后台来源永不写标记。
- **侧栏计划任务的 Dream 行显示实时状态**：dream 是信号触发、没有 cron 下一跑时间，以前
  显示 `• Dream —`；现在显示 `running` / `ready` / 下一个空闲窗口时刻 / cooldown 时刻，
  梦游关闭或自动触发关闭时整行隐藏，不再出现 `—`。
- **梦游提示词按权限档如实描述**：删除写死的「没有 shell」，改为按 `standard` /
  `acceptEdits` / `unrestricted` 生成权威的权限说明（含 harness 仍会拒绝的 shell guard、
  只读档的 own-memory 放行说明与「拒绝即最终、不要绕过」），并在 `unrestricted` 下明确
  「默认只做记忆仓库内工作，只在确实需要且有授权时使用更高权限，不得滥用」。

### 已知限制

- **预算硬门在轮边界**：子进程拿不到逐次模型调用的 token 预算，父进程按轮累计 + result
  envelope 四桶兜底；因此「每次模型调用后立刻停」不承诺。
- **跨进程写会话没有受支持 API**：run 中途的 40%/80% 提醒只能在轮间传递；预算 100% 触顶时
  若没有下一轮，直接硬 abort 并把 handoff 写进报告，而不是打断正在进行的回合（需求 G-3 弱化）。
- **compaction 的 prepare 预览只在进程内存**：进程重启、重连落到别的进程，`commit` 会回
  `prepare_expired`，客户端需重新 prepare（不做持久化）。
- **`usage_aggregate` 只读**：读账本自身保留窗与本地小时粒度；`from`/`to` 按小时边界生效，
  没有写入/清理入口。
- **`dream_status` 的 live 数据**：`running` 的进度（spentTokens/budgetTokens/tier）来自
  parent 每轮写盘的隐藏会话 run 记录；记录还读不到时降级为 lease 的起点与 0/0/null（不伪造
  预算），而不是报错。
- **`device_status` 的梦游摘要**是 5 秒 TTL 的缓存值（enabled + 当前 running run id）；
  `set_dream_settings` 成功不主动推送设备状态，客户端以响应与下一次广播为准。
- **压缩的 pending 幂等**：同一会话再次 prepare 会作废旧预览（旧 id 立即失效，花费记为
  `cancelled`），`block_index` 非法时保留预览可重试。
- `/dream config` 只能打开设置页（无法直达梦游分组）；真实 provider 下的 L2 对话与 L3 终端
  实机验收留给用户。

## [0.4.5] - 2026-10-29

> 后台任务有了通用的信号入口：调度不再是「进程里一个 60 秒计时器」，而是
> **信号源 → 到期评估 → 任务级租约 → 宿主执行** 的四段式；长驻进程（TUI／listener）与
> OS 唤起的短命进程共用同一套核心，同一个到期时刻最多跑一次。
> 存储从 `crons.json` 升到 `schedules.json`（v2，带信号游标）；`/schedule` 把列表、详情、
> 运行记录、向导与开机自启收进一个 hub。

### 新增

- **常驻调度核心**：`signal.evaluate(now, cursor)` → occurrence 去重 → 任务级租约 → 派发 →
  失败分类（F1/F2/F3）→ 补跑 → 事件。每个 tick 最多启动 1 条，其余按到期顺序摊到后续 tick。
- **两种宿主**：长驻进程（TUI／`haruyuki server`）每 60 秒 tick；OS 定时器每分钟唤起短命进程跑
  `haruyuki schedule tick`（内部命令，帮助里不列）。长驻租约活着时长驻优先，短命宿主直接退出、
  不写运行记录；**调度器租约**决定谁跑，**任务级租约**（原子 `crons.lock` ＋ 陈旧锁 rename 抢占
  ＋ 派发前 token 复核）保证同一 occurrence 不会被两个宿主同时执行。进程被挂起超过租约 TTL
  （休眠、调试断点）时仍有双跑余量，所以这里只承诺“正常路径不双跑”，不承诺绝对至多一次。
- **`schedules.json`（version 2）**：新文件名 ＋ 版本号 ＋ `signal_state.cursor`；旧 `crons.json`
  首次读到即自动迁移（原子写，任一步失败原文件不动），迁移后改名 `crons.v1.json` 只读备份；
  读到更高版本**拒绝读写**，不会把新格式当空文件覆盖。
- **`/schedule` hub（九个子命令）**：`list [--all]`、`show`、`add`、`run`、`pause`、`resume`、
  `delete`、`logs`、`autostart on|off|status`。`add` 参数齐全时一步建好，缺参数进交互式向导；
  列表／详情／运行记录共用全屏面板；运行记录按 `runId` 分组。
- **任务类型两种**：`prompt`（发到新会话或指定会话）与 `command`（只允许 `compact`／`reflect`，
  复用既有的非 TUI 执行体）。等待上限、执行超时与用户取消都有终态。
- **权限三档（无人值守）**：`standard`（默认只读；`recall` 等安全子代理类型自动放行）／
  `acceptEdits`（可读写文件，shell 默认拒绝，显式 allow 规则仍可放行）／
  `unrestricted`（全部工具）。调度回合里任何审批请求一律拒绝，reason 标 `unattended`。
- **补跑与失败暂停**：`catch_up` 打开时错过的周期只补一次（带原定时间）；关闭时记 missed。
  连续 3 次 F1/F2 自动暂停（`paused(auto_failures)`），`resume` 清零。
- **任务级租约**：领取／心跳／释放；进程崩溃后租约 90 秒过期，**由下一次 tick** 记 F2、
  occurrence 视为已消费，不重跑（恢复发生在 tick 时，不是过期瞬间）。
- **账本按 runId 聚合**：触发时生成 `runId`，写进队列条目与本轮上下文；cron 回合终态写
  `source: "cron" | "command"` 与 `outcome`；`/usage` 的「Automated tasks」可按 runId 聚合，
  缺账显示 `—`。
- **`/session id`**：打印当前会话 id 与 agent id（调度目标需要会话 id 时用它；面板里的会话引用
  改为可区分的尾部 id，不再把 `local-conv-*` 全截成同一个前缀）。
- **开机自启**：`/schedule autostart on|off|status` 与新建向导最后一步注册 OS 条目
  （Windows `schtasks`、macOS launchd、Linux systemd-user／crontab）；OS 条目只指向稳定的
  launcher 脚本。Windows 的 launcher 是 `.vbs`，由 `wscript.exe` 运行（GUI 子系统、窗口隐藏），
  每分钟的心跳不再弹出 cmd 窗口；升级后旧 `.cmd` 条目会被 `status` 标为 stale，运行一次
  `/schedule autostart on` 即替换（`off` 会一并清理旧 launcher）。`status`/`off` 从机器上已安装的
  条目（unit 文件、enable 符号链接、crontab 行、plist／注册表）判定方式，不再只看
  `XDG_RUNTIME_DIR`，因此 SSH 下仍能识别并关闭桌面会话注册的 timer；macOS 注册改用
  `bootout` ＋ `bootstrap`，重写 plist 后立即生效。`HARUYUKI_HOME`／安装路径变化后 `status`
  会把旧条目标为 stale 并给出旧 launcher 路径，`on` 一次即刷新。删除最后一个任务**不**卸载自启，
  避免反复重建时反复写系统配置。
- **侧栏「计划任务」**：只读显示当前 agent 最近将跑的 3 条（名称、下次时间、状态）；空列表显示
  占位；只在列表变化时重绘（30s 低频 ＋ 事件刷新，遵守 TUI 闪烁纪律）。
- **启动汇总与运行通知**：启动时逐条汇总一次（已读标记，不重复），`/schedule logs` 可回看；
  任务结束按结果发通知。
- **`haruyuki cron` 扩展**：`add` 新增 `--type`／`--command`／`--visible`／`--hidden`／
  `--permission`／`--catch-up`／`--no-catch-up`／`--timeout`／`--wait`，与面板同源；
  `--command` 在创建时就按白名单校验（拼错不再等到每次派发才失败），`--wait 0` 与
  `/schedule add` 一致表示“目标忙时立即跳过”；`cron` 仍是唯一调度器，存储改读 `schedules.json`；
  当 store 损坏或来自更新版本时，子命令打印一行诊断而不是堆栈。
- **快照**：`export` 打包 `home/schedules.json`、排除 `home/crons.v1.json`；导出与导入都清空
  调度器租约与任务级租约，目标机不会继承来源机正在运行的领取。导出与清租约前都会校验 store
  版本，更新版本的 `schedules.json` 拒绝解析／改写／打包；只保留旧 `crons.json`、尚未迁移的机器
  导出时明确警告“任务未入包”并提示先迁移。导入前的备份把受管的旧 `crons.json` 一并纳入（旧包
  回滚可恢复原 store），恢复 v2 成功后把目标机残留的 live `crons.json` 改名为只读 v1 备份，
  避免降级后旧任务复活；导入恢复出任务但本机没有自启条目时，报告里明确提示重新注册
  `haruyuki schedule autostart on`。
- **反思补漏**：成功路径按既有「反思完成即删」设置删除隐藏 fork；反思子进程权限可透传任务
  权限档（默认不变，只给调度触发传值）。
- **`wake` 任务**：显式落库 `permission: unrestricted`／`catch_up: false`／`timeout_minutes: 30`，
  与迁移默认值一致；`wake` 仍受原有「最小区间 1 小时、每会话 20 条、固定 UTC」限制。

### 变更（破坏性请先读）

- **存储改名**：`~/.haruyuki/crons.json` → `~/.haruyuki/schedules.json`（v2）。旧文件自动迁移并
  改名 `crons.v1.json` 只读备份；旧版本读不到新文件，不会把新格式当空文件覆盖。
- **TUI 影子调度器退役**：默认关闭的实验 `tui_cron` 改为 no-op（实验定义与协议 id 保留），
  执行权收归核心；TUI 通过自己的 `schedule-host` 取得长驻租约。
- **审批默认拒绝**：调度回合里的审批请求不再弹出，直接拒绝（reason `unattended`）——这是权限
  三档可用的前提。
- **快照清单变化**：新包带 `schedules.json`、不带 `crons.v1.json`；旧包（只有 `crons.json`）
  导入后首次读取时才迁移。
- **自启条目**：只有显式开关或卸载会删除 OS 条目；删任务不会连带卸载。
- **界面文案统一为英文**：TUI 提示与状态行、`/schedule` 面板与向导、侧栏、启动汇总与运行通知、
  复制/切换等运行时可见文案全部改为英文（模型提示词与文档内容不在本次范围）。
- **启动汇总与向导回执**：启动汇总前留一个空行，并与逐条运行记录一起改为英文；`/schedule add`
  向导成功创建后退出不再误报“已取消”。
- **文档**：`docs/commands.zh-CN.md` 与随包 `haruyuki-guide` 的调度、快照章节同步改写；
  `scheduling-tasks` 技能按新面重写。

### 已知限制

- **任务只在宿主活着时执行**：没有打开 TUI／listener、也没注册自启时，任务只是记录。
- **本版不承诺禁删／禁网**：权限档只映射现有进程级权限模式；`reflect` 命令任务在只读档会因
  写不了记忆而失败。
- **每 tick 一条**：同一分钟到期多条会摊到后续 tick，面板显示还有 N 条待跑。
- **自启失败不阻塞创建**：注册失败返回结构化错误，向导内可重试或选择「否」继续；
  三平台之外不注册。
- **短命宿主的唤醒依赖 OS 定时器**：间隔与平台策略有关，最短约 1 分钟。

## [0.4.4] - 2026-10-28

> 压缩从「一句话概括完直接裁」变成「先算出概况与切点，你看过再落刀」。
> 摘要器跑在会话的**冻结前缀**上——system、工具集、模型与采样和上一回合逐字节相同，只多一条指令，
> 所以它既命中热缓存，又不会把前缀改坏。
> 预计算不写任何东西；取消与失败都是零写入。话题从此可查：`/topic list`、`/topic search`，
> 以及给模型用的只读工具 `TopicQuery`。

### 新增

- **`/compact` 预计算**：先在冻结前缀上跑一次摘要器，产出概况（四类受限节 + 叙述）、话题草稿、
  块表与切点建议，**不落盘**；确认后才写回「概况 + 刚裁的节」。
- **选点面**：每行标题 + 一行摘要（钉死一行，不换行）；`/compact <n>` 直接选第 n 块
  （编号就是 `/topic list` 那张表，命令解析那一刻锁定；摘要器随后补的边界不会移动这个数）；
  `preparing` 阶段显示已耗时，**Esc 取消**（abort → 零写入 → 账本记 `cancelled`）。
- **话题面板**：`/topic list`、`--context`、`--all` 现在打开**同一个全屏面板**的三个视图
  （`Tab`/`Shift+Tab` 切换、↑↓／PgUp·PgDn 滚动、`Enter` 展开一行、`q` 退出）；没有界面的通道
  仍打印同样的文本。每行固定一行，详情进 `Enter`，长列表不再把整张表压进滚动记录。
- **`/topic list`**：当前上下文的块表，编号就是 `/compact <n>` 的块号；行上的时间改成
  **`tagged at <标记写入时间>`**（还没标记的当前块写 `open since <首条消息时间>`）——不再拿
  「块首消息时间」冒充起点，压缩摘要的时间是折叠时刻，会让人把它读成排序错了。
- **`/topic list --context`**：本会话全部标记改按**上下文顺序**排列（话题在上下文里的位置），
  `#n` 仍是写入顺序（`/topic show` 认这个号）；两者可以不同，行下会写明。
- **`/topic list --all`**：本 agent 全部标记、最新在前；`Enter` 展开压缩时为该话题写下的节。
- **`/topic search <kw>`**：走派生索引检索标题与节，命中可展开；**搜索不写标记**。
- **话题索引**：`<storageDir>/agents/<agentId>.topics.json`，`tmp`+`rename` 原子写、按会话幂等重建、
  查询前按 `(mtime, size, 条数)` 自愈；删掉索引不丢信息。
- **`TopicQuery` 工具**（只读）：按关键词／天数／会话／条数查询，结果按 4000 字符预算截断并标注。
  与 `TopicMark` 同开同关——关掉话题标记时两个一起消失。行尾带 `topic_id`（身份，不是路径）。
  新增 `include: "sections" | "excerpt" | "full"`：默认仍是那张表；`excerpt` 追加每个命中话题的
  首尾几条消息；`full` 按 `topic_id` 打印一个话题的正文（≤8000 字符，超出显式说还有几条没显示）。
- **`/topic show <#n|标题子串> [--full] [--out <路径>]`**：把某个标记覆盖的那段对话打印回来。
  只留人与助手的正文——reasoning、工具调用、工具结果、注入的提醒/告警/任务通知都清洗掉，压缩摘要
  解包成摘要正文（不会吐 `system_alert` 原文），图片留 `[image]`。≤8k 字符直接全打；8k–30k 打头尾
  各 2k 并把全文落到 agent-tools 溢出目录；>30k 只打大纲；`--full` 抬到 30k；`--out` 直写你指定的文件。
  它与 `TopicQuery` **共用同一份投影**，所以同一话题同一档位两边逐字一致。
- **块表是合并，不是替换**：你自己 `/topic` 打的边界与摘要器找到的话题同权参与切分；一条摘要器
  话题横跨你的标记时按你的标记切成两块，而不是任意一边被丢掉。
- **账本**：新增 `source:"compaction"`，成功／失败／取消**都记**；`model` 取自本次压缩实际用的模型，
  `sessionId` 只写会话 id。
- **发前拦截**：上下文将满时的那次拦截也走同一套 `prepare → apply`（按比率），取消与失败都有明确文案，
  消息永远不丢。

### 变更（破坏性请先读）

- **桌面端 `conversation_compact`**：不带块号时**按比率压缩**（旧行为是报错并要求给块号）；
  响应**只加可选字段** `topic_report`（概况 + 块表），老客户端收到的字节不变。
  这条路径**没有选点面**（§5.12.2）：块表是给客户端看的，选点仍在终端里做。
- **headless `/compact`**：`-p "/compact"` 现在可用，init 事件上报 `"slash_commands":["compact"]`；
  远端会话不在本机压缩。
- **旧一步式裁切路径删除**：内部 `trimConversationToTopic` 及其摘要入口一并收掉，现在只有一条压缩链路；
  旧摘要提示词仅作**降级腿**保留（模型拒答或输出给不出结构时使用）。
- **摘要器失败三分**：拒答／模型不可用 → 旧一步式摘要兜底（压缩完成、收据注明）；
  格式类 → 重试一次，仍失败降为「整段一节」；认证／网络 → 中止、零写入。
  降级原因现在**说得出来**：收据与 `topic_report.degraded_kind` 区分「模型拒答」（结构化尝试从未被评判）
  与「结构化输出两次都不可用」。
- **收据的 token 数更诚实**：`context_tokens_after` 量的是真正落盘并被下一回合重新估算的那条打包摘要
  消息，不是裸摘要文本；失败或取消的那一次也会把**已经花掉的** tokens 记进账本，而不是记 0。

### 修复（发版前审计）

- **编号口径统一**：`/compact <n>` 与 `/topic list` 用同一张表——命令解析那一刻锁定 id，
  不再在摘要器跑完后按新表重解析（三条路径一致）。桌面端因此不再接受块号。
- **过期预览**：预计算期间上下文被改写（另一次压缩、回合自动压缩）时，落刀前拒绝并**零写入**，
  而不是把旧概况写回去覆盖新记录。
- **临时后端**：`configureEphemeralLocalBackend()` 下摘要器读错存储根、找不到冻结快照而报错的问题已修。
- **收尾不致命**：写入成功后的清 nudge／刷冻结前缀／刷索引失败，不再把已完成的压缩报成失败
  （也就不会连带跳过压缩后的反思与 tracker 重基）。
- **收据文案**：「没写成」的原因改成人话（「上下文在摘要期间变了，这份预览已整份丢弃」等），三条路径共用。
- **`/topics`**：保留可用，但不再出现在自动补全里（退役别名）。
- **压缩不撞车**：同一会话已有一次压缩在跑时，第二个 `/compact`（以及桌面端的 `conversation_compact`）
  立刻报「已有一次压缩在进行」，**不花钱、不写盘**；不会让后一次的旧预览覆盖前一次的写回。
- **`/topic show` 与 `/topic show` 这类只读形式**：agent 忙时也不排队（与 `/topic list`、`/topic search` 一致）。
- **导出包**：派生的话题索引不再进 F-02 快照，伪 agent id（`agent-1.topics`）随之消失。
- **`/compact help`**：说明「先展示话题与摘要，确认后才裁，取消则上下文原样」。

### 已知限制

- `preparing` 期间选点面接管键盘焦点，**这几十秒里不能继续输入**（Esc 退出即可输入）；
  这是为「Esc 一定能取消」做的取舍。
- 逐字节前缀只在本地桩 provider 上验过；Anthropic／OpenAI-Responses／Fable 形状的逐字节探针未跑。
- 索引并发无锁（原子写 + 幂等重建 + 查询自愈）：两个进程同时刷**不同会话**时，后写者可能丢掉另一次的
  合并结果，靠下次刷新或查询自愈收敛；索引整体删掉也不丢信息。

## [0.4.3] - 2026-10-26

> 反思换了骨架：从「转写文件 + 记忆 worktree + 合并」换成「当前会话的隐藏 fork + 子进程直接写记忆」。
> 反思拿到的 system prompt、工具清单和模型设置与主会话**逐字节相同**，只多一条任务消息；
> 它不再产生需要合并的分支，也不再和主会话抢工作区。
> 同时：触发改成两个独立开关、新增时限与超时收尾、完成即删，反思的花费进 `/usage`。

### 新增

- **隐藏 fork 式反思**：反思跑在当前会话的 `inherited-context` fork 上，只复制当前上下文窗口内的消息
  （含压缩摘要），system prompt／`client_tools`／model＋model settings 与父会话逐字节一致；
  子进程用 `--conv` 恢复该 fork，任务消息走 stdin 追加。前缀不重编译，也不改动父会话。
- **两个独立触发开关**：`reflectionOnCompaction`（默认 **开**）与 `reflectionEveryUserMessages`
  （默认 **0 = 关**，开启建议 25）；per-agent 可覆盖；三个设置层（global/project/local）都支持。
  旧键（`reflection*Trigger`／步数计数）一次性迁移，旧计数从 0 重新开始。
- **`reflectionTimeoutMinutes`**（默认 **3**，范围 **1–60**，全局＋per-agent）：到点先标记 `timeout`，
  宽限 10s 让当前工具步走完，仍在跑才中止（Windows 走 `taskkill /T /F`）。
  未提交的记忆改动备份为 `refs/letta-backup/reflection-timeout-<ts>` 与一份 patch，然后丢弃；
  已提交的内容永不回滚。
- **`reflectionDeleteSessionOnSuccess`**（默认 **开**）：成功（含 no-op）后删除该反思 fork；
  失败／超时保留，带状态与 run id。
- **运行期保护**：反思持记忆锁；主会话收到一条开始提醒、一条结束提醒；
  Edit／Write／ApplyPatch 写正在反思的记忆仓会被拒绝并给出文案（Read、仓库外、Bash 不拦）。
- **恢复**：启动时与每次触发前收割死进程留下的锁、abort 卡住的 rebase／merge、清理陈旧 `index.lock`，
  dirty 工作区先备份再修复，未完成的会话标注 `unfinished`。
- **用量账本扩展**：`source`／`outcome`／`runId`／`sessionId`／`parentSessionId` 五个可选字段；
  反思子进程在回合结束时自记（`source: "reflection"`），超时由父进程补一条**零 token** 的
  `outcome: "timeout"` 行；失败／取消也记。`/usage` 明细新增「Automated tasks」一节，按来源分组。
- **账单并发安全**：`appendUsageRecord` 与 `rewriteUsageLedger` 共用一把文件锁（等锁上限 60s，
  拿不到就丢弃并写 debug 日志）；顺手修了 prune 与并发 append 互相吃行的老问题。

### 变更（破坏性请先读）

- **`/reflect` 与 `/dream` 的参数收窄为 `[--instruction TEXT]`**：`--recent`、`--conversation`、`--auto`
  已删除并报错给出新用法；反思**只对当前会话**生效，不再跨会话、不再有选择器子代理。
- **Windows 自动反思去门**：全平台默认在压缩时触发，不再需要
  `HARUYUKI_ENABLE_WINDOWS_AUTO_REFLECTION=1`；已保存的旧开关项会被迁移忽略。
- **旧链路退役**：反思转写文件（payload）、记忆 worktree 与合并/冲突解决、explicit 集成子代理、
  multi/选择器反思全部删除，没有双写路径。`protocol_v2` 的 `merge`／`merge_instructions`
  仅作为桌面兼容 wire 字段保留，内部忽略。
- **计数升版**：`state.json` 计数从「完成步」改为「用户消息数」并升到 v4，旧值丢弃。
- **反思提示词换 v3**：人格、职责、登记/不登记、过滤器、放置与归档、技能六操作、提交格式与报告格式
  全部写在任务消息里（append 式）；未覆盖或冲突时**以核心提示词为准**（persona／系统提示词／技能／既有记忆）。
- 文档：`/memory config` 现在只管反思触发与时限；`docs/commands.zh-CN.md` 与随包 `haruyuki-guide`
  的反思、设置、记忆章节同步改写。

### 隐私契约变更

- 用量账本记录新增 `sessionId`／`parentSessionId`（只写 id，不写消息文本、路径与密钥）；
  文件位置、权限与 180 天保留期不变，本机账本因此可反查会话 id。

### 已知限制

- **Bash 不在硬拒绝范围内**（用户裁定）：反思运行期间主会话仍可用 shell 写记忆，并发写由 git 冲突兜底，
  这是记录在案的可接受损失。
- **超时会丢弃未提交的记忆改动**：先备份为 ref＋patch，但备份入口目前只给坐标（查看器与一键回滚未做）。
- 反思提示词未经真实模型长期验证：L2 实机验收（长对话压缩触发、超时、失败重试、`/usage` 成本）需要人工走一遍。

## [0.4.2] - 2026-10-26

> 一台机器的数据带走，另一台一条命令放回去：`haruyuki export` / `haruyuki import`。
> 包是快照而不是补丁——导入会先备份、再按包覆盖受管数据；坏了能自己退回导入前的状态。

### 新增

- **`haruyuki export [--out <包>] [--with-project[=<目录>]] [--dry-run] [--json] [--verbose] [--yes]`**：
  把用户级根、本地后端存储、可选项目级与密钥打进**一个** `.hryk`（gzipped tar：根级 `manifest.json` +
  `home/` + `local-backend/` + 可选 `project/` + `secrets.json`）。零新依赖、自研 ustar+gzip；
  先写 `.partial` 再 fsync + 改名，任一条目读失败即中止并删掉半成品。
- **`haruyuki import --from <包> [--verify] [--with-project[=<目录>]] [--json] [--verbose] [--yes]`**：
  校验（tar / manifest / schemaVersion / 逐条 SHA-256 与字节 / 条目数）通过后才要确认词 `overwrite`；
  先自动备份到 `backups/pre-import.hryk`（只留一份，可直接 `import --from` 回去），再按快照语义接管受管数据，
  重写 `sessionsByServer` 桶键、写回密钥、清 cron 租约与记忆仓库 git lock、幂等重装 hook；
  落位后任一步失败自动回滚，回滚也失败时给出备份绝对路径与手工命令。
- **包自证**：`manifest.json` 记逐文件 SHA-256、字节数、条目数与排除规则表，写在归档**最后一条**，
  读者先读它再逐条比对。
- **密钥三分区**：settings 令牌、每 agent 密钥、渠道凭据各走独立的 `secrets.json`；包内 `settings.json`
  是**净化副本**（不含明文令牌），源文件不动，任何输出只打密钥名字不打值。
- **项目级是窄口径**：`--with-project` 只带 `.haruyuki/settings.json`、`.haruyuki/settings.local.json`、
  `.haruyukiignore`、`.commands/`、`.agents/skills/` 与遗留 `.skills/`——源码、`.env`、`.git`、`node_modules`
  都不进包，导入也只清这几项。

### 变更

- CLI 帮助新增两个子命令条目；`docs/commands.zh-CN.md` 增加「全量导出与恢复」一节。
- 退出码：`0` 成功、`1` 运行期失败（含回滚失败）、`2` 预检拒绝（包损坏 / 版本过高 / 磁盘不足 / 缺 `--yes`）；
  `--json` 的 `code` 覆盖 9 类失败。

### 已知限制

- 跨平台导入尽力而为：不还原 POSIX 权限位、属主、符号链接与可执行位；同平台往返是硬承诺。
- 导入时包内带 `project/` 却未给 `--with-project`，会**警告并跳过**项目数据，不会写进你当前的目录。
- 双机实机验收由维护者手动执行（本仓库无 CI）。

## [0.4.1] - 2026-10-25

> 给后台隐藏会话一个只读入口：`/maintenance sessions` 能列、能看、能删单条。
> 它们仍然不进 `/resume`、`/search`、召回与普通列表，`include_hidden` 默认仍是 false。

### 新增

- **`/maintenance sessions`**：全屏隐藏会话查看器。列表只取 `hidden === true`（默认当前 agent，
  `a` 切全部 agent），三行行高、`/` 按摘要搜索、20 条一页；`Enter` 进只读详情，`d` 二次确认后
  物理删除单条。
- **详情按形态显示**：fork 默认只显示"最后一条继承消息 + 新增段"，顶部给出
  `origin · parent · N inherited hidden · M new`；独立会话（`context_mode = standalone`）显示全部；
  旧记录按时间戳推断边界，推断失败显示全部并标 `boundary unknown`，不猜测性隐藏。
  `Enter` 展开单条、`r` 切 reasoning。
- **会话形态字段**：`origin`、`parent_conversation_id`、`context_mode`、
  `inherited_message_count`、`inherited_through_message_id`。fork 时写入，旧记录读作 `unknown`，
  不做全库迁移。
- **删除能力**：本地后端 `deleteConversation`，按会话 id 物理删除记录、消息日志、编译快照、
  召回 sidecar 与会话级设置；先把目录移出 live 树再清内存，重启不复活；`default` 与普通会话拒绝。
- **协议**：`conversation_list` 接受 `include_hidden` / `hidden_only`，回传上述形态字段与
  `context_message_count`；新增 `conversation_delete`；`AppServerClient` 增加 `conversationDelete`。

### 变更

- `/maintenance` 的子命令表新增 `sessions`，摘要更新为 "feedback, background shells, workflows,
  GitHub app, hidden sessions"。
- `forkConversation` 现在写入形态字段；`/hidden-sessions` 是内部命令，只在全屏壳里打开，
  兼容壳给"需要全屏壳"的提示。

## [0.4.0] - 2026-10-25

> ⚠️ **这一版收拢命令入口，旧命令名不再执行。** 73 条平铺命令收成 8 个 hub（`/agent` `/session`
> `/memory` `/messages` `/skill` `/context` `/config` `/maintenance`），顶层只留 30 个名字。
> 输入旧名不报错，也不执行，而是回一句"已改为 `/x y`"；完整对照见
> [`docs/commands.zh-CN.md`](docs/commands.zh-CN.md)。
>
> 同一版还换了**首个 agent 的提示词**：新装的第一个 agent 是"陪伴版"——先问怎么称呼你，不先巡检目录。
> 提示词改动只作用于**新建的 agent**，已存在的 agent 前缀是冻结的，不会自己变。
>
> 按语义化版本，`0.4.0` 是预发布期的次版本号，承载不兼容变动：**命令名**。

### 变更（升级前先读这一条）

- **旧命令名不再执行**：43 个名字收进 hub 子命令（`/memfs` → `/memory memfs`、`/rename` →
  `/agent rename` 或 `/session rename`、`/topics` → `/topic list`、`/agents` → `/agent list`、
  `/context-limit` → `/context limit`、`/sleeptime` → `/memory config`、`/compaction` →
  `/compact config`、`/message-history` → `/messages history`、`/clear-messages` → `/messages clear`、
  `/logout` → `/session logout`、`/skill-creator` → `/skill skill-creator`、
  `/secret` → `/config secret`、`/mcp` → `/config mcp`、`/workflows` → `/maintenance workflows` …），
  8 个名字删除（`/chdir` `/reflection` `/set-max-context` `/profiles` `/link` `/unlink`
  `/conversations`）。脚本或肌肉记忆里写着旧名的改成新写法即可，语义不变，只是入口换了位置。
- **`/skills` 并入 `/skill`**：`/skill`（不带参数）与 `/skill list` 都列出可用技能。
- **保持顶层不变的**：`/close` `/exit` `/tabs` `/new` `/fork` `/btw` `/clear` `/compact` `/model`
  `/recall` `/reflect` `/dream` `/resume` `/search` `/reload` `/recompile` `/help` `/doctor`
  `/usage` `/settings` `/cd` `/topic`。
- **desktop 的 `execute_command` 不受影响**：那是协议里的 wire id，不是 slash 命令名，
  公告列表一条没动（`set-max-context` 仍作为未公告的兼容 case 保留）。

### 新增

- **命令 hub 面**：8 个 hub、44 条子命令，未知子命令回一张子命令表而不是静默失败；
  旧名由同一张表回答"改成了什么"。hub 名不能再被 mod 命令占用。
- **`/agent profile`**：本地 agent 档案的 `save`/`load`/`delete`/`usage` 本来有实现，
  却从来没有登记过入口，这次补上（`/profile` 旧名收进 hub）。
- **`/topic list [--all]`**：列话题块并入 `/topic`，不再需要一个平行的 `/topics`。
- **首个 agent 是陪伴版**：`fresh-start` 从 `tutorial` 改为 `memo`，并带上首次见面的
  引导（先问怎么称呼你，不承诺做不到的事，不先扫目录）。
- **`coding` 预设**：把改写前的陪伴版文案原样保存成预设，做工程活时可以显式选回那套语气。
- **memFS 提示词三处**：召回块只是**样本**不是清单；记忆**尽快写**而不是攒到最后；
  **打招呼不等于允许巡检整个工作区**。
- **参考索引多一张 Hub subcommands 表**：由 `hubs.ts` 直接生成，文档不可能写出构建里没有的子命令。

### 修复

- **`chalk` 从来没有被声明成依赖**：源码只用它的类型，解析一直靠 ink 的 5.6.2 被提升到根目录。
  一次干净的 `bun install --frozen-lockfile` 会把 4.1.2 放到根上，`tsc` 随即报
  `has no exported member 'ChalkInstance'`——全新 clone 会踩到、本地工作区反而不会。
- **`/profile` 的命令漂移**：有 handler 没有 registry 条目，自动补全与帮助里都看不到它。
- **`/cd` 不再自称 `/chdir` 的别名**：那个名字已经删除，帮助文本与解析器都只认 `/cd`。

### 已知限制

- **子命令补全没有做**：输入 `/agent` 后按空格，补全框会收起而不是列出子命令
  （`extractSearchQuery` 在第一处空格结束匹配）。hub 本身的发现靠 `/help`、`/agent` 回车、
  以及命令手册。
- **聊天渠道的命令面没有跟着改名**：Slack/Telegram 侧 `/feedback`、`/reflection`、`/cancel`
  是另一套入口，本轮不动。

## [0.3.1] - 2026-10-24

> **修复 TUI 已知问题。** 2026-10-23 的 TUI 修复批：13 项（7 修复 ＋ 4 功能 ＋ 2 项项目/纪律）。逐项台账见内部《40》。
> 2026-10-24 追加一轮（4 项）：重启后的用户消息失真、任务通知行测算造成的顶部空白、用量页单词自切换、全屏壳光标高一行。

### 修复

- **重启后的用户消息**：被动召回的提醒块会引用早先的消息，其中可能包含后台任务通知；通知提取器读到了引用内部的
  `<task-notification>`，把引用块后半、`</system-reminder>` 和用户这一轮自己写的话一起删掉，重启后整条用户消息显示成
  reminder 原文，并在上方多出一条"后台命令完成"事件行。提取器现在只认提醒块**之外**的通知。
- **转录区顶部空白**：行模型在 `HARUYUKI_DEBUG=1` 下把"任务通知完成"事件按压缩摘要的正文计行（模型 7 行、实画 3 行），
  视口因此少画 4 行、空白落在带子顶部；现在按 `EventMessage` 的实画计（`columns - 2` 里的一行 summary）。
- **输入框光标位置**：全屏壳的帧高等于终端行数，Ink 写这种帧时**不补尾部换行**，而它的光标锚点按"补了换行"算，
  于是整帧光标高一行（输入法候选窗在文字上方）。现在测量时识别这种帧并补一行。
- **输入折行**：全屏壳里用户消息按**转录带宽度**换行，不再因为按整终端宽度预排版而被截成省略号（侧栏打开时最明显）。
- **控制台字体**：win conhost 下"调用工具/轮结束变最小号点阵"的根因是**启动 Windows PowerShell 5.1 会重置控制台字体**；
  两处修复：进程启动时间查询改为不共享控制台（`windowsHide`），且字体守护**在 Node 下也能工作**
  （常驻 PowerShell helper attach 到同一控制台；此前守护只在 Bun 下启动，发布产物 `node haruyuki.js` 从未生效）。
- **模糊宽度**：显示侧的行宽/截断改用终端实际列宽（East Asian Ambiguous 字符按终端答案计），页面与状态行的右边界不再漂移。
- **未读徽章**：底栏 `未读 N` 可点击（打开消息历史即清零），并写明快捷键 `ctrl+x h`；不再"出现后永不消失"。
- **窄终端**：顶栏在比当前标签还窄的终端里改为截断标签而不是画出超宽行（超宽行会让 Ink 折行、把帧撑出屏幕）。
- **发布自检**：`release:publish` 不再把"版本来不及在 registry 可见"报成失败；发布成功固定 exit 0，
  并且始终打印 promote 步骤（此前 `fail()` 会吞掉它）。
- **侧栏 Usage 的 `out`**：原先把 cache 填充（输入价格）当输出显示，现读今日 output tokens。

### 新增

- **输入法光标**：终端真实光标落在输入框的光标格上（Ink 7 的 `useCursor`），输入法候选窗不再跑到终端末尾；中文/折行时按显示列计。
- **用量页点词切屏**：顶部只画当前屏名（`Usage / Overview`），点它切到另一屏，词本身随之变成 `Detail`；等价 `Tab`。
- **侧栏信息**：Turn 改为**当前用户轮**的 steps/时钟/tokens（新消息即清零）；Context 的 `sys` / `tools` 分两行；
  Usage 的 `hit`（带一位小数命中率）/ `miss` 分两行，`hit` 在上。

### 变更

- 概览页热力图右侧数据栏顺序：`total tokens`（与 `Last 4 weeks` 同行）／空行／`total cost`／`total turns`／`today cost`／`today turns`。
- `AGENTS.md` 新增 **Wiring exception**：接线时允许给已封顶文件少量增行，但必须记账或先问维护者（新行为仍须新建模块）。

## [0.3.0] - 2026-10-23

> ⚠️ **这一版换的是界面本身，不是配色。** 升级后默认进入**全屏外壳**：备用屏、顶栏页签、右侧信息栏、
> 底栏状态行。旧的**追加式**外壳仍然在，但要显式关掉新外壳才会用到它（见「变更」第一条）。
> agent 行为、记忆格式、配置目录与命令语义都没有变化。
>
> 按语义化版本，`0.3.0` 是预发布期（`0.x`）的**次版本号**，承载不兼容变动；本次不兼容点只有一条：
> **默认外壳**。其余都是新增面。

### 变更（升级前先读这一条）

- **默认外壳改为全屏**：实验开关 `ui_v2` 的默认值由关改为**开**。它在进程启动时一次性决定，
  所以切换要**下一次启动**才生效——顶栏、备用屏与页命令都挂在同一个判断上，当前会话里翻转不会立刻换壳
  （设置行尾的 `restart` 与选择器页脚都会提醒）。
- **回退有三种**，粒度从细到粗：① 会话里 `/experiments` 关掉 full-screen TUI；② 环境变量
  `HARUYUKI_UI_V2=0`（脚本、包装器用）；③ 整版回退 `npm install -g haruyuki@0.2.1`（配置、记忆与会话都在
  `~/.haruyuki`，不随版本号变化）。**已保存的开关值优先于环境变量**：曾选择器里关过的人，
  `HARUYUKI_UI_V2=1` 也打不回来。
- **旧外壳冻结**：命令集、键位、输出语义与 `0.2.1` 一致，不再增加新面，**不预设移除时间**。
  两壳的差异清单（哪些必须一致、哪些允许不同）钉在测试里，不是口头承诺。
- **渲染栈升级**：`ink 5.2.1` → **`ink 7.1.1`**、`react 18.2` → **`react 19.2`**。同时删掉整层
  vendor 字符串补丁——那层补丁靠精确替换 `node_modules/ink` 的源码工作，升级即失效；现在的行为改由
  Ink 7 的原生能力（备用屏、`usePaste`、Kitty 键盘协议、`<Static>` 身份重置）与本仓自有代码承担。

### 新增

- **全屏外壳**：备用屏 ＋ 顶栏（会话页签、`Settings`、`Usage`）＋ 右侧信息栏 ＋ 底栏状态行。
  退出时恢复原屏幕内容，不把界面残留写进滚动历史。
- **转录区重做**：行模型 ＋ 有界视口（每帧只量视口窗口，不量全部历史），千轮会话不卡；
  上滚时按消息 id **回源分页**，取上下文窗口之前的消息。
- **输入与键位**：键位注册表 ＋ 单入口 dispatcher ＋ 焦点所有权；leader 前缀；既有各面统一
  `PageUp`/`PageDown`/`Home`/`End`/`j`/`k` 语义，输入框与覆盖层不再互相抢键。
- **鼠标与复制**：滚轮、拖拽选择、反色高亮；复制走 OSC 52，带本地回退。**纯键盘可完成全部操作。**
- **覆盖层工具包**：41 个面迁到同一套容器（头部／标题／页脚、10 行窗口 ＋ `↑ N more`／`↓ N more`、
  真文本编辑器），顺带把一批"按键停在第一次渲染"的老问题从根上挪开。
- **`Settings` 页**：单页缩进树，约 40 项标量全可编辑；`requiresRestart` 的项标 `restart`。
- **`Usage` 页**：概览（块字、近 4 周热力图、成本与回合）＋ 明细（四档拆分、上下文成分、按模型、
  近 14 天）；新增**用量台账**持久化，`/usage` 改为切页。
- **toast 与消息历史**；**diff 面**分栏。
- **底栏状态行**：左侧常驻上下文用量 `84k/128k(66%)`，右侧 `agent · model`；切换权限模式时左侧
  临时显示 3 秒（如 `Accept edits (shift+tab)`），过后回到上下文用量。

### 修复

- **底栏的上下文用量此前永远不显示**：右列宽度预算被误当成整行宽度，左槽只剩 4 列，什么都画不下。
  现在左右各拿真实列数，且权限模式不再常驻抢占左侧。
- `/context` 加了 **1.5 秒硬截止**：远端不答时至少给出本地那部分，不再一直停在 `Fetching`。
- `/experiments` 此前打印"Opening experiments selector..."却什么都不打开；现在任何非 `diffs`
  参数都会打开选择器，`/experiments diffs` 语义不变。
- 转录回填会**静默丢掉已完成的命令行**；现在会把丢掉的条数写进调试日志，便于定位。

### 已知限制

- 旧外壳不接收新面：页签、侧栏、toast、状态行上下文用量只在全屏外壳里出现。
- tmux 里 OSC 8 链接不可用，默认面板会省略 URL。
- 窄终端（< 80 列或 < 26 行）右侧信息栏折叠；更窄时页签标签截断并显示 `+N`。

## [0.2.1] - 2026-10-13

### 新增
- `package.json` 补 `keywords`：此前为空数组，导致在 npm 上按任何关键词都搜不到本包。
- 本文件 `CHANGELOG.md`。
- `.node-version`（`22.19.0`）：此前只有 `engines.node` 声明，用错 Node 版本的贡献者得到的是**运行时**错误，
  而不是安装期的版本提示。

### 变更
- `typescript` 由 `devDependencies` 改为 **`dependencies`**，并在 `build.js` 中标记 `external`。
  这是"构建产物不再内嵌构建机绝对路径"的代价：产物从 21.0 MiB 降到 13.6 MiB，但安装会多出 typescript 依赖（约 +14 MiB 解包）。README 已披露安装体积取舍。
- `package.json` 新增 `release:check` / `release:publish` 两个脚本别名，`CONTRIBUTING.md` 新增「发布流程」一节。
  此前发布步骤只活在 `scripts/release.mjs` 的源码里，而 `CONTRIBUTING.md` 那唯一一句还与脚本**不一致**
  （一处写"先 beta 后 latest"，脚本却 `npm publish --access public` 直发 `latest`）。现改为：
  `release:publish` **只发到 `beta`**，验证后再由人手动 `npm dist-tag add haruyuki@<版本> latest` ——
  脚本**不碰 `latest`**，因为"这个 beta 到底试过没有"它判定不了。
- 发版预检新增一项"构建产物真的能跑、且报的是当前版本"：执行 `node haruyuki.js --version` 并断言它等于
  `package.json` 的 `version`。`haruyuki.js` 里的版本号是**构建期内联**的，此前"bump 了但忘了重建"会一路
  发出去，现在会被预检拦下；该冒烟运行使用临时家目录，不触碰真实的 `~/.haruyuki`。

### 修复
- **构建产物泄漏构建机绝对路径**：`haruyuki@0.2.0` 的 `haruyuki.js` 内含
  `var __dirname = "<构建机仓库路径>/node_modules/typescript/lib"`。Bun 会把内联的 CommonJS 依赖包进
  `__commonJS` 并把 `__dirname`/`__filename` 内联为**构建机绝对路径**；现已通过"不内联"消除。
- **`files` 目录白名单会击穿 `.gitignore`**：`.npmignore`/`.gitignore` 都拦不住白名单目录内的文件，
  `scripts/.haruyuki/settings.local.json`（含家目录路径与本地 agent/会话 id）一度进入打包列表；
  现以 `files` 的 `!scripts/.haruyuki` 排除。
- `CONTRIBUTING.md` 不再记录本机盘符（该文件随包发布）。

### 移除
- `package.json` `files` 中两条冗余 glob（`dist/agent-presets-*.js`、`dist/agent-presets-*.js.map`）——
  同目录已有具名条目，这两条只会让发布预检每次都输出一条可忽略的 warning。
- `bin/letta.js`：它 spawn 的是本仓**既不构建也不发布**的 `letta-<platform>` 预编译二进制，而 `package.json`
  的 `bin` 指向 `haruyuki.js`、`files` 里从来没有 `bin/` —— 它只出现在源码克隆里，徒增"入口到底在哪"的误读。
  删除后 `AGENTS.md` 里描述它的那条 gotcha 一并移除。

### 发布闸门
- 新增 `scripts/check-build-leaks.mjs`：读取 `npm pack` 会发布的每个文本文件，拒绝"机器身份"串
  （构建机仓库根、Windows 用户目录、绝对 `node_modules`）与"本地状态"路径，接入 `scripts/release.mjs` 预检第 10 项。

## [0.2.0] - 2026-10-12

### 新增
- **被动召回**：每轮用户输入自动召回两个来源（过往会话转录、记忆库未进投影的文件），
  结果以 `<system-reminder>` 前置进本轮用户消息。含文本专用会话索引、查询端口与作用域装配、
  去重窗口、注入用户回合、三档显示、`/recall` 命令与 `recall` CLI 子命令、超时降级与熔断。
- 系统的冻结提示词补写三处解释（冻结前缀的应用点、话题标记的成因、召回的"缺失不是证据"）。

### 修复
- 召回：不再注入空片段；超时如实上报，缺失索引按 agent 熔断；**一条损坏会话不再拖垮整库**；
  显示档位与 `/reload` 同步；注入块在被裁剪时保持闭合、且不进入自动化回合；
  当前轮自己的注入在屏幕上可见；召回块在裁剪用户正文时保持完整；CLI 召回显式限定 agent 作用域。
- 搜索：按能够解析的范围读取转录并只计分一次；移除逐 token 的 CJK 切分（性能）。
- 其他：Windows 下测试运行器不再依赖 `PATH` 找 `bun`；随包发布的命令索引重新生成（此前漏了一条命令）。

## [0.1.3] - 2026-10-11

### 新增
- `hryk` 作为 `haruyuki` 的**等价短命令**（同一产物、同一数据、同一行为），`--help` 中提及短名。

### 变更
- 曾尝试以"转发包"方式让 `hryk` 可在 npm 上安装；registry 以 **403（名称过于相似）** 拒绝，
  该链路已移除。**后果**：`npm i -g haruyuki` 只提供 `haruyuki`，短名仅在源码检出与 tarball 内可用。

## [0.1.2] - 2026-10-11

### 变更
- 跟随仓库改名，同步身份信息与路径；忽略项目级 `.npmrc`。
- 无功能变化（该版本只有 `chore` 提交）。

## [0.1.1] - 2026-10-10

### 新增
- `haruyuki-guide` 的速查表索引改为**由命令树生成**（不再手写、不再漏命令）。
- `/compaction` 允许直接编辑压缩率。

### 修复
- 本地后端：agent 的 compaction 设置由"整体替换"改为**合并**。
- `sliding_window_percentage` 统一按**压缩率**语义读取（此前的反向归一化会把比率用反）。
- `/compact` 不再给出一个只会被拒绝的建议；话题边界行标注作者，并解释为何首行被锁定。
- `persona`/`human` 写入记忆库**实际使用的布局位置**。

## [0.1.0] - 2026-10-10

> 分家后的第一个自有版本号（此前为 `0.36.2-better`）。**未发布到 npm**（仅有 git tag）。

### 变更
- **重命名**（breaking）：包名与可执行文件名 `letta-code` → `haruyuki`；配置目录 `~/.letta` → `~/.haruyuki`；
  环境变量前缀 `LETTA_*` → `HARUYUKI_*`。
  **8 个与上游 SDK 契约绑定的名字刻意保留 `LETTA_` 前缀**（上游 SDK 自行读取它们，改名会静默失效）。
- 所有 harness 路径改由共享的 `app-paths` 模块**在调用时**解析，不再于 import 时冻结
  （此前 `HARUYUKI_HOME` 对部分调用点无效）。
- 单元测试改为**并行运行**（此前分块串行）。

### 新增
- 云出站护栏（`cloud-egress` 检查）并镜像进 pre-commit，阻止新增对 Letta Cloud 出站模块的 import。

### 重要性说明
这是"彻底分家"的版本：不合并上游、不 cherry-pick，云功能（Cloud 后端与登录、teleport、
远程电脑/环境路由、托管沙箱、云计划任务、共享记忆）整体移除。

## [0.36.2-better] - 2026-10-09

### 修复
- **停止把 `/feedback` 与错误上报发送到 `api.letta.com`**（改为只写本地日志）。
- 帮助与 flag 守卫只描述**仍然存在**的命令（此前仍在指向已删除的云命令）。
- 信息栏不再默认 Cloud 服务器 URL；移除 agent 选择器中的 Cloud/Shared 标签与其本地替身。
- 恢复 memory-git 凭据与回合后的记忆推送；恢复附加仓库的回合后推送。
- 远程设置缓存改为按其**来源文件**键控（不再跨文件串味）。
- 首启提示如何配置 provider；不再宣称一个本地存储并不执行的 provider key 校验。
- dev 模式在 Windows 可被 spawn，并接受显式指定的模型。

## [0.36.1-better] - 2026-10-05

### 修复
- 本地后端：会话级 `model_settings` 的补丁改为**合并**而非整体替换（否则会静默丢掉未提及的字段）。
- 测试：从隔离清单中移除已删除的遥测套件。

## [0.36.0-better] - 2026-10-04

### 变更
- **取消一切自动改写历史的路径**（轮前/轮后/溢出三条自动压缩链全部删除）；本地后端统一收敛到 `sliding_window`。

### 新增
- **话题裁切**：话题标记的写入端口与转录条目类型、`TopicMark` 工具（可按设置关闭）、
  `/topic` 标记命令、`/topics` 列出话题块、`/compact` 按用户选点修剪、
  上下文压力分级（ok / soft / hard）、过大回合发送前的话题修剪建议。
- 话题设置项（五个"话题通道"旋钮）；话题标记跨会话 fork 继承。

## [0.35.0-better] - 2026-10-03

> 本 fork 的第一个 `-better` 版本。代码历史承接上游 `letta-code`（根提交 `70ac7604`），**本节只记 fork 自己的改动**。

### 新增
- **前缀冻结**（M1–M4）：会话内不再重编译/尾插，停用自动重编译；冻结集合扩展与 fork 继承；
  `/context-pending` 查看待应用项；M4 payload 探针与断言脚本（D-008）。
- 前缀冻结**应用点**的护栏检查（`check:recompile-callsites`）与 V9/V11/V12/V13 验收（跨重启、降级、工具冻结、fork 继承）。

### 修复
- `/personality` 改为**登记**而非立即重编译；`agent.system` 变更不再清空冻结快照；
  `/context-pending` 的准确性、记忆可达性与 git 缓冲区的若干问题。

---

## 附注

- **registry 残留**：npm 上还存在一个 `haruyuki@0.0.0-stage`（早期占名产物），它不是可安装版本，不在本文件中单独列条目。
- **未发布到 npm 的版本**：`0.1.0` 与 `0.1.2` 有 git tag 但未发布（`0.1.2` 仅含 `chore` 提交）。
- **tag 与 Release**：`v0.1.0` … `v0.2.0` 以及分家前的 `v0.35.0-better` … `v0.36.2-better` 均存在于远端；
  各版本尚未逐一补写 GitHub Release notes。
