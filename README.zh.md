# dsh-headless-mcp

**给任何 agent 一个 DeepSeek 执行器。**

[English](README.md) | 中文

一个很小的 MCP server：把编码任务交给 **DeepSeek Harness（DSH）** 的 headless 会话执行。
不需要 DSH 桌面端、不需要 web host、不需要安装 DSH 插件——只要 Node 和模型 provider 凭据
（默认 DeepSeek；DSH 也可配置 Anthropic、OpenAI 或自定义网关）。
DSH 运行时自动解析：有本地 `dsh` 就用本地，否则通过 `npm exec` 拉取钉住版本的
`@deepseek-ai/dsh`。

[![CI](https://github.com/Stormlittleliu/dsh-headless-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Stormlittleliu/dsh-headless-mcp/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/dsh-headless-mcp.svg)](https://www.npmjs.com/package/dsh-headless-mcp)
[![license](https://img.shields.io/npm/l/dsh-headless-mcp.svg)](LICENSE)

> 社区项目，非 DeepSeek 官方产品。它使用 DSH 公开的 headless profile；
> agent、工具、技能、权限都由 DSH 提供，这里不重复实现。
> 运行时策略（自构建 / 预构建 / 内嵌回退）：
> [RUNTIME-STRATEGY.md](https://github.com/Stormlittleliu/dsh-headless-mcp/blob/main/RUNTIME-STRATEGY.md)。
> 阶段化执行计划：
> [EXECUTION-PLAN.md](https://github.com/Stormlittleliu/dsh-headless-mcp/blob/main/EXECUTION-PLAN.md)。

## 为什么需要它

DSH 已经有很好的 MCP 桥，比如
[`dsh-as-mcp`](https://github.com/xiseliuli/dsh-as-mcp)、
[`harness-relay-mcp`](https://github.com/tonytanglab/deepseek-harness-relay-mcp) 和
[`deepseek-harness-for-codex`](https://github.com/Seann0824/deepseek-harness-for-codex)。
它们运行 DSH **Host**，并把**可见会话**展示在 UI 里——有人盯着屏幕时，这是正确的工具。

`dsh-headless-mcp` 面向另一种情况：planner 或 agent 在 **CI、服务器、容器**里需要一个
DeepSeek 执行器，而没有 DSH 桌面端/web host 在跑。

- **Headless**：每次调用 spawn `dsh --profile headless`，可续会话。
- **小**：一个 npm 包、两个运行时依赖、无构建步骤。
- **规划/执行契约**：plan JSON schema、scout 上下文包、独立验收。
- **可观测**：本地 usage ledger 记录哪些 agent 在用 DSH、怎么用、花了多少。
- **可审计**：transcript 可回放推理、工具调用和结果。
- **代理友好**：代理变量传到子进程时，DSH 的代理策略生效。

## 快速开始

```bash
npx -y dsh-headless-mcp
```

以 stdio 启动 MCP server，接到任意 MCP 客户端：

### Codex

```toml
# ~/.codex/config.toml
[mcp_servers.dsh_headless]
command = "npx"
args = ["-y", "dsh-headless-mcp"]
tool_timeout_sec = 3600
startup_timeout_sec = 30
default_tools_approval_mode = "approve"
```

重启 Codex 后，让它“通过 dsh-headless-mcp 把实现交给 DeepSeek”。

### Claude Code / Cursor

```json
{
  "mcpServers": {
    "dsh-headless": {
      "command": "npx",
      "args": ["-y", "dsh-headless-mcp"]
    }
  }
}
```

更多配置见 [examples/](examples/)；`skills/` 目录包含：

- [plan-exec](skills/plan-exec/SKILL.md)：planner/executor 分工；
- [staged-parallel-plan](skills/staged-parallel-plan/SKILL.md)：阶段化模块计划、
  依赖审计、契约优先的并行 subagent 执行，并在长任务上显式再拆分。

## 一个内核，多个插件生态

同一个 MCP server 会生成每个插件系统的“分身”，这样 agent 在 Codex、Claude Code、
Cursor 或通用 Agent Plugins 格式里浏览时，不需要先知道 npm 包名也能找到并安装。

| 生态 | 安装 |
|---|---|
| Codex 插件 | `codex plugin marketplace add Stormlittleliu/dsh-headless-mcp`<br>`codex plugin add dsh-headless-mcp@dsh-headless` |
| Claude Code 插件 | `claude plugin marketplace add Stormlittleliu/dsh-headless-mcp`<br>`claude plugin install dsh-headless-mcp@dsh-headless` |
| Cursor | 在 <https://cursor.com/marketplace/publish> 提交仓库，或本地加载 `integrations/cursor` |
| 通用 Agent Plugins | 让兼容客户端指向 `integrations/agent-plugins` |
| 任意 MCP 客户端 | 使用上面的 `mcpServers` 配置 |
| DSH 生态 | 不需要插件；直接用 `dsh-headless` CLI / MCP 配置 |

仓库根目录放 marketplace 清单（`.agents/plugins/`、`.claude-plugin/`、`.cursor-plugin/`）。
这些分身由一份元数据生成：

```bash
npm run integrations:build
npm run integrations:check
```

布局和新增生态的步骤见 [integrations/README.md](integrations/README.md)。

## 工具

| 工具 | 作用 |
|---|---|
| `dsh_execute` | 执行一个自包含任务；可续 `session_id` |
| `dsh_run_plan` | 校验并执行 plan，可选跑验收命令 |
| `dsh_scout` | 只读侦察，返回有界的 `CONTEXT.md` |
| `dsh_sessions` | 列出持久化的 headless 会话 |
| `dsh_transcript` | 把会话/运行渲染成可读 markdown |
| `dsh_usage` | 查询本地 usage ledger（按 agent/tool/day） |
| `dsh_auth` | 检查/说明模型 provider 凭据配置，不返回凭据本身 |
| `dsh_models` | 查看当前 profile 的默认模型和已配置模型列表 |
| `dsh_runtime` | 查看 DSH 后端或 bootstrap 钉住版本的运行时 |
| `dsh_doctor` | 检查 dsh、凭据、权限、代理、ledger |

## 执行预览（可选 opt-in）

`dsh-headless-mcp@0.2.4` 还提供可选的 stdio 二进制 `dsh-headless-execution`：

```bash
npm exec --yes --package=dsh-headless-mcp@0.2.4 -- dsh-headless-execution
```

它读取所有者编写的 `DSH_EXECUTION_CONFIG`，提供监督任务工具
（`dsh_start` / `dsh_status` / `dsh_cancel` / `dsh_resume`）、`dsh_batch`、
`dsh_program` 和只返回计划的 `dsh_allocate`；验收命令固定，带有时限，并在确定
验收失败后最多修复一次，还可选启用 native PTC。默认 server/CLI 和现有工具
保持不变；默认安装和执行预览都不依赖 DSH 桌面端。可选桌面执行器
（`dsh_desktop_send` / `dsh_desktop_execute` / `dsh_desktop_result`）仅在配置
`DSH_DESKTOP_URL` 和有效的 `DSH_DESKTOP_TOKEN` 时注册，并且需要可选的 0.1.1
桌面 host（0.1.0 仅支持发送）。详见
[docs/execution-preview.md](docs/execution-preview.md)。

## Plan → execute → verify

`dsh_run_plan` 接受 planner 产出的 JSON：

```json
{
  "goal": "给 list 接口加分页，保持响应结构不变。",
  "steps": [
    { "id": 1, "title": "改 handler", "action": "读 src/list.ts，加入 offset/limit 解析……", "files": ["src/list.ts"] },
    { "id": 2, "title": "加测试", "action": "覆盖默认、仅 limit、仅 offset、越界四种情况。", "files": ["test/list.test.ts"] }
  ],
  "acceptance": ["npm test -- list"],
  "risks": ["现有调用方可能依赖完整响应体。"]
}
```

执行器把 plan 当权威并报告偏离；`acceptance` 只作为执行器提示。要独立验收需显式
传 `verify`：server 在运行成功后执行该命令，不会自行执行 `plan.acceptance`。

## Usage ledger

每次 execute/scout 追加一行到 `~/.dsh-headless/ledger.jsonl`：

```json
{
  "schema": "dsh-headless-mcp/ledger/v1",
  "ts": "2026-11-29T...Z",
  "agent": { "name": "Codex", "version": "0.167.0" },
  "tool": "dsh_run_plan",
  "cwd": "E:\\repo",
  "permission": "workspace-write",
  "taskHash": "sha256:...",
  "taskChars": 4200,
  "sessionId": "session-...",
  "outcome": "ok",
  "wallSeconds": 99,
  "usage": { "inputTokens": 0, "outputTokens": 0 },
  "verify": { "ok": true, "exitCode": 0 },
  "runDir": "~/.dsh-headless/runs/..."
}
```

让 agent 调 `dsh_usage`，就能回答“哪些 agent 在用这个 DSH、跑什么、成功率多少、
token 花在哪”。CLI 同样可用：

```bash
npx -y --package=dsh-headless-mcp dsh-headless usage summary
npx -y --package=dsh-headless-mcp dsh-headless usage events --limit 20
```

隐私默认值：

- 默认**不存任务正文**，只存 SHA-256 和长度。
- `DSH_HEADLESS_LOG_TASKS=1` 才存 500 字符的脱敏预览。
- ledger 只写本地，不发遥测。
- 凭据永不落盘。

格式见 [docs/ledger.md](docs/ledger.md)，并提供开放 JSON Schema。

## 要求

- Node.js **>= 22.19** 运行 bridge；自动 npm bootstrap 需要 **>= 24.9**
  （`@deepseek-ai/dsh` 的 engines）。Node 较旧时请用 `DSH_CLI` 指向本地 DSH。
- 不需要手动安装 DSH：优先用本地 `dsh`，否则首次调用通过 `npm exec` 拉取钉住版本。
- 一个**模型 provider 凭据**：默认 DeepSeek，也可以在 DSH 的 active profile 中配置其它 provider；
  见 [API Key](#api-key)。

解析顺序：`--dsh-cli` / `DSH_CLI` → 常见安装路径 → PATH 上的 `dsh` → 固定版本的
npm bootstrap。

## API Key

本包**不内置任何模型 provider 凭据**。DSH 本身支持 DeepSeek、Anthropic、OpenAI、
Moonshot/Kimi、Z.AI/GLM、Gemini，以及自定义 OpenAI-compatible / Anthropic / Gemini 网关。
provider 和 model 由 **active DSH profile** 决定（`DSH_HEADLESS_PROFILE`，默认 `headless`），
bridge 不硬编码模型。

第一次执行前必须由用户提供对应 provider 的凭据。缺失时
`dsh_execute` / `dsh_run_plan` / `dsh_scout` 会返回 `needs_api_key: true` 和配置步骤，
agent 应调用 `dsh_auth` 并提示用户；服务启动时也会在 stderr 打印明确警告。

常见方式：

1. **DSH 凭据文件（推荐）**：`~/.dsh/.credentials.yaml` 的 `refs:` 下写入
   `DEEPSEEK_API_KEY: sk-...` 或 `ANTHROPIC_API_KEY: sk-ant-...` 等。
2. **Provider 环境变量**：
   ```powershell
   $env:DEEPSEEK_API_KEY = "sk-..."      # DeepSeek
   $env:ANTHROPIC_API_KEY = "sk-ant-..." # Anthropic
   $env:OPENAI_API_KEY = "sk-..."        # OpenAI
   ```
3. **在 DSH profile 中配置自定义 provider**：在
   `$DSH_HOME/profiles/<profile>/cordis.patch.yml` 中给 provider 加
   `apiKeyEnv: YOUR_KEY_ENV`，然后设置该环境变量；profile 不是 `headless` 时用
   `DSH_HEADLESS_PROFILE` 指定。
4. **MCP 客户端 env**：Codex 用 `[mcp_servers.dsh_headless.env]`；
   Claude/Cursor 用 `env`；VS Code 用 `dshHeadless.env`。

检查：

```powershell
npx -y -p dsh-headless-mcp dsh-headless auth status
npx -y -p dsh-headless-mcp dsh-headless models
```

标准 headless profile 默认是 **`deepseek-official` / `deepseek-flash`**。
`dsh_models` / `dsh-headless models` 读取组合后的 DSH profile，列出默认模型和已配置的
provider 模型。可以用 `DSH_MODEL`（非默认 provider 时配合 `DSH_PROVIDER`）为单次运行
覆盖模型；bridge 会生成临时 `agent-default-model` patch 传给 DSH。

凭据只会注入 DSH 子进程（有 DeepSeek key 时注入 DeepSeek key），不写日志、不写 ledger、
不会被 `dsh_auth` 返回。各 provider/客户端示例见 [docs/api-key.md](docs/api-key.md)。

## 配置

| 环境变量 | 默认 | 含义 |
|---|---|---|
| `DSH_CLI` | 自动 | `dsh`/`dsh.cmd` 路径 |
| `DSH_HOME` | `~/.dsh` | DSH home（凭据、会话） |
| `DSH_HEADLESS_PROFILE` | `headless` | 使用的 DSH profile（决定 provider/model） |
| `DSH_MODEL` | DSH 默认（`deepseek-flash`） | 为当前进程覆盖模型 |
| `DSH_PROVIDER` | 设置 `DSH_MODEL` 时默认 `deepseek-official` | `DSH_MODEL` 对应的 provider |
| `DEEPSEEK_API_KEY` | 从 DSH 凭据读取 | DeepSeek 凭据；见 [API Key](#api-key) |
| `DSH_HEADLESS_HOME` | `~/.dsh-headless` | runs 与 ledger 根目录 |
| `DSH_HEADLESS_RUNS` | `$DSH_HEADLESS_HOME/runs` | 每次运行的日志 |
| `DSH_HEADLESS_LEDGER` | `$DSH_HEADLESS_HOME/ledger.jsonl` | usage ledger |
| `DSH_HEADLESS_LOG_TASKS` | 未设置 | `1` 存脱敏任务预览 |
| `DSH_HEADLESS_CLIENT` | 自动 | MCP 外的调用者名称 |
| `DSH_HEADLESS_BOOTSTRAP` | 启用 | `0` 关闭 npm 运行时 bootstrap |
| `DSH_HEADLESS_FORCE_NPX` | 未设置 | `1` 忽略本地 dsh，强制走 npm |
| `DSH_HEADLESS_RUNTIME_DIR` | `~/.dsh-headless/runtime` | 预构建运行时缓存 |

代理变量（`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`）传到子进程时，DSH 会遵循。
MCP 客户端常会清洗子进程环境；需要时在 server 配置里显式传。

## 安全

DSH 使用你传入的权限预设（默认 `workspace-write`）。执行器是该工作区内的自主 agent，
可以改文件、跑命令；不要指向你不允许 agent 修改的目录。

server 只在有 DeepSeek 凭据时把 `DEEPSEEK_API_KEY` 注入子进程；其它 provider 的 key
留在继承的环境变量或 DSH profile 中，不记录、不写 ledger、不由 `dsh_auth` 返回；
bridge 只走 stdio，不监听端口。详见 [SECURITY.md](SECURITY.md)。

## 兼容性

- DSH 0.2.x headless profile
- Windows / macOS / Linux
- 支持 stdio 的 MCP 客户端（Codex、Claude Code、Cursor、自定义）
- 默认 headless 路径不使用 DSH 插件 API 或私有服务，只用公开 `dsh` CLI；
  可选桌面桥接会访问本地配置的 Cordis host

## 和同类项目的关系

| | dsh-headless-mcp | dsh-as-mcp | harness-relay-mcp | dsh-exec |
|---|---|---|---|---|
| 需要 DSH Host | **否** | 是 | 是 | 桌面端 |
| MCP server | **是** | 是 | 是 | 否（CLI/HTTP） |
| DSH UI 可见会话 | 否 | 是 | 是 | 是 |
| 跨 agent usage ledger | **是** | 单会话 | 部分 | 否 |
| 适合 | CI、远程、headless agent | 本地可见工作 | 控制平面 | 终端 + 侧边栏 |

## 开发

```bash
npm install
npm test
npm run check
npm run pack:check
```

测试使用 mock `dsh` CLI，不需要 API Key，也不需要网络。

## License

MIT。与 DeepSeek 官方无关。“DeepSeek Harness”/“DSH”指上游项目
<https://github.com/deepseek-ai/deepseek-harness>。
