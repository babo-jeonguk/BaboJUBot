English | [한국어](README.ko.md)

# BaboJUBot

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js: >=24.20 <25](https://img.shields.io/badge/Node.js-%3E%3D24.20%20%3C25-339933.svg)](https://nodejs.org/)

> Autonomous AI research teams with human governance and observable workflows.

BaboJUBot turns complex research goals into executed, verified results using autonomous AI research teams.

For each research objective, BaboJUBot creates an independent research organization led by an autonomous **Research Lead** and specialized **Worker agents**. From hypothesis formulation and experimental validation to structured reporting, the AI team conducts research autonomously while keeping you in full control through critical approval checkpoints.

---

## Key Features

- **Goal-Oriented AI Organizations**: Spin up a dedicated AI team for each research objective with scoped memory, context, and workspaces. Workspace boundaries follow provider instructions by default, with optional Docker container isolation.
- **Human-in-the-Loop Governance**: Retain full control over key decisions. The AI team formulates an initial plan, staffing, and environment specifications, but research begins only after your approval. Optional per-organization approval policies can govern additional actions, and final completion is always determined by you.
- **Visual Research Map**: Track research progress on a live, interactive graph combining a primary parent tree with cross-cutting auxiliary connections. Watch hypotheses branch, connect, or be reversibly pruned as evidence accumulates.
- **Real-Time Steering & Chat**: Jump into conversation with the Research Lead directly in the web dashboard. Queue upcoming instructions, steer in-flight execution when supported by the provider, or interrupt and redirect immediately.
- **Durable Research Artifacts**: Access structured Markdown reports, summaries, code, and data files generated during research. File artifacts preserve their captured bytes even if the source file changes, rendering Markdown and text inline alongside rich metadata for other formats.
- **Observable Dashboard**: Real-time event streams provide visibility into recorded agent activities, active runs, per-organization metrics, and per-run token usage and estimated costs as reported by the provider.

---

## Quickstart

### Prerequisites

- **Node.js**: 24.x, 24.20.0 or later
- **pnpm**: 10.33.0
- **Git**
- **Rust (`rustup`)** and a **system C linker** (Linux `cc`, macOS Xcode Command Line Tools, or Windows MSVC build tools) — required by `pnpm build` to compile the per-run native supervisor (`packages/process/supervisor`; toolchain pinned in `packages/process/supervisor/rust-toolchain.toml`).
- **Docker** *(optional)* — required only if you enable **Isolated execution** in **Settings**.

The pnpm version is pinned in `package.json` (`packageManager`): current pnpm releases switch to the pinned version automatically inside this repository, and `corepack enable` (bundled with Node.js) selects it anywhere else.

### Installation & Launch

Clone the repository, build once, and start BaboJUBot:

```bash
git clone https://github.com/babo-jeonguk/BaboJUBot.git
cd BaboJUBot
pnpm install
pnpm build
pnpm start
```

Open **`http://127.0.0.1:3100`** (or the port set with `PORT`) in your browser to access the dashboard.

**Verify your first run:** By default, BaboJUBot starts with a built-in demo connection that does not call any external model. Click `＋` on the sidebar to create a test research organization—the demo Research Lead will reply and submit an initial research approval request to your **Inbox** without any API key or provider login.

After pulling code updates (`git pull`), run `pnpm build` again and restart `pnpm start`. If you are developing BaboJUBot itself and want hot reload (`pnpm dev`), see [Development vs. Long-Running Research](CONTRIBUTING.md#development-vs-long-running-research).

---

## Connecting AI Models

BaboJUBot connects to your installed LLM coding CLIs:

| Provider | `BABOJUBOT_PROVIDERS` key | Sign-in | Isolated execution (Docker) |
| --- | --- | --- | --- |
| **Anthropic Claude Code** | `claude` | `pnpm provider:login claude` | Supported |
| **OpenAI Codex** | `codex` | `pnpm provider:login codex` | Supported |
| **OpenCode** | `opencode` | `pnpm provider:login opencode` *(optional for free models)* | Supported |
| **Google Antigravity** | `antigravity` | `pnpm provider:login antigravity` | Supported |
| **Kiro CLI** | `kiro` | Host login (`~/.kiro`) | Host-only (refused when isolation is enabled) |
| **Grok Build** | `grok` | Host login (`grok login`) | Host-only (refused when isolation is enabled) |
| **Cursor Agent** | `cursor` | Host login (`agent login`) | Host-only (refused when isolation is enabled) |

1. Install the provider CLI you want to use and sign in (using `pnpm provider:login <key>` for isolated product folders, or the CLI's own host login for `kiro`, `grok`, and `cursor`).
2. Start BaboJUBot with the connections you need:

```bash
BABOJUBOT_PROVIDERS=claude,codex pnpm start
```

3. Open **Settings** in the dashboard to verify each connection's readiness, choose the default connection and model for new Research Leads and workers, and set per-connection concurrency limits.

The **Isolated execution** switch (off by default) runs each real-model run inside a Docker container. Real model calls use your own subscription or API credits. See the [provider guide](docs/providers.md) for all options, account aliases (`claude:work`), and environment variables.

---

## How It Works

```text
1. Define Goal ──> 2. Approve Plan ──> 3. Autonomous Execution ──> 4. Final Review
  (You)               (Inbox)             (Research Map & Chat)         (You)
```

1. **Define Your Research**: Click `＋` on the dashboard sidebar. Enter your research objective (e.g., *"Investigate performance bottlenecks in distributed consensus"*) and optional completion criteria.
2. **Review & Approve the Plan**: The Research Lead wakes up, plans the workflow, and submits an initial plan, proposed team staffing, and environment specifications to your **Inbox**. Review and approve with a single click (or request adjustments).
3. **Observe & Steer**: The Lead assigns tasks to specialized workers. Watch findings appear on the **Research Map** and read generated artifacts. You can chat with the Lead at any point to steer priorities or add new instructions.
4. **Final Sign-off**: Once the Lead determines that the completion criteria have been met, it compiles the evidence and submits a final review package. Review the summary and artifacts, then confirm final completion.

---

### Working with your team

Use **＋ 새 대화** to start another thread with the Lead. The first message saves the thread. To contact a Worker, leave a comment on their Task. You can edit or remove a queued message before the Agent receives it. If a Run ends while you steer it, delivery alone cannot guarantee that the model used the message.

When the evidence falls short, request a revision in the Inbox. The Lead receives your feedback and can submit a new result. Earlier submissions remain available for comparison.

## Support & Current Scope

- **Platforms**: Real-model runs have been verified on **Linux**. **macOS** and **Windows** are covered by automated CI checks only.
- **Interface**: Web dashboard only (messaging-app integrations are not yet implemented). Current dashboard UI labels are in **Korean**.
- **Deployment model**: Designed for a single operator running locally; multi-user authentication and permission models are out of scope.

---

## Data, Privacy & Security

- **Local access**: The dashboard and API listen on `127.0.0.1` with no authentication, so any program running on the same machine can access them.
- **Local storage**: The embedded Postgres database, organization folders, and captured file artifacts are stored under `BABOJUBOT_HOME` (by default, a Git-ignored local data folder inside the repository).
- **External model traffic**: Running BaboJUBot locally does not keep prompts offline—when you connect real AI providers, prompts, workspace context, and tool outputs are sent to those providers under your account.
- **Workspace boundary**: **Isolated execution** (Docker) is off by default. When off, workspace boundaries rely on provider instructions rather than container enforcement.

---

## Troubleshooting

- **The server (with embedded Postgres) or a Run fails to start because the native supervisor is missing**: Verify Rust (`rustup`) and a system C linker are installed, then run `pnpm build` (or `pnpm --filter @babojubot/process run build`).
- **A provider shows not ready when Isolated execution is on**: `kiro`, `grok`, and `cursor` use host logins and are intentionally refused under Docker isolation. Either turn off **Isolated execution** or use `claude`, `codex`, `opencode`, or `antigravity`.
- **Active runs stop with `server_restart`**: This occurs under hot-reload mode (`pnpm dev`) whenever loaded files change (for example on `git pull`). Use `pnpm build` and `pnpm start` for real research sessions.
- **Resetting local data**: Stop the server and point `BABOJUBOT_HOME` to a fresh directory (or remove your existing `BABOJUBOT_HOME` data folder).

---

## Development & Contributing

Looking to develop, test, or contribute to BaboJUBot?

See the **[Contributing & Development Guide](CONTRIBUTING.md)** for contribution rules, dev mode, demo scenarios, tests, and CI.

---

## License

BaboJUBot is released under the [MIT License](LICENSE).
