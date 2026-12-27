<p align="center">
  <img src="./assets/banner.svg" alt="dsh-plugin-memory-bridge Banner" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.3.0-f59e0b?style=flat-square" alt="version 0.3.0" />
  <img src="https://img.shields.io/badge/LLM_Cost-0_Tokens-38bdf8?style=flat-square" alt="0 LLM Tokens" />
  <img src="https://img.shields.io/badge/dependencies-0_runtime-10b981?style=flat-square" alt="zero runtime dependencies" />
  <img src="https://img.shields.io/badge/node-%3E%3D18.18-slate?style=flat-square" alt="node >= 18.18" />
  <img src="https://img.shields.io/badge/license-MIT-a78bfa?style=flat-square" alt="MIT license" />
</p>

**DeepSeek Harness (`dsh`) 零依赖、零 LLM 成本虚拟内存上下文压缩插件**（基于 Cordis 架构）。直接继承官方 `@deepseek-ai/dsh-compaction-basic`，复用官方 `ctx.tokenMeter` 与工具配对边界校验，仅用毫秒级本地 6 类事件归约替代 LLM 摘要步骤——**无需 Python、无需后台服务，一条命令开箱即用**。

---

## 架构一览（虚拟内存换页 + 持久化防失真）

<p align="center">
  <img src="./assets/architecture.svg" alt="Virtual Memory Compaction Architecture" width="100%" />
</p>

---

## 为什么用它替代默认 `dsh-compaction-basic`？

| 维度 | 官方 `dsh-compaction-basic` | **`dsh-plugin-memory-bridge`** |
| :--- | :--- | :--- |
| **安装门槛** | 内置 | **零 Python、零外部服务**，一条 `dsh plugin add` 开箱即用 |
| **压缩阶段 LLM 消耗** | 每轮调 `ctx.llm.stream()`（4 轮实测消耗 **44,206 Tokens**） | **0 LLM Tokens**（纯本地 6 类工程事件归约，约 15ms） |
| **多轮连续压缩防失真** | 对旧摘要再摘要，易出现“复印机失真”与漏/编待办 | 按 `session.id` 持久化 `carry_state`，重启不断链，硬约束 **100%** 留存 |
| **20 题多轮续答实测** | 16/20（80%，动态待办仅 1/4） | **19/20（95%，+15pp，压缩阶段 0 Tokens）** |
| **被压工具输出 / 报错栈** | 裁剪/摘要后难以原样找回 | 头尾保真卸载至 Swap，自动注册 `memory_bridge_swap_recall` 工具精确回捞 |
| **短冷区安全保护** | 摘要大于原文会报错 | 动态自适应预算防触发 `summary-is-not-smaller` |
| **高可用兜底** | — | `remote(可选ONNX)` → `standalone(内置纯JS)` → `BasicCompactionEngine(LLM)` |

---

## 实测表现

### 1. 本地零依赖双语基准（`npm run bench`，0 LLM Token）

| 场景 | 原文字数 | 压缩后 | 压缩比 | 耗时 | Swap 回捞 | 结果 |
| :--- | ---: | ---: | ---: | ---: | :---: | :---: |
| 中文多轮滚动压缩 + 重启恢复 | 8,910 | 413 | **4.6%** | 20.2 ms | PASS | PASS |
| 纯英文仓库重构 + 重启恢复 | 10,596 | 564 | **5.3%** | 13.5 ms | PASS | PASS |
| 密钥全谱系脱敏 + 大日志折叠 | 1,950 | 202 | **10.4%** | 5.6 ms | PASS | PASS |

### 2. `/mb-stats` 终端脱敏统计卡片

```text
╭──────────────────────────────────────────────────────╮
│  dsh-plugin-memory-bridge · Virtual-Memory Stats     │
├──────────────────────────────────────────────────────┤
│  累计压缩次数   : 6      (JS:6 / Py:0 / LLM:0)
│  冷区释放比例   : [███████████████████░] 94.5%
│  估算节省 Token : ~8,110 Tokens (0 LLM Cost)
│  Swap 精确回捞  : 3 次
│  平均压缩延迟   : 13.1 ms
╰──────────────────────────────────────────────────────╯
```

### 3. 一键启动交互式可视化演示面板

内置零外部 CDN 依赖的暗夜工程风可视化面板（含动态上下文水位条、Page-Out 换页动画、Swap 脉冲回捞实验室与本机 `_stats.json` 监控）：

```powershell
npm run demo
# 浏览器打开 http://127.0.0.1:8791（或直接双击打开 dashboard/index.html）
```

---

## 快速配置

<details open>
<summary><strong>方式 A：默认开箱模式（推荐，零后台服务）</strong></summary>

在 DSH 的 `cordis.yml` 中用本插件替代 `@deepseek-ai/dsh-compaction-basic`：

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
<summary><strong>方式 B：进阶对接完整 Python <code>memory_bridge</code>（享本地 ONNX <code>bge-m3</code> 向量检索）</strong></summary>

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

## 隐私承诺与开发验证

- **零隐私采集**：本地账本 `~/.dsh/memory-bridge-swap/_stats.json` 仅记录纯数字指标，绝不写入任何对话原文、代码片段或文件路径。
- **一键运行测试与基准**：

```powershell
npm test      # 4 项全链路单测（含重启恢复 / 英文双语 / 工具注册 / 降级）
npm run bench # 中英双语离线基准（0 LLM Token）
npm run demo  # 启动交互式可视化面板 (http://127.0.0.1:8791)
```
