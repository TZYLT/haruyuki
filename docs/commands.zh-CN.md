# 常用命令说明

> 本文以**源码与 CLI 自带帮助为准**整理（`haruyuki --help` 与 `haruyuki <子命令> --help`），
> 不是从上游文档抄来的。命令面随版本变化，以你手上的 `--help` 输出为最终依据。
>
> 标注说明：旧名与 hub 的内部目标命令只作路由，不再列出；本版没有「可用但隐藏」的用户命令。

---

## 一、入口与常用参数

### 四种启动方式

```bash
haruyuki                    # 交互 TUI：恢复本项目上次的会话
haruyuki --new              # 新建会话（保留 agent 记忆），用于并行开会话
haruyuki --resume           # 打开 agent 选择器，挑 agent / 会话
haruyuki --new-agent        # 直接新建 agent（跳过人格选择器）
haruyuki --agent <id>       # 打开指定 agent
```

### headless（无 TUI）

```bash
haruyuki -p "用一句话说明你自己"
haruyuki -p "..." --output-format json          # 带统计的 JSON（text / json / stream-json）
haruyuki -p "..." --input-format stream-json    # 从 stdin 读 JSON，双向通信
```

### 常用顶层参数

| 参数 | 作用 |
|---|---|
| `-h, --help` | 显示帮助并退出 |
| `-v, --version` | 打印版本 |
| `--info` | 显示当前目录、技能与已固定（pinned）的 agent |
| `-n, --name <name>` | 按名字恢复 agent（大小写不敏感） |
| `-m, --model <id>` | 指定模型 ID 或 handle，如 `opus-4.5`、`anthropic/claude-opus-4-5` |
| `-s, --system <id>` | 系统提示预设 |
| `--personality <name>` | 人格预设：`memo` / `tutorial` / `blank` / `linus` / `kawaii` / `claude` / `codex` |
| `--toolset <name>` | 工具集：`auto` / `letta` / `none` / `default` / `codex` |
| `--backend <mode>` | 后端模式，本分支只有 `local` |
| `--memfs` | 为该 agent 打开记忆文件系统 |
| `--ephemeral` | 跑在临时会话里，无 agent、无记忆 |
| `--stateless` | 用已有 agent 但不启用 / 不同步 MemFS |
| `--skill-sources <csv>` | 技能来源：`all,bundled,global,agent,project`（默认 `all`） |
| `--no-skills` / `--no-bundled-skills` / `--no-mods` | 分别关闭全部技能 / 仅内置技能 / 本地 mod |
| `--disable-memory-guard` | 关掉跨 agent 记忆守卫（`--` 谨慎：会允许访问**其他 agent** 的记忆目录） |

> **本地后端提示**：手动冒烟测试时先把 `LETTA_LOCAL_BACKEND_DIR` 指向临时目录，
> 否则会读写你真实的 `~/.haruyuki/lc-local-backend`。

---

## 二、CLI 子命令

### 记忆（`memory`）—— MemFS 的全部操作

```bash
haruyuki memory status   [--agent <id>]                      # 记忆仓状态
haruyuki memory diff     [--agent <id>]                      # 未提交的记忆改动
haruyuki memory resolve  [--agent <id>] --resolutions '<JSON>' # 解决记忆冲突
haruyuki memory backup   [--agent <id>]                      # 留一份快照
haruyuki memory backups  [--agent <id>]                      # 列出快照
haruyuki memory restore  --from <backup> --force [--agent <id>]  # 从快照恢复
haruyuki memory export   --agent <id> --out <dir>            # 导出整棵记忆树
haruyuki memory pull     [--agent <id>]                      # 从远端拉取
haruyuki memory tokens   [--memory-dir <path>] [--agent <id>] [--top <N>] \
                         [--format text|json] [--quiet]      # 估算核心记忆的 token 量
```

- 多数动作需要 `--agent <id>` 或环境变量 `HARUYUKI_AGENT_ID`，**输出为 JSON**。
- `tokens` 还接受 `--memory-dir` 或 `$MEMORY_DIR`；它只报数字，**判断"是否过大"由调用方决定**。
- 记忆是 **git 仓**：提交与推送请直接用 git 命令。
- **改记忆前先 `backup`** —— 这是最便宜的安全垫。

```bash
haruyuki memory backup --agent agent-123
haruyuki memory tokens --format json
```

### Agent（`agents`）

```bash
haruyuki agents list   [--name <名字> | --query <关键词> | --tags <a,b>]
                       [--match-all-tags] [--include-blocks] [--shared] [--limit <n>]
haruyuki agents create [--name <名字>] [--model <handle>] [--personality <预设>]
                       [--description <文本>] [--tags <a,b>] [--pinned]
                       [--body <文件|->]
```

- `list` 默认按**任一**标签匹配；`--match-all-tags` 改为要求全部匹配；默认最多 20 条。
- `create` 默认名字是 `Haruyuki`，会建一个 **memfs 已启用、persona.md 已预填**的 agent。
- `--body <文件|->` 接受完整的创建 body（JSON；`-` 从 stdin 读），用于一次性设置 `model_settings`、
  `system`、`tool_rules` 等逐项 flag 覆盖不到的字面量；与其它参数互斥；`-` 且 stdin 是 TTY（没有管道输入）
  时给出可操作错误而不是挂起。
