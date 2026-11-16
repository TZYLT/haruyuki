# Haruyuki

English · [简体中文](README.md)

> [!WARNING]
> **AIGC disclosure and usage warning**
>
> Much of this project's **code and documentation was produced with AI assistance** (AI drafting, with
> review, decisions, and verification by the human maintainer). The commit history, [`NOTICE`](NOTICE),
> and [CONTRIBUTING.md](CONTRIBUTING.md) record the origin, reasoning, and verification of each change.
>
> - **It can be wrong**: AI-generated material may contain **logic errors, stale information, security
>   flaws, and similar risks**. This project is provided **"AS IS"**; review, test, and assess the risk
>   yourself before using or redistributing it. The developer is not liable for data loss or other damage
>   arising from the project's logic errors.
> - **Reuse and quotation**: if your jurisdiction or platform requires labelling AI-generated content,
>   please **keep this disclosure** when you quote, screenshot, or reuse this project's content.
> - **Not an official release**: this is not an official Letta, Inc. product and has not been reviewed,
>   tested, or endorsed by them (see [§8](#8-license-and-legal-notices)).
> - **If you find a problem**: report it on this project's [issue tracker](https://github.com/TZYLT/haruyuki/issues).
>   A `/maintenance feedback` report is written to a local log only; it is never sent there automatically.
> - I am currently the only developer, and I am working through the code by hand to review and clean it up.
>   Please bear with me — my time and ability are limited. If you would like to contribute, a pull request
>   on GitHub is very welcome. Thank you.

This fork is **not affiliated with, sponsored by, or endorsed by Letta, Inc.**; the names "Letta" and
"Letta Code" are used **only to describe the origin of the code**. Related brand marks and names are
neither used nor distributed (upstream's Brand Assets Exclusion). Legal notices live in [NOTICE](NOTICE),
third-party licences in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md); the infringement contact is in
[§8 → No affiliation, rights notices, and infringement contact](#no-affiliation-rights-notices-and-infringement-contact).

I (the developer) have tried my best to follow the licence terms the original project requires, but
oversights are inevitable given my limited ability. If this project infringes your rights, please do
contact me so we can resolve it.

2026.11: Because of my health, development has slowed and the project is now maintenance-first. I
still handle issues, but feature work — and therefore breaking changes — arrives more slowly, so
downstream users can keep following the project without much churn. Thank you for understanding, and
contributions are still welcome.

## 1. What this project is

**Haruyuki is a local-first, cost-conscious companion agent runtime — a heavily modified fork of `letta-code`.**

Haruyuki is an agent runtime that runs on **your own machine**. It asks you to sign in to nothing and keeps
no state anywhere else: everything is local and self-held.

Haruyuki treats an agent's memory, identity, and behaviour as **assets that evolve over the long term**: a
multi-layer, self-held memory system versioned as a git-backed file tree, with reflection agents running as
an independent background mechanism that organises your conversation memory. System prompts and tool lists
can be reloaded on demand, and context can be trimmed freely along topic boundaries — with your wallet in
mind.

We work on making both the experience and the cost better, and have introduced a great many new mechanisms
to that end.

### Goals

| Goal | What it means |
|---|---|
| **Companionship, not just a tool** | A single agent you live with over time: it remembers, has a stable self, and continues across sessions — not a question-answering window that starts from zero every time |
| **Cost-first design** | Every feature weighs cost first, aiming for the best balance between cost and experience |
| **Radical local self-holding** | State, memory, logs, and keys all live on your own filesystem; it works completely without any cloud service |
| **Unconstrained independent development** | A **complete separation** from upstream since `v0.34.2` (no upstream merges, no cherry-picks), so structural work is possible — for example tree-shaped memory, vector recall, and conversation-fork archiving |
| **Project discipline** | No mirroring of upstream documentation; every change relative to upstream is itemised in [CONTRIBUTING.md](CONTRIBUTING.md), and we try hard not to let the project rot |

### Highlights

| Highlight | Description |
|---|---|
| **Prefix freezing** | Changes to prompts, tools, or memory **never silently rewrite context already sent**, so you don't wake up to a terrifying bill; `/context pending` shows what is queued, `/recompile` applies it explicitly |
| **Topic trimming** | `/topic` marks a boundary; `/topic list`, `/topic search`, and `/topic show` look topics up and read one back; `/compact` **computes the overview and cut points first and trims only once you pick** (nothing touches disk before that; cancel and failure write nothing), instead of dropping the tail proportionally |
| **Memory as a file tree** | MemFS: all context (including memory blocks) is tracked by git — diffable, revertible, and pushable to your own remote |
| **Passive memory** | **Reflection rewritten**: reflection runs as a hidden session on the current context, adds only one task message, and writes the memory repository directly, so it no longer produces conflicting commits; `/reflect`, `/dream`, and `/memory config` control triggers and the time limit; the TUI's `/usage` detail now shows reflection cost under "Automated tasks" |
| **Vector recall** | The second arm of passive recall: a built-in ONNX model or your own OpenAI-compatible / Ollama endpoint embeds earlier conversations and memory files, so passages are found **by meaning** rather than by literal match, then fused with the lexical arm. Incremental background builds, silent fallback to lexical, cancellable and degradable throughout; **off by default**, and the first enable walks a four-step wizard. The agent can also query its own index with the read-only `RecallSearch` tool |
| **Dreaming** | It automatically organizes memories during idle time to prevent the memory library from accumulating clutter.  |
| **Local backend** | A single backend mode (`--backend local`): agent, conversations, memory, and transcripts all live on this machine |
| **Multi-agent** | Any agent can act as another agent's subagent (including built-in subagents such as fork and recall) |
| **Channels and a local server** | `haruyuki server` provides a local app-server, WebSocket, and Slack/Telegram channels |
| **Whole-machine snapshot** | `haruyuki export` writes one `.hryk` package of everything this machine holds, and `haruyuki import` restores it: validate first, back up automatically, roll back on failure. Cross-platform is **not** guaranteed yet, and you must keep your own backup before operating |
| **Fully local diagnostics** | No telemetry; crashes, boundary errors, and `/maintenance feedback` are written to local logs only |

## 2. What changed relative to upstream

> **This is only a summary. The itemised list of changes (with the reasoning and trade-offs behind each)
> lives in [CONTRIBUTING.md](CONTRIBUTING.md#相对上游的改动清单) (Chinese).**

1. **Cloud features removed wholesale**: the Letta Cloud backend and login, teleport, remote-computer and
   environment routing, hosted sandboxes, hosted schedules, shared memory, usage and quota switching, and
   the cloud-dependent feature skills.
2. **Outbound paths cut**: telemetry and third-party error/feedback reporting are gone; diagnostics are
   written to local log files instead.
3. **Renames**: the package name, the executable, the config directory (`~/.haruyuki`) and the environment
   variable prefix (`HARUYUKI_*`). Only eight names that are bound to the upstream SDK contract
   **deliberately keep the `LETTA_` prefix**.
4. **Brand and assets held by the fork**: its own palette and mark; the upstream ASCII art on the OAuth
   callback page has been removed and replaced with the fork's own mark, and the bundled default avatar has
   been replaced with an original image.
5. **Mechanism changes and additions**: prefix freezing, topic trimming, background reflection, the local
   backend and memory sync, vector recall, and more (see the highlights table above).
6. **Documentation held by the fork**: no mirroring of upstream documentation text; this README plus
   [CONTRIBUTING.md](CONTRIBUTING.md) and [NOTICE](NOTICE) are the authoritative explanation.

## 3. Install

Requirements: **Bun ≥ 1.3.2** (to build) and **Node ^22.23.4 || ^24.22.1 || ^26.12.1** (to run the built artifact).

### Option 1 — build from source

```bash
git clone <this repository>
cd Haruyuki
bun install
bun run build        # produces haruyuki.js at the repo root (gitignored)
node ./haruyuki.js   # start the interactive UI
```

> The build output is a **single-file bundle** (~15.9 MiB) with production dependencies inlined; it also emits
> `--version` should print `0.7.0 (Haruyuki)`. The number comes from `package.json`'s `version` and is **inlined at build time**, so
> changing it requires a rebuild. Model weights and the ONNX runtime are **not** in the package; they are
> downloaded the first time vector recall is enabled.

### Option 2 — the npm package (recommended)

```bash
npm install -g haruyuki         # or npx haruyuki
npm install -g haruyuki@beta    # pre-release
```

> The `haruyuki` package on npm is published by this fork's maintainer and is **not** an official Letta,
> Inc. release. It ships `LICENSE`, `NOTICE`, `THIRD-PARTY-NOTICES.md`, and `CONTRIBUTING.md` (the change
> list).

### The short name `hryk`

The CLI answers to **both** `hryk` and `haruyuki`; the two are equivalent and behave identically, and
user-facing text always prints the long name. Whether the short name is *available* depends on how you
installed it:

| How you installed | Commands you get |
|---|---|
| Built from source, or installed from the packaged tarball | `haruyuki` **and** `hryk` |
| `npm install -g haruyuki` (the registry) | **`haruyuki` only** |

npm generates a global command from the **package name in the registry**, and this package is named
`haruyuki` there, so only the `haruyuki` shim is created. A separate `hryk` package was designed and
built, but the registry **rejected the name as too similar to existing packages** (403, conflicting with
`hoek` and others), so the short name is not offered through the registry.

## 4. Quick start

- Connect a model API:

```bash
haruyuki connect openai        # or anthropic / z.ai / etc.; you will be prompted for an API key
# or use /config connect inside a session
```

- Start it up:

```bash
haruyuki                                      # interactive TUI: resume this project's last conversation
haruyuki --new-agent --personality tutorial   # create a tutorial agent
haruyuki --new                                # new conversation (keeps agent memory)
haruyuki -p "describe yourself in one sentence" --output-format json   # headless, with stats
```

Inside an interactive session, start with `/help`, `/memory init` (initialise memory), `/model` (switch model),
`/skill` (lists skills), and `/doctor`.

**To learn how to use it**: have the agent use the bundled `haruyuki-guide` skill. It explains how
this build works and why, reading the reference documents shipped with it rather than guessing from
memory.

[Common commands reference (Chinese)](https://github.com/TZYLT/haruyuki/blob/main/docs/commands.zh-CN.md)

## 5. Known limits and potential problems

### Known limits

| Item | Notes |
|---|---|
| Reflection | Automatic reflection now runs **on compaction** on every platform (the Windows environment-variable gate is gone). A run longer than `reflectionTimeoutMinutes` (default 3) is aborted and **its uncommitted memory changes are discarded** (backed up first as `refs/letta-backup/*` plus a patch, but there is no one-click restore entry). While a run is active, Edit/Write/ApplyPatch against memory are rejected; Bash is not blocked |
| Compaction | While the summarizer runs (`preparing`) the cut-point picker owns the keyboard, so those tens of seconds take no input (Esc exits and hands it back); the byte-identical prefix has only been verified against the local stub provider (Anthropic / OpenAI-Responses / Fable-shaped probes not run); the topic index takes no cross-process lock, so two processes refreshing different conversations can lose the other's merge — the next refresh or query heals it |
| Sandboxing | Kernel-level filesystem sandboxing is available only on macOS (seatbelt) and Linux (bwrap); **Windows has no kernel backend** (a code fact — see `src/sandbox/availability.ts`), so the cross-agent memory fence falls back to a static path guard |
| Vector recall | **Off by default**; the first enable downloads the runtime (the wizard estimates ~115 MB) and a model (from ~24 MB for `bge-small-zh-v1.5` up to several hundred MB for `bge-m3` / `Qwen3`), after which it works offline. The index is a **derived cache**: it is not part of a `haruyuki export` snapshot, and deleting a conversation or agent deletes its vectors. `int8` native IVF recall / p95 still needs a large-corpus real-machine run |
| Embedding backends | Three built-in ONNX models, default `bge-small-zh-v1.5`; `bge-m3` / `Qwen3-Embedding-0.6B` are experimental with unpinned sha256 manifests (the wizard verifies by size and says so). External endpoints accept only `https://` or loopback `http://`; **a remote endpoint sends the query text out every turn**, and the status face says so |
| GPU and platforms | Only the **index build** on Windows can try DirectML (falling back to CPU on failure); **queries always run on the CPU**; Linux CUDA is not in this release; Intel Macs cannot install the ONNX runtime (no `darwin-x64` binary) |
| Legacy flags | `--computer`, `--no-wait`, `--memfs-startup` and similar are still in the help output (upstream compatibility surface); this fork does not promise their cloud semantics work |
| Multiple platforms untested | This project is developed on Windows and I have no other machines to test on. If you hit a problem, please open an issue |

### If you don't like the new TUI, or cannot start it

Turn the full-screen shell off — that is the new TUI with tabs and mouse clicks — or roll back to the
old version.

To get the old **append-style** shell back: run `/config experiments` and turn **full-screen TUI** off. It takes
effect on the **next start**. With it off you get **compatibility mode**: the command set, the keys and
the output semantics are the ones from before the new shell.

If compatibility mode does not run for you either, roll the whole version back and install the old one.
Config, memory and conversations live in `~/.haruyuki` and do not need to move; installing `0.2.1` is
enough. If you are willing, opening an issue helps us improve compatibility.

## 6. Roadmap and contributing

The project is under active development with a large backlog of changes queued. If you disagree with
something or want to contribute, a pull request is very welcome.

**To do:**
- [x] Prefix freezing → raise cache hit rate and cut cost substantially
- [x] Topic markers → freer context trimming
- [x] Compaction rework → see the overview and cut points before deciding what to trim (including topic lookup and read-back)
- [x] Passive memory recall → improve answer accuracy (the effect on cost, short or long term, is not yet clear)
- [ ] Active conversation tree → a continuous, unified conversation experience
- [x] Redesign the TUI (still polishing the details)
- [ ] Network access and a web UI
- [x] A stable "dreaming" mechanism → a little extra spend on memory upkeep and on finishing leftover small tasks. It remains to be further verified.
- [ ] Stable personality and conversational style
- [x] Vector-embedding-enhanced retrieval → It's ultimately better than keyword matching. The specific improvement can only be felt through practical use

### Version history at a glance


The itemised detail, with the reasons behind each change, is in [`CHANGELOG.md`](CHANGELOG.md).
**A `-` means that version number has no matching package on npm** — either it was never published,
or the change was not mature enough to be worth using. So the table doubles as a growth chart: the
rows you can actually install today are the ones with a package.

The last four rows are the **`-better` lineage**: after the split this project first kept upstream's
version numbers and only later restarted at `0.1.0`. Those numbers are **larger than `0.1.0` but
older in time**, and they record what changed **relative to the original project**.

| Version | On npm | What changed, and why you would care |
|---|---|---|
| `0.7.0` | - | **Upstream/downstream sync and a security batch**: fills the desktop app-server protocol (pending context, topic list/mark, hourly usage buckets, read-only permission rules, `--ws-url-file`), lands the security batch (path expansion and escapes, `env` read-only classification, secret redaction, required-argument validation), moves `pi-ai` to 1.5.2, and adds subagent inheritance/messaging, CodeMode, scripted Monitors, Workflow budgets and recall dedupe. |
| `0.6.0` | + | **Vector recall**: Add vector embeddings for recall and search to enhance recall efficiency. |
| `0.5.1` | + | **TUI display and operation pass**: some TUI operations improved, conversation-switching tabs and command completion added, and known issues fixed along the way. |
| `0.5.0` | + | **Dreaming**: The agent organizes its memories during idle time to maintain a stable and tidy memory library. Please use this experimental functions with caution. |
| `0.4.5` | + | **Resident scheduling**: The entire scheduling task system has been rewritten to automatically launch scheduled tasks when the software is not running, ensuring that timed tasks can truly execute on schedule, provided the computer remains powered on. |
| `0.4.4` | + | **Compaction rework**: Enable automatic processing of abstracts and topic tags before compression, making topic-inspired compression truly practical and providing queries for topics and corresponding original texts. |
| `0.4.3` | + | **Reflection rewritten**: reflection now runs as a hidden session that writes memory directly, so it no longer produces conflicting commits; The TUI display section will undergo beautification in the future. |
| `0.4.2` | + | **Data export and import**: snapshot-style export and import of all data. Cross-platform is not guaranteed yet; back up your data before you start, in case something goes wrong |
| `0.4.1` | + | **Hidden sessions**: sessions that run automatically are hidden automatically |
| `0.4.0` | + | **Prompt work and a collapsed command surface**: every command name now lives in a hub, and the agent prompts are specialised and tuned. The only **breaking change** in this version |
| `0.3.1` | + | Fixes known TUI problems and improves the interactive experience. |
| `0.3.0` | + | **A full TUI upgrade**: the TUI becomes a full-screen shell with mouse clicks and tabs, plus settings and usage pages |
| `0.2.1` | + | Fixes known problems and updates the documentation |
| `0.2.0` | + | **Passive recall**: every question searches your past conversations and memory files and brings the relevant passages into the current turn, so answers fit your history better; the effect on cost, short or long term, is not yet clear |
| `0.1.3` | + | Adds `hryk` as a shortcut input, fully equivalent to `haruyuki` |
| `0.1.2` | - | Internal changes only, following the repository rename; nothing a user would notice |
| `0.1.1` | + | Fixes known problems around compression, and generates the command list so it can never go stale |
| `0.1.0` | - | **Becoming independent**: renamed to Haruyuki, config directory and environment variables renamed, cloud features removed — from this point the project is fully local and independent. |
| `0.36.2-better` | - | Cuts the cloud links and telemetry for good: no more sending feedback or error reports to the original project's cloud service. |
| `0.36.1-better` | - | Fixes a change to one model setting wiping the other settings for that conversation |
| `0.36.0-better` | - | **Topic trimming** replaces upstream's proportional auto-compaction: every path that rewrote history automatically is removed, and you choose where context is cut at a topic boundary, squeezing the cost a little further |
| `0.35.0-better` | - | The first release: **prefix freezing** — within a session nothing recompiles or appends behind an already-sent context, so the same context is never billed twice, cutting cost substantially |

## 7. Your data, logs, and privacy

- All agent state, memory, and transcripts live in `~/.haruyuki` (or wherever `HARUYUKI_HOME` points) and
  in your own provider account; this project **never** reports telemetry and **never** sends diagnostic
  content to a third party.
- Vector recall's index lives in `~/.haruyuki/recall-vectors/`, and models and the ONNX runtime are cached in
  `~/.haruyuki/cache/embedding/`; both are **derived data** and are excluded from `haruyuki export` snapshots.
  The first enable fetches models from hf-mirror / Hugging Face / ModelScope and the runtime from
  npmmirror / npmjs — that is a **download**, not a report.
- **Warning!** If you configure a **remote** embedding endpoint, passive recall sends the query text to it on every turn; built-in models and loopback endpoints stay off the network.
- Crash/boundary-error logs and `/maintenance feedback` reports are written to local files (`~/.haruyuki/logs/`).
- `haruyuki memory backup` takes a snapshot before you touch memory, and the memory directory is itself a
  git repository, so every change has a commit — see
  [the common commands reference (Chinese)](https://github.com/TZYLT/haruyuki/blob/main/docs/commands.zh-CN.md).
- The eight `LETTA_*` environment variables shared with upstream only affect the reading of **local paths
  and provider credentials**; they cause no outbound calls.

## 8. License and legal notices

### License

This project is licensed under the **Apache License 2.0** — see [LICENSE](LICENSE).
That file is the upstream text, redistributed verbatim, and it contains two parts that must be kept:

1. `Copyright 2025, Letta authors` — the upstream copyright line;
2. the **Brand Assets Exclusion** — the Letta name, Letta Code name, logo, wordmark, **images**, and **ASCII
   art** are explicitly **not** licensed under Apache-2.0 and may not be used in derivative works without
   written permission from Letta, Inc.

### This is a modified version

This repository is a **derivative work** of `letta-code`; its source files have been changed, and the change
list is in [CONTRIBUTING.md](CONTRIBUTING.md#相对上游的改动清单). As required by Apache-2.0 §4(b), the
**repository-level "changed files" notice** lives in [NOTICE](NOTICE) and in this section rather than being
repeated in every individual file.

Upstream ships **no** `NOTICE` file; the one in this fork is added by the fork and must be kept by downstream
recipients.

**Scope of the copyright claim**: this fork claims copyright **only over its own additions and
modifications** (`Copyright 2026 TZYLT`), never over the repository as a whole; the upstream portions remain
`Copyright 2025, Letta authors`. The claim rests on **the maintainer's intellectual contribution** —
architecture and design, selection and arrangement, review and correction. AI is a tool in this project and
**does not waive any right**; the AIGC disclosure is a labelling statement, not a disclaimer. See
[NOTICE](NOTICE) §1, "Scope of the copyright claim".

### Third-party components

`haruyuki.js` is a single-file bundle that inlines most production dependencies. Every inlined package's
license text, its copyright line, the result of the NOTICE-file scan over the closure, and the **non-npm**
third-party material — the three external system prompts under
[`src/agent/prompts/`](src/agent/prompts/README.md) (Claude Code, Codex CLI, and Gemini CLI) collected for
benchmarking — are itemised in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md); that file is generated by
`node scripts/generate-third-party-notices.cjs`, so regenerate it whenever dependencies change.

The `@letta-ai/*` packages inside the dependency closure are published by Letta, Inc. as separate npm
packages; the assets they ship are not part of this project's distribution.

### Trademarks and brand assets

"Letta", "Letta Code", and the Letta logo are trademarks and/or brand assets of Letta, Inc. They are used
here only to identify the origin of the code (nominative use) and to satisfy Apache-2.0's attribution
requirements. Using this project grants you no rights to the Letta marks.

To comply with the Brand Assets Exclusion, this fork **neither uses nor distributes** any Letta logo,
wordmark, brand image, or brand ASCII art.

### No affiliation, rights notices, and infringement contact

This project is independently maintained by a third party (TZYLT, `TZY143@126.com`) and has **no affiliation,
partnership, sponsorship, or endorsement relationship with Letta, Inc.** Upstream provides no warranty and
no support for anything in this fork.

This fork is a third-party modified version of `letta-code`. If you are a rights holder and believe that any
content in this repository infringes your rights, please write to:

> **TZY143@126.com**

To speed things up, please include:
- who you are and the rights you rely on;
- the exact location of the material (file path, line number, or URL);
- what you would like us to do (remove, replace, add attribution, …).

We will **act promptly once the claim is verified**: remove or replace the material, or point to a
verifiable licence. Pending clarification, the affected files can be taken down first. This fork does **not**
mirror any `docs.letta.com` documentation text and does not use any Letta brand asset — if something was
missed, tell us and we will handle it the same way.

### Disclaimer

The software is provided **"AS IS"**, without warranty of any kind. You are responsible for your model
provider's terms and costs, for your own data compliance, and for the behavioural differences between this
fork and upstream.

## 9. Upstream and credits

Haruyuki is derived from [letta-code](https://github.com/letta-ai/letta-code), built by the authors of
[MemGPT](https://arxiv.org/abs/2310.08560) and [sleep-time compute](https://arxiv.org/abs/2504.13171) (now
called "dreaming"). Upstream code is licensed under Apache-2.0, and this fork is grateful for it. Apart from
attribution and technical identifiers, this project has no relationship with upstream.

Friend links: [an unofficial Haruyuki desktop client for macOS](https://github.com/QianXiquq/haruyuki-desktop) — please support it.

Once again, thank you to every user and developer for your support and trust. I am sorry for whatever
the project still gets wrong, and thank you for bearing with me.
