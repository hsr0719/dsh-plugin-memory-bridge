<p align="center">
  <img src="./assets/banner.svg" alt="dsh-plugin-memory-bridge Banner" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.4.0-f59e0b?style=flat-square" alt="version 0.4.0" />
  <img src="https://img.shields.io/badge/LLM_Cost-0_Tokens-38bdf8?style=flat-square" alt="0 LLM Tokens" />
  <img src="https://img.shields.io/badge/dependencies-0_runtime-10b981?style=flat-square" alt="zero runtime dependencies" />
  <img src="https://img.shields.io/badge/node-%3E%3D18.18-slate?style=flat-square" alt="node >= 18.18" />
  <img src="https://img.shields.io/badge/license-MIT-a78bfa?style=flat-square" alt="MIT license" />
</p>

<p align="center">
  <a href="https://hsr0719.github.io/dsh-plugin-memory-bridge/dashboard/"><strong>Live Demo</strong></a> ·
  <a href="#quick-start"><strong>Quick Start</strong></a> ·
  <a href="#benchmarks"><strong>Benchmarks</strong></a> ·
  <a href="./README.md"><strong>简体中文</strong></a>
</p>

**Zero-dependency, zero-LLM-cost virtual-memory compaction, cross-session project memory, and context brief compiler for DeepSeek Harness (`dsh`)** (built on Cordis). It extends the official `@deepseek-ai/dsh-compaction-basic`, reusing `ctx.tokenMeter` and tool-pairing boundary checks while replacing LLM summarization with millisecond-level local reduction. `v0.4.0` adds persistent cross-session project memory and compiles `<=1500`-char startup briefs for fresh sessions and subagents — **no Python, no background daemon, zero runtime npm dependencies**.

---

## Architecture Overview

<p align="center">
  <img src="./assets/architecture.svg" alt="Virtual Memory Compaction Architecture" width="100%" />
</p>

---

## Why Replace the Default `dsh-compaction-basic`?

| Dimension | Official `dsh-compaction-basic` | **`dsh-plugin-memory-bridge`** |
| :--- | :--- | :--- |
| **Setup** | Built-in | **No Python, no external service** — works out of the box via `dsh plugin add` |
| **Compaction LLM Cost** | Calls `ctx.llm.stream()` every round (**44,206 tokens** over 4 rounds) | **0 LLM Tokens** (deterministic 6-kind engineering event reduction, ~15ms) |
| **Multi-round Fidelity** | Re-summarizing old summaries drifts and drops/invents todos | Persists `carry_state` by `session.id` across restarts; **100%** hard-constraint retention |
| **20-Question Recall Eval** | 16/20 (80%; dynamic todos only 1/4) | **19/20 (95%, +15pp, 0 tokens spent on compaction)** |
| **Tool Outputs & Stack Traces** | Hard to recover verbatim after truncation/summarization | Head/tail-preserving Swap offload + `memory_bridge_swap_recall` exact recall |
| **Short Cold-Region Guard** | Fails when summary exceeds original size | Dynamic adaptive budget prevents `summary-is-not-smaller` errors |
| **Fallback Chain** | — | `remote (optional ONNX)` → `standalone (pure JS)` → `BasicCompactionEngine (LLM)` |

---

## v0.4.0: Cross-Session Project Memory & Context Briefs

In-session compaction only covers a single session. Cross-session constraints, architecture decisions, and pitfall notes need independent storage — especially for cold-started subagents. `v0.4.0` adds both layers in pure JS (zero external deps, zero LLM cost):

- **Project Long-Term Memory**: Stored per repo at `<swapDir>/projects/<repo>.json` and globally at `<swapDir>/projects/_owner.json` using atomic `.tmp.<pid>` + `renameSync` writes. Reuses secret redaction (`[REDACTED_SECRET]`) and exact deduplication from `local-compactor.js`. When a new entry signals replacement (`改用/改为/放弃/switched to/instead of`) with file/symbol/semantic overlap — or text overlap `>= 0.55` — the older entry is marked `superseded` with bitemporal `t_invalid` and `superseded_by` links. Recall returns active entries by default; queries containing history keywords (`以前/原来/曾经/为什么放弃/history/previously`) or `includeHistory=true` include `[已替代]` history.
- **Context Brief Compiler**: `compileContextBrief` packs three sections within a budget (default `<=1500` chars): project constraints & relevant decisions, active session state (constraints, latest decisions, open todos, modified files), and 1–2 relevant Swap cold-region pointers.