- **输出仅 JSON**。

### 模型（`model`，别名 `models`）

```bash
haruyuki model get [--default] [--agent <id> | --conversation <id>]
haruyuki model list [--byok | --hosted] [--structured-outputs]
haruyuki model set [handle] [--reasoning <level>] [--default] \
                   [--agent <id> | --conversation <id>]
```

| 动作 | 说明 |
|---|---|
| `get` | 显示当前生效的模型、上下文上限，以及打码后的 `model_settings` |
| `list` | 列出当前后端的模型、目录 ID、可用推理档位、结构化输出支持 |
| `set` | 选择模型 handle、目录 ID 或不歧义的别名 |

- 不带目标参数时，从当前会话推断 agent 与会话。
- **已持久化的会话**会拿到一条 override；`--default` 表示用 agent 默认值。
- 只改 `--reasoning` 时保留模型与其他设置；`set` **不会**中断正在跑的推理。
- **输出为 JSON**。

### 消息（`messages`）

```bash
haruyuki messages search --query <文本> [--mode vector|fts|hybrid] \
                         [--start-date <ISO>] [--end-date <ISO>] [--limit <n>] \
                         [--all-agents] [--agent <id>] [--conversation <id>]
haruyuki messages list  [--agent <id>] [--conversation <id>] \
                        [--after <msg-id>] [--before <msg-id>] \
                        [--order asc|desc] [--limit <n>] [--include-errors]
haruyuki messages transcript --conversation <id> [--agent <id>] \
                        [--limit <n>] [--max-pages <n>] [--include-errors] \
                        [--out <path>]
```

- 搜索模式默认：**本地是 `fts`**，Cloud 是 `hybrid`。
- `list` 默认最新在前（`desc`）、20 条；支持消息 ID 游标翻页。
- `transcript` 触达页数上限时输出里会带 `truncated=true`；`--out` 写文件。
- **输出为 JSON**。
- 想给**另一个 agent** 发消息：

```bash
haruyuki -p --from-agent <发送方id> --agent <目标id> "消息内容"
```

### 执行追踪（`steps`）

```bash
haruyuki steps trace --agent <agent-id> --step <step-id>
```

读取单步的元数据与可用的 provider trace。**本分支不支持本地 provider 的 trace。** 输出为 JSON。

### MCP（`mcp`）

```bash
haruyuki mcp list   [--agent <id>]
haruyuki mcp get    <server> [--agent <id>]
haruyuki mcp tools  [server] [--full] [--agent <id>]
haruyuki mcp schema <tool-name> [--agent <id>]
haruyuki mcp search <query> [--mode hybrid|vector|fts] [--limit <n>] [--agent <id>]
haruyuki mcp call   <tool-name> [--args '<json>' | --args-file <path|->] [--agent <id>]
```

- `tools` 输出的名字可直接喂给 `call`；`--full` 带完整 schema。
- `search` 默认 `hybrid`，`--limit` 取 1–100（默认 5）。
- `--args-file -` 表示从 stdin 读参数。
- **输出为 JSON**；服务端位置与各类内部 ID 不对外暴露。

### 本地 mod（`mods`）

```bash
haruyuki mods list    [--agent <id>]
haruyuki mods package <mod文件> --name <包名> [--out <dir>]
haruyuki mods update  <npm包规范 | git包规范>
haruyuki mods enable  <包规范>
haruyuki mods disable <包规范>
haruyuki mods remove  <包规范>
```

`--agent <id>` 会额外列出该 agent MemFS 目录里的 mod。

### 技能（`skills`）与安装（`install`）

```bash
haruyuki install <东西> [--agent <id> | -n <agent 名>] [--force]
haruyuki skills  list   [--agent <id> | -n <agent 名>]
haruyuki skills  delete <技能名> --agent <id>
```

`<东西>` 可以是下列任一来源：

| 写法 | 含义 |
|---|---|
| `npm:<包名>` | npm 上的 mod 包，如 `npm:@letta-ai/mod-plan-mode` |
| `git:github.com/o/r` / `https://github.com/o/r` | GitHub mod 包 |
| `./path/to/package` | 本地 mod 包（需有 `package.json#letta`） |
| `official/<路径>` | 官方可选技能，如 `official/finance/stocks` |
| `clawhub/<slug>` 或 `clawhub:<slug>` | ClawHub 注册表技能，可带 `@<版本>` |
| `https://…/SKILL.md` | 直接指向外部技能文件 |
| `owner/repo/path` | GitHub 仓库路径简写 |

`--force` 会替换同名技能。

### Provider 对接（`connect`）

```bash
haruyuki connect <provider> [options]
```

- 内置大量 provider，常见的有：`openai`、`anthropic`、`anthropic-oauth`、`openai-oauth`、
  `google`、`google-vertex`、`deepseek`、`xai`、`zai`、`kimi-coding`、`moonshotai`、
  `minimax`、`mistral`、`groq`、`cerebras`、`openrouter`、`together`、`fireworks`、
  `github-copilot`、`chatgpt`（别名 `codex`）、`ollama`、`lmstudio`、`llama-cpp`、
  `openai-compatible`、`amazon-bedrock` 等。
- 完整列表与每个 provider 的参数，跑 `haruyuki connect --help` 看。

```bash
haruyuki connect openai
haruyuki connect anthropic <api_key>
haruyuki connect openai-compatible --base-url http://localhost:8000/v1
haruyuki connect ollama --base-url http://192.168.1.50:11434/v1
haruyuki connect bedrock --method profile --profile <name> --region <region>
```

会话内也可以直接用 `/config connect`。

### 密钥（`secret`）

```bash
haruyuki secret set KEY --env SOURCE_VAR   # 从环境变量取值
haruyuki secret set KEY --stdin            # 从 stdin 取值（推荐）
haruyuki secret set KEY VALUE              # 直接给值（会出现在 argv 里）
haruyuki secret list                       # 只列名字，永不回显值
haruyuki secret unset KEY                  # 别名：delete / remove / rm
```

- **优先用 `--env` 或 `--stdin`**：值不会进入 shell 历史、进程列表或 agent 上下文。

```bash
openssl rand -hex 32 | haruyuki secret set WEBHOOK_TOKEN --stdin
```

- `--env` 要传**变量名**而不是 `$NAME`——`$NAME` 会被 harness 先行替换，值就进了命令行参数。
- 正在跑的会话要到**下次启动**才读得到 CLI 侧的新密钥。

### 计划任务（`cron` / `schedule`）

```bash
haruyuki cron add --prompt <文本> --every <间隔> [options]   # 周期执行
haruyuki cron add --prompt <文本> --at <时间> [--once]      # 定时执行
haruyuki cron add --prompt <文本> --cron <5字段表达式>      # 原生 cron
haruyuki cron add --command <compact|reflect> --type command <schedule> [options]
haruyuki cron list [--agent <id>] [--conversation <id>]
haruyuki cron get <id|名字>
haruyuki cron runs --id <id> [--limit <n>]
haruyuki cron delete <id|名字>     # 别名 remove
haruyuki cron delete --all [--agent <id>]
haruyuki schedule tick            # 内部命令：OS 定时器每分钟唤起一次
haruyuki schedule status          # 只读诊断
```

- `--every` / `--at` / `--cron` 三选一；`--at` 是一次性。`--every` 接受 `5m` / `2h` / `1d`；`--at` 接受 `in 45m`、`3:00pm`，或带明确时区的 RFC 3339 时间戳。
- `--conversation` 省略或设 `new` = 每次新开会话；`self` = 当前会话；`default` = agent 默认会话。
- **F-05 新字段**（与 `/schedule add` 同源）：`--type prompt|command`、`--command <compact|reflect>`、`--visible|--hidden`、`--permission standard|acceptEdits|unrestricted`、`--catch-up|--no-catch-up`、`--timeout <分钟>`（0 = 不限）、`--wait <分钟>`（0 = 目标会话忙时立即跳过，不排队等待）。
- `--command` 在**创建任务时**就按白名单（`compact`／`reflect`）校验，拼错会直接报错，不会建出一条每次运行都失败的任务。
- 任务存在 `~/.haruyuki/schedules.json`（v2）；旧 `crons.json` 首次读取时自动迁移并改名 `crons.v1.json`。`cron` 仍是本分支**唯一**的调度器，**输出为 JSON**。store 损坏或来自更高版本时，子命令打印一行诊断并以 1 退出，不打印堆栈，也不会改写原文件。
- `schedule tick` 是**内部命令**（帮助里不列）：OS 自启条目每分钟调用它；`src/standalone-entry.ts` 在重型入口之前分派 `schedule`，tick 不会加载 backend／providers／tools／listener（进程启动仍会加载少量基础模块）；长驻宿主（TUI / listener）活着时直接退出，不写运行记录。

### 外部渠道（`channels`）

```bash
haruyuki channels install <渠道>              # 装渠道运行时依赖
haruyuki channels configure <渠道>            # 交互式配置向导
haruyuki channels status                      # 配置 / 路由 / 配对状态
haruyuki channels route list  [--channel <ch>]
haruyuki channels route add   [options]
haruyuki channels route remove [options]
haruyuki channels bind [options]              # 仅 Slack：把应用绑到 agent
haruyuki channels pair [options]              # 批准配对并绑定 agent
```

**本地后端推荐流程**：

```bash
haruyuki channels install <渠道>
haruyuki channels configure <渠道>
haruyuki server --backend local --channels <渠道>
# 先给机器人发一条消息，拿到配对码
haruyuki channels pair --channel <渠道> --code <码> --agent <agent-id> --conversation default
```

- `route add/remove` 与 `pair` **只改文件，不会通知正在运行的 listener**——要么用
  ADE/桌面端的 `/channels` WS 命令，要么重启 server。
- 状态文件在 `~/.haruyuki/channels/<渠道>/`（`accounts.json`、`pairing.yaml`、`routing.json`）。
- **只有**要指向另一个自建服务时才设 `LETTA_BASE_URL`；`--backend local` **不要**设假的值。
- **输出为 JSON**。

### 本地服务（`server`，别名 `app-server`）

```bash
haruyuki server [options]
```

启动**纯本地**服务：接受 App Server 连接并提供消息渠道。它只绑定本地 WebSocket 端点，
**从不注册到、也不外呼**任何远程环境服务。