Host tools & commands (registered optionally; skipped silently when host lacks extension points):

| Tool / Command | Purpose |
| :--- | :--- |
| `memory_bridge_swap_recall` | Exact recall from offloaded Swap pages inside a session |
| `memory_bridge_project_remember` | Save cross-session memory (`scope: repo \| owner`) |
| `memory_bridge_project_recall` | Joint recall across project memory and global preferences, with optional history |
| `memory_bridge_promote` | Promote active constraints/decisions from `carry_state` to project memory (`dry_run` preview) |
| `memory_bridge_brief` / `/mb-brief` | Compile a startup brief for a new session or subagent |

Direct import via `dsh-plugin-memory-bridge/cross-session` (or the main entry):

```js
import {
  saveProjectMemory,
  recallProjectMemory,
  promoteSessionToProject,
  compileContextBrief,
} from "dsh-plugin-memory-bridge/cross-session";

saveProjectMemory({
  repo: "memory_bridge",
  kind: "constraint",
  content: "Do not modify any v2_final code or config files",
});

const brief = compileContextBrief({
  repo: "memory_bridge",
  sessionId: "session_round_1",
  task: "Finish cross-session memory and recall MAX_WAL_FRAMES 4096",
}); // brief.brief.length <= 1500
```

---

## Benchmarks

### 1. Local Zero-Dependency Bilingual Benchmark (`npm run bench`, 0 LLM Tokens)

| Scenario | Input Chars | Output | Ratio | Latency | Swap Recall | Result |
| :--- | ---: | ---: | ---: | ---: | :---: | :---: |
| Chinese multi-round rolling compaction + restart recovery | 8,910 | 413 | **4.6%** | 20.2 ms | PASS | PASS |
| English repo refactor + restart recovery | 10,596 | 564 | **5.3%** | 13.5 ms | PASS | PASS |
| Secret redaction + large log folding | 1,950 | 202 | **10.4%** | 5.6 ms | PASS | PASS |

### 2. Interactive Dashboard

Explore the zero-CDN dark-mode dashboard online at [hsr0719.github.io/dsh-plugin-memory-bridge/dashboard](https://hsr0719.github.io/dsh-plugin-memory-bridge/dashboard/), or run it locally:

```sh
npm run demo
# Open http://127.0.0.1:8791 (or open dashboard/index.html directly)
```

---

## Quick Start

```sh
dsh plugin add dsh-plugin-memory-bridge
# Or install directly from GitHub:
# npm install github:hsr0719/dsh-plugin-memory-bridge
```

<details open>
<summary><strong>Mode A: Standalone (Recommended — No Background Service)</strong></summary>

Replace `@deepseek-ai/dsh-compaction-basic` in your `cordis.yml`:

```yaml
plugins:
  dsh-plugin-memory-bridge:
    mode: standalone
    budgetChars: 3200
    keepRecentTurns: 0
    adaptiveBudget: true
    offload: true
    thresholdRatio: 0.8
    retainRatio: 0.16
```

</details>

<details>
<summary><strong>Mode B: Remote Python <code>memory_bridge</code> (Optional Local ONNX <code>bge-m3</code>)</strong></summary>

```yaml
plugins:
  dsh-plugin-memory-bridge:
    mode: remote
    bridgeUrl: http://127.0.0.1:8770
    budgetChars: 3200
    keepRecentTurns: 0
    offload: true
```

</details>

---

## Privacy & Verification

- **No telemetry**: `~/.dsh/memory-bridge-swap/_stats.json` stores numeric counters only (`projectMemoriesSaved`, `projectRecalls`, `briefsCompiled`), never conversation text, code snippets, or file paths.
- **Run tests & benchmarks**:

```sh
npm test      # 9 end-to-end tests (restart recovery, bilingual, cross-session, brief, 5 tools, fallback)
npm run bench # Bilingual offline benchmark (0 LLM tokens)
npm run demo  # Interactive dashboard (http://127.0.0.1:8791)
```

---

## License

MIT