| 参数 | 作用 |
|---|---|
| `--listen [url]` | 接受 App Server 连接；省略 URL 则绑定一个可用的 loopback 端口 |
| `--ws-url-file <绝对路径>` | 启动后把本进程的监听地址发布成 JSON 文件（`url`、`controlUrl`、`pid`、`started`，**不含凭据**）；正常退出（含 Ctrl-C）时删除。只接受绝对路径；写入失败只告警，不终止服务 |
| `--channels <list>` | 要启用的渠道（逗号分隔，如 `telegram`） |
| `--install-channel-runtimes` | 启动前先装好所选渠道缺的运行时依赖 |
| `--openai-api` | 提供 OpenAI 兼容的 `/v1/models`、`/v1/chat/completions`、`/v1/responses`（每个 agent 即一个模型） |
| `--ws-auth <mode>` | 非 loopback 监听与带 Origin 的原生客户端的鉴权：`capability-token` 或 `signed-bearer-token` |
| `--ws-token-file` / `--ws-token-sha256` | capability token 的文件路径 / 其 SHA-256 摘要 |
| `--ws-shared-secret-file` `--ws-issuer` `--ws-audience` `--ws-max-clock-skew-seconds` | signed JWT bearer token 的校验参数 |

```bash
haruyuki server
haruyuki server --channels telegram --install-channel-runtimes
haruyuki server --listen ws://127.0.0.1:4500 --openai-api
```

### 本地后端迁移（`local-backend`）

```bash
haruyuki local-backend migrate-transcripts [--storage-dir <path>] [--dry-run]
```

把**未版本化**的实验性本地 transcript 迁到版本化的 pi-ai transcript 格式。
每个被转换的 `messages.jsonl` 都会**先备份**再替换。建议先加 `--dry-run` 看一眼。

### 轨迹（`trajectories`）

```bash
haruyuki trajectories export [--out <dir>] [--source <name>] [--root <source>:<path>] \
                             [--transcript <source>:<path>] [--deepagents <db>:<thread>] \
                             [--project <path>] [--json]
haruyuki trajectories detect [--json]
haruyuki trajectories list   [--out <dir>] [--source <name>] [--project <path>] [--json]
haruyuki trajectories view   <file|sessionId> [--out <dir>] [--tools] [--reasoning]
haruyuki trajectories search <关键词> [--out <dir>] [--source <name>] \
                             [--project <path>] [--role user|assistant] [--json]
```

把历史编码 agent 的会话规范化成一份 trajectory-v1 JSON 目录，供记忆 worker 复阅。
发现与规范化由 `@letta-ai/trajectory` 提供，因此它支持的每个 harness
（Claude Code、Codex、Hermes、Letta、OpenClaw、OpenHands、Deep Agents 及以后新增的）
都会自动包含。默认输出目录 `/tmp/letta-trajectories`。

### 全量导出与恢复（`export` / `import`）

```bash
haruyuki export [--out <包路径>] [--with-project[=<目录>]] [--dry-run] [--json] [--verbose] [--yes]
haruyuki import --from <包路径> [--with-project[=<目录>]] [--verify] [--json] [--verbose] [--yes]
```

把本机的 Haruyuki 数据（用户级根 + 本地后端存储 + 可选项目级 + 密钥）打进**一个**
`.hryk` 文件（tar.gz：根级 `manifest.json`、`home/`、`local-backend/`、可选 `project/`、
`secrets.json`），再由另一条子命令整体恢复。恢复是**快照语义**：只替换受管数据，
不与本机现有数据合并。

| 参数 | 作用 |
|---|---|
| `export --out <包路径>` | 缺省 `./haruyuki-<主机名>-<YYYYMMDD-HHmmss>.hryk`（主机名里的路径分隔符、冒号、空格等会替换成 `-`）；目标已存在则覆盖（确认提示会写出该路径与「将被覆盖」） |
| `--with-project[=<目录>]` | 导出附带 / 导入恢复项目级数据；省略值取当前目录。**只带项目级 harness 数据**：`.haruyuki/settings.json`、`.haruyuki/settings.local.json`、`.haruyukiignore`、`.commands/`、`.agents/skills/`、遗留 `.skills/`——源码、`.env`、`.git/`、`node_modules/` 一律不进包，导入也只清这几项 |
| `export --dry-run` | 只列类别、条目数、字节与排除项，不落盘、不计算 SHA-256 |
| `import --verify` | 只解包校验（tar、manifest、版本、逐条哈希与字节），**不写任何数据** |
| `--json` / `--verbose` | 单个 JSON 对象 / 逐条列出条目（密钥只打 name，**永不打印值**） |
| `--yes` | 跳过确认词 |

- **确认词**：`export` 要手敲 `export`，`import` 要手敲 `overwrite`；`--yes` 跳过。
  **非 TTY 且无 `--yes` 直接失败（退出码 2）**，不会挂起等输入。
- **导入先校验、后要确认词**：包坏了不会让你白敲一次；校验通过才提示将要覆盖什么。
- **导出前**打印固定提醒：**请确认没有其它 haruyuki 窗口正在运行**，否则包内可能不一致
  （消息、记忆提交、usage、cron 都可能在别的进程里变化）。
- **包等于钥匙**：内含**明文**密钥（settings 令牌、agent 密钥、渠道凭据）以及私人对话与
  反思转写；POSIX 下按 `0600` 写出。**不要提交到 git**（本工具只提示，绝不改你的 `.gitignore`）。
- 导入成功后**请重新启动 haruyuki**；编译快照与召回索引不在包里，会在首次使用时重建，
  首次打开会话可能略慢。失败会自动回滚到导入前的备份（`backups/pre-import.hryk`，只留 1 份），
  回滚也失败时给出备份绝对路径与手工恢复命令。
- 包内有 `project/`、但导入时没给 `--with-project`：**警告并跳过项目数据**，不会写进你当前的目录。
- **计划任务的三个边角**：① 机器升级后还没跑过任何 schedule 命令时，任务仍在旧 `crons.json`、没有 `schedules.json`；导出会明确警告「这些任务未入包」，并提示先跑一次 schedule 命令完成迁移再导出。② `schedules.json` 来自更高版本时，导出／清租约都会拒绝解析和改写，而不是降级打包。③ 导入**不会**恢复来源机的 OS 自启条目：本机没有自启时报告会提示执行 `haruyuki schedule autostart on`；导入前的备份包含受管的旧 `crons.json`（旧包回滚可恢复原 store），恢复 v2 成功后会把目标机残留的 live `crons.json` 改名为只读 v1 备份，避免降级后旧任务复活。
- 根解析取**当前进程**的用户级根与存储根（`HARUYUKI_HOME`、`LETTA_LOCAL_BACKEND_DIR`
  可改），不接受 `--home` 覆盖。
- 退出码：`0` 成功；`1` 运行期失败（含回滚失败）；`2` 预检拒绝（包损坏 / 版本过高 /
  磁盘不足 / 缺 `--yes`）。

```bash
haruyuki export --out ./work.hryk --dry-run          # 先看会打什么
haruyuki export --out ./work.hryk --with-project     # 正式导出（手敲 export）
haruyuki import --from ./work.hryk --verify          # 只校验，不写数据
haruyuki import --from ./work.hryk                   # 正式恢复（手敲 overwrite）
```

---

## 三、会话内 slash 命令

> 命令面已收拢成八个 hub：`/agent`、`/session`、`/memory`、`/messages`、`/skill`、`/context`、`/config`、`/maintenance`。
> hub 不带子命令时会打印自己的子命令列表；`/agent`、`/memory`、`/context` 另有默认动作（见各节）。
> 旧名不再直接运行：输入 `/memfs`、`/topics` 这类写法会被拦下，并提示新名字。
> 其余顶层命令没有收进 hub，名字与用法保持不变。

### `/agent`（agent 管理）

不带子命令时打开 agent 浏览器（同 `/agent list`）。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/agent list` | — | 浏览 agent（已固定 / Haruyuki / 全部） |
| `/agent pin` | `[名字]` | 固定当前 agent |
| `/agent unpin` | — | 取消固定当前 agent |
| `/agent pinned` | — | 浏览已固定的 agent |
| `/agent rename` | `<名字>` | 重命名当前 agent |
| `/agent describe` | `<文本>` | 设置当前 agent 的描述 |
| `/agent system` | — | 切换系统提示 |
| `/agent personality` | — | 切换人格 |
| `/agent toolset` | — | 切换工具集 |
| `/agent subagents` | — | 管理自定义 subagent |
| `/agent ade` | — | 在浏览器里打开该 agent 的 ADE |
| `/agent profile` | `<save\|load\|delete\|usage> [名字]` | 保存 / 加载 / 删除本地 agent profile |

### `/session`（会话）

不带子命令时打印下面的子命令列表。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/session id` | — | 打印当前会话 id 与 agent id（调度目标、排查会话归属时用） |
| `/session rename` | `<名字>` | 重命名当前会话 |
| `/session logout` | — | 清除已保存凭据并退出 |

### `/memory`（记忆）

不带子命令时查看当前 agent 的记忆。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/memory recall` | `[设置] [值]` | 配置对早前会话与记忆的被动召回（顶层 `/recall` 仍可用） |
| `/memory init` | — | 初始化（或重新初始化）agent 记忆 |
| `/memory memfs` | `[enable\|disable\|sync\|reset]` | 管理文件系统记忆 |
| `/memory remote` | `<set\|unset\|status\|push> [url]` | 把记忆仓推送到额外的 git 远端 |
| `/memory palace` | — | 在浏览器里打开记忆查看器 |
| `/memory config` | — | 反思触发与时限设置（原「睡眠期」合并设置已删除；入口同 `/sleeptime`） |

### `/messages`（消息）

不带子命令时打印下面的子命令列表。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/messages history` | — | 打开消息历史（快捷键 `Ctrl+X h`） |
| `/messages clear` | — | 重置**全部** agent 消息（破坏性） |

> 只想清**上下文内**消息用 `/clear`；`/messages clear` 清的是 agent 的全部消息。

### `/skill`（技能）

不带子命令时列出可用技能（同 `/skill list`）。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/skill list` | — | 列出可用技能 |
| `/skill skill-creator` | `[描述]` | 进入技能创建模式 |

> 原来的 `/skills` 已收进本 hub：输入它会回答 `/skill list`，不再单独执行。

### `/context`（上下文）

不带子命令时查看上下文窗口占用。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/context limit` | `[tokens] [--override]` | 设置或重置最大上下文窗口 |
| `/context pending` | `[full]` | 查看已登记但**尚未应用**的前缀改动（记忆 / 系统提示 / 技能 / 工具 / 模型） |

### `/config`（harness 配置）

不带子命令时打印下面的子命令列表。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/config connect` | — | 对接 LLM API 密钥 |
| `/config mcp` | — | 管理 MCP 服务（添加、OAuth 连接） |
| `/config hooks` | — | 管理 hooks 配置 |
| `/config secret` | `<set\|list\|unset> [key] [value]` | 管理 shell 命令可用的密钥 |
| `/config experiments` | — | 开关实验特性（含 `ui_v2` 全屏外壳）；改了**下一次启动**才生效 |
| `/config mods` | `learn [memory-citations] [options] \| generate-env [请求]` | 运行 mod 学习目标 |
| `/config statusline` | `[请求]` | 自定义底部状态栏 |
| `/config title` | — | 配置终端窗口标题 |
| `/config terminal` | `[--revert]` | 设置终端快捷键（`--revert` 撤销） |
| `/config font-width` | `auto\|narrow\|wide` | 终端把「歧义宽度」字符画多宽（`auto` 会探测） |
| `/config console-font` | `auto\|off\|<字体名>` | 把 Windows 控制台字体固定在指定字体 |
| `/config stream` | — | 开关 token 流式输出 |
| `/config reasoning-tab` | `[on\|off\|status]` | Tab 键切换推理档位 |
| `/config system-reminders` | `[on\|off\|status]` | 显示 / 隐藏系统提醒 |

### `/maintenance`（低频维护）

不带子命令时打印下面的子命令列表。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/maintenance feedback` | — | 把反馈写入**本地**日志（写 bug 请走 `github.com/TZYLT/haruyuki/issues`） |
| `/maintenance bg` | — | 查看后台 shell 进程 |
| `/maintenance workflows` | — | 查看 workflow 运行、其 agent 与 token 用量 |
| `/maintenance sessions` | — | 打开隐藏会话只读查看器：列出后台/反思等隐藏会话，`Enter` 看详情、`d` 物理删除单条（二次确认）；只读，不进普通列表与搜索 |
| `/maintenance install-github-app` | — | 在本仓库装 GitHub Action |

> `/maintenance install-github-app` 装的是**上游**的 `letta-ai/letta-code-action`，本分支没有对应产物。

### 顶层命令：计划任务（`/schedule`）

`/schedule` 是计划任务的 hub（九个子命令）；参数齐全时一步创建，缺参数进交互式向导。

| 子命令 | 参数 | 说明 |
|---|---|---|
| `/schedule list` | `[--all]` | 列出计划任务（默认只看当前 agent）；`--all` 看全部 agent |
| `/schedule show` | `<id\|名称>` | 一个任务的详情 |
| `/schedule add` | `[选项]` | 新建；参数齐全直接建好，缺参数进向导 |
| `/schedule run` | `<id\|名称>` | 立即运行一次（不消耗下一次计划触发） |
| `/schedule pause` | `<id\|名称>` | 暂停 |
| `/schedule resume` | `<id\|名称>` | 恢复（清零连续失败） |
| `/schedule delete` | `<id\|名称>` | 删除 |
| `/schedule logs` | `<id\|名称>` | 运行记录（按 `runId` 分组） |
| `/schedule autostart` | `on\|off\|status` | 开机自启（OS 每分钟唤起短命宿主） |

`add` 的选项：`--cron` / `--every` / `--at` 三选一；`--prompt <文本>` 或 `--command <compact\|reflect>`（`--type` 默认 `prompt`）；`--target new\|default\|existing:<会话 id>`；`--visible` / `--hidden`（新会话必填其一）；`--permission standard\|acceptEdits\|unrestricted`（必填）；`--catch-up` / `--no-catch-up`（必填）；`--timeout <分钟>`、`--wait <分钟>`、`--tz <IANA>`、`--name <名称>`。

- **权限三档**（无人值守，任何审批请求一律拒绝）：`standard` 默认只读（`recall` 等安全子代理类型会自动放行）；`acceptEdits` 可读写文件，shell 默认被拒，但显式 allow 规则仍会放行；`unrestricted` 全部工具（本版不承诺禁删／禁网）。
- 任务只在宿主活着时执行：TUI / listener 是长驻宿主，OS 自启条目唤起的是短命宿主。连续 3 次 F1/F2 自动暂停，`resume` 清零。
- **自启的状态判定**：`status` / `off` 按机器上实际安装的条目（systemd unit 文件与 enable 符号链接、crontab 行、launchd plist、schtasks 注册）判断，不只看 `XDG_RUNTIME_DIR`，所以 SSH 下仍能识别并关闭桌面会话注册的 timer；macOS 用 `bootout` + `bootstrap`，重写 plist 后立即生效。`HARUYUKI_HOME`／安装路径变化后 `status` 会把旧条目标为 stale 并显示它实际指向的旧 launcher，重新执行 `on` 即刷新。
- 列表 / 详情 / 运行记录是全屏面板；侧栏「计划任务」显示当前 agent 最近 3 条。

### 顶层命令：记忆、话题与上下文

| 命令 | 参数 | 说明 |
|---|---|---|
| `/compact` | `[n\|help]` | 先算概况与切点（不落盘），你选完再裁；`n` 按 `/topic list` 的编号直接选第 n 块 |
| `/compact config` | — | 压缩模式设置（原 `/compaction`） |
| `/topic` | `<标题> [摘要]` | 在当前会话标记一个话题边界 |
| `/topic list` | `[--all\|--context]` | 三个视图共用一个全屏面板：默认列出当前上下文的话题块（编号即 `/compact <n>` 的块号，行上写「tagged at <标记时间>」）；`--context` 列本会话全部标记、按**上下文顺序**排（带写入顺序的 `#n`，`/topic show` 认这个号）；`--all` 列本 agent 全部标记（最新在前）。面板内 `Tab` 切换视图、`Enter` 展开详情、`q` 退出；无界面的通道仍打印同样的文本 |
| `/topic search` | `<关键词>` | 在全部会话的话题里检索标题与节（只读，不写标记） |
| `/topic show` | `<位置号\|标题子串> [--full] [--out <路径>]` | 打印该标记覆盖的那段对话（只留人与助手的正文，reasoning／工具调用／系统提醒都清洗掉，压缩摘要解包）。≤8k 字符直接全打；8k–30k 打头尾各 2k 并把全文落到 agent-tools 溢出目录；>30k 只打大纲；`--full` 把打印上限抬到 30k；`--out` 直接写你指定的文件 |
| `/clear` | — | 清空**上下文内**消息 |
| `/recall` | `[命令]` | 配置被动召回（同 `/memory recall`） |
| `/recall config` | `[键] [值]` | 列出/查看/设置召回参数：`timeout`、`dedup`、`limit`、`excerpt`、`chars`、`ratio`、`diversity`、`display`、`weight`、`depth`（后两者需向量召回开启） |
| `/recompile` | — | 重新编译当前 agent + 会话 —— **会使缓存失效，增加开销** |

### 顶层命令：向量召回嵌入（`/recall embedding`）

| 命令 | 参数 | 说明 |
|---|---|---|
| `/recall embedding` | — | 查看状态（空间/模型/覆盖率/设备/构建进度）；未配置时给 connect 指引 |
| `/recall embedding connect` | — | 连接向量来源：内置模型或外部端点，填模型/密钥/精度并校准、构建 |
| `/recall embedding model` | `[--select\|--delete\|--pin\|--unpin <n>] [--confirm] [--json]` | 列出/选择/删除/固定已存模型（TUI 下裸命令进入选择面） |
| `/recall embedding on` | — | 打开向量臂（首次需先 connect；已配置则直接启用） |
| `/recall embedding off` | — | 关闭向量臂（索引保留，可随时再开） |
| `/recall embedding build` | `[--full] [--keep-after-exit] [--cancel]` | 后台构建：默认增量，`--full` 全量；`--keep-after-exit` 让 detached 子进程在退出后继续；`--cancel` 停止运行中的构建 |
| `/recall embedding status` | — | 打印状态文本（同裸命令） |
| `/recall embedding config` | `[键] [值]` | 构建参数：`chunk-target`、`chunk-max`、`chunk-overlap`、`max-chunks`、`threads`、`gpu auto\|off`（改变空间定义的键需要重建；精度在 `connect` 里选） |
| `/recall embedding device` | `[--test]` | 显示上次构建实际使用的执行提供器；`--test` 只读地重新初始化一次并打印结果 |

> 默认关闭。开启后与被动召回的词法臂并行、按加权 RRF 融合；模型/端点不可用时静默回退词法，状态行与 `/recall embedding status` 给出原因。
> 索引是派生缓存：不进备份，删除会话/agent 会级联删除对应向量。CLI 同样可用（`haruyuki recall embedding ...`）；headless 首次配置可用 `--recall-embedding on --recall-embedding-backend builtin|endpoint`（TUI 下这些 flag 也会生效）。

### 顶层命令：反思

| 命令 | 参数 | 说明 |
|---|---|---|
| `/reflect` | `[--instruction TEXT]` | 对**当前会话**触发一次反思（与自动触发同路径、同限时） |

> 自动触发由两个独立开关控制，在 `/memory config`（或 `/settings`）里改：**压缩时**（`reflectionOnCompaction`，默认开）与**每 N 条用户消息**（`reflectionEveryUserMessages`，默认 0 = 关，开启建议 25）。
> 时限 `reflectionTimeoutMinutes`（默认 3，范围 1–60）；成功后按 `reflectionDeleteSessionOnSuccess`（默认开）删除反思会话。
> 旧参数 `--recent`、`--conversation`、`--auto` 已删除：输入会报错并给出现用写法；反思不再跨会话。
> **`/dream` 自 0.5.0 起指梦游，不再是反思的别名**（见下一节）；`/reflection` 仍映射到 `/reflect`。

### 顶层命令：梦游

| 命令 | 参数 | 说明 |
|---|---|---|
| `/dream` | — | 梦游状态：开关、当前 run（层级／已花预算）、下次预计可触发时间、最近一次结果 |
| `/dream run` | `[--budget <tokens>]` | 立刻手动跑一次（不受闲置窗口／静默／压力条件限制，仍受开关与单实例锁约束）；`--budget` 只覆盖本次预算 |
| `/dream on` | — | 打开梦游开关；首次使用会进配置向导（层级、权限、窗口、预算） |
| `/dream off` | — | 关闭自动触发（正在跑的 run 不打断） |
| `/dream config` | — | 打开设置页的梦游分组 |
| `/dream note` | `<文本>` | 给下一次梦游留一条留言（作者＝用户；trim 后 1–2000 字符；每个 agent 队列上限 50 条，超限明确拒绝而不是截断）；成功回显 `note-xxxxxxxx` |
| `/dream notes` | — | 列出待处理留言（id／时间／作者／摘要；只读，回合进行中也可执行）；空队列明确提示 |
| `/dream note remove` | `<id>` | 删除一条留言（用户后悔时）；id 用 `/dream notes` 查看 |
| `/dream notes clear` | — | 直接清空队列并回显清掉的条数（不二次确认） |

> 一次 run 写在一个**隐藏会话**里：客户端能列出与查看，但**不能写入**（`input` 会被拒绝，`runtime_start` 也不会为一个隐藏会话起 runtime）。
> 留言只存在 harness home（`<harness home>/dream/notes/<agent>.jsonl`），不进记忆库、不进用量台账；主 agent 的 `DreamNote` 工具写同一个队列（普通会话作者＝`agent`，梦游内作者＝`dream`）。梦游在首轮读入留言，逐条在报告的「Notes 回应」里标记 `applied`（删除）/`not-applicable`/`needs-authorization`（保留并记录 `lastAttempt`）；留言优先级高于普通 tidy 项，但**不绕过权限与授权**。
> 自动触发需要显式配置（`/dream on` 是硬门）：闲置窗口（默认 22:00–07:00）内、用户静默 ≥30 分钟、记忆压力 ≥75,000 tokens 才评估；每天最多 6 次，触发之间有冷却。
> 预算＝「当前压力 × 系数（默认 0.8）」，单次上限默认 100,000 tokens；超出后先请求一次自动批准，仍超则以 `budget_exhausted` 收尾并把 handoff 写进运行报告（`maintenance/dream-report.md`）。

### 顶层命令：模型

| 命令 | 参数 | 说明 |
|---|---|---|
| `/model` | — | 切换模型 |

> 技能相关入口都在 `/skill` hub 里（见上）；`/skills` 旧名已收进去。

### 顶层命令：会话

| 命令 | 参数 | 说明 |
|---|---|---|
| `/new` | — | 新建会话（保留记忆） |
| `/fork` | — | 分叉当前会话 |
| `/btw` | `<问题>` | 分叉会话（只复制当前上下文，`inherited-context`）并问一个旁支问题 |
| `/resume` | `[conversation_id]` | 恢复历史会话 |
| `/cd` | `<路径>` | 切换本 TUI 会话的工作目录 |
| `/exit` | — | 退出会话 |

### 顶层命令：检索、诊断、页与帮助

| 命令 | 参数 | 说明 |
|---|---|---|
| `/search` | `[查询]` | 跨全部 agent 搜索消息 |
| `/doctor` | `[症状]` | 在当前会话里排查某个 agent 问题 |
| `/usage` | — | 打开用量页（总览 + 明细；明细含按来源分组的「Automated tasks」，反思等后台任务的成本在这里） |
| `/tabs` | — | 列出打开的 tab（Enter 切换，D 关闭） |
| `/close` | — | 关闭当前 tab |
| `/settings` | — | 打开设置页 |
| `/help` | — | 显示可用命令 |
| `/reload` | — | 重载设置与本地 mod（**不会**重载 app 的 TypeScript 源码） |

> `/usage`、`/tabs`、`/close`、`/settings` 是**全屏外壳**的页面命令；在追加式外壳里只回一行提示。切换外壳用 `/config experiments`。

### 已删除的名字（改用右边写法）

| 已删除 | 改用 |
|---|---|
| `/chdir` | `/cd <路径>` |
| `/reflection` | `/reflect` |
| `/set-max-context` | `/context limit` |
| `/profiles` | `/agent pinned` |
| `/link` | `/agent toolset` |
| `/unlink` | `/agent toolset` |
| `/conversations` | `/resume` |
| `/profile` | `/agent profile <save\|load\|delete\|usage> [名字]` |

---

## 四、几个容易踩的点

1. **`--help` 是最终依据。** 本文按当前源码整理，命令面会变；有疑问就跑
   `haruyuki <子命令> --help`。
2. **`/recompile` 会花钱。** 它使前缀缓存失效。想看有什么待应用，先 `/context pending`。
3. **改记忆前先 `haruyuki memory backup`。** 记忆是 git 仓，但快照比 `git reflog` 直观。
4. **密钥别走 argv。** `haruyuki secret set KEY VALUE` 会把值暴露在进程列表里，用 `--stdin`。
5. **`/reload` 救不了改源码。** 改了 app 的 TypeScript 文件必须重启进程；新增 slash 命令同理。
6. **`channels` 的改动不会自动生效。** `route add/remove`、`pair` 之后要重启 server 或用 WS 命令。
7. **`--disable-memory-guard` 是给单 agent 调试用的。** 它允许访问其他 agent 的记忆目录。
