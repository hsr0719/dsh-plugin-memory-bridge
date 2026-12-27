/**
 * 本地纯数字脱敏统计账本（绝不记录任何对话原文、代码或路径）。
 * 用于让社区用户自愿导出脱敏评测数据（累计省下估算 Token、压缩比、延迟）反馈到 GitHub Issue。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export class LocalTelemetryLedger {
  /**
   * @param {string} [statsPath]
   */
  constructor(statsPath) {
    this.statsPath = statsPath || path.join(os.homedir(), ".dsh", "memory-bridge-swap", "_stats.json");
  }

  load() {
    const empty = {
      version: "0.4.0",
      totalCompactions: 0,
      standaloneCompactions: 0,
      remoteCompactions: 0,
      llmFallbacks: 0,
      swapRecalls: 0,
      projectMemoriesSaved: 0,
      projectRecalls: 0,
      briefsCompiled: 0,
      totalColdRawChars: 0,
      totalCompactedColdChars: 0,
      estimatedSavedTokens: 0,
      totalLatencyMs: 0,
      updatedAt: "",
    };
    if (!fs.existsSync(this.statsPath)) return empty;
    try {
      return { ...empty, ...JSON.parse(fs.readFileSync(this.statsPath, "utf-8")) };
    } catch {
      return empty;
    }
  }

  recordCompaction({ mode, coldRawChars = 0, compactedColdChars = 0, latencyMs = 0 }) {
    const st = this.load();
    st.totalCompactions += 1;
    if (mode === "remote") st.remoteCompactions += 1;
    else if (mode === "fallback_llm") st.llmFallbacks += 1;
    else st.standaloneCompactions += 1;

    st.totalColdRawChars += Math.max(0, Number(coldRawChars) || 0);
    st.totalCompactedColdChars += Math.max(0, Number(compactedColdChars) || 0);
    // 粗略估算节省的输入 Token（中英混合按 ~2.5 字符 ≈ 1 token）
    const savedChars = Math.max(0, (Number(coldRawChars) || 0) - (Number(compactedColdChars) || 0));
    st.estimatedSavedTokens += Math.round(savedChars / 2.5);
    st.totalLatencyMs += Math.max(0, Number(latencyMs) || 0);
    st.updatedAt = new Date().toISOString();

    try {
      fs.mkdirSync(path.dirname(this.statsPath), { recursive: true });
      fs.writeFileSync(this.statsPath, JSON.stringify(st, null, 2), "utf-8");
    } catch {
      // 统计落盘失败绝不影响主流程
    }
    return st;
  }

  recordSwapRecall() {
    const st = this.load();
    st.swapRecalls += 1;
    st.updatedAt = new Date().toISOString();
    try {
      fs.mkdirSync(path.dirname(this.statsPath), { recursive: true });
      fs.writeFileSync(this.statsPath, JSON.stringify(st, null, 2), "utf-8");
    } catch {
      // ignore
    }
    return st;
  }

  recordProjectMemorySaved(count = 1) {
    const st = this.load();
    st.projectMemoriesSaved += Math.max(0, Number(count) || 0);
    st.updatedAt = new Date().toISOString();
    this._save(st);
    return st;
  }

  recordProjectRecall() {
    const st = this.load();
    st.projectRecalls += 1;
    st.updatedAt = new Date().toISOString();
    this._save(st);
    return st;
  }

  recordBriefCompiled() {
    const st = this.load();
    st.briefsCompiled += 1;
    st.updatedAt = new Date().toISOString();
    this._save(st);
    return st;
  }

  _save(st) {
    try {
      fs.mkdirSync(path.dirname(this.statsPath), { recursive: true });
      fs.writeFileSync(this.statsPath, JSON.stringify(st, null, 2), "utf-8");
    } catch {
      // 统计落盘失败绝不影响主流程
    }
  }

  /** 生成带框线与进度条的终端统计卡片（适合 /mb-stats 展示与社区截图）。 */
  formatTerminalCard() {
    const st = this.load();
    const ratioNum = st.totalColdRawChars
      ? Math.min(1, st.totalCompactedColdChars / st.totalColdRawChars)
      : 0;
    const savedPct = st.totalColdRawChars ? ((1 - ratioNum) * 100).toFixed(1) : "0.0";
    const barLen = 20;
    const filled = Math.round((1 - ratioNum) * barLen);
    const bar = "█".repeat(Math.max(0, filled)) + "░".repeat(Math.max(0, barLen - filled));
    const avgMs = st.totalCompactions ? (st.totalLatencyMs / st.totalCompactions).toFixed(1) : "0.0";

    return [
      "╭──────────────────────────────────────────────────────╮",
      "│  dsh-plugin-memory-bridge · Virtual-Memory Stats     │",
      "├──────────────────────────────────────────────────────┤",
      `│  累计压缩次数   : ${String(st.totalCompactions).padEnd(6)} (JS:${st.standaloneCompactions} / Py:${st.remoteCompactions} / LLM:${st.llmFallbacks})`,
      `│  冷区释放比例   : [${bar}] ${savedPct}%`,
      `│  估算节省 Token : ~${st.estimatedSavedTokens.toLocaleString("en-US")} Tokens (0 LLM Cost)`,
      `│  Swap 精确回捞  : ${st.swapRecalls} 次`,
      `│  跨会话记忆/召回 : ${st.projectMemoriesSaved} / ${st.projectRecalls} 次`,
      `│  防失忆简报     : ${st.briefsCompiled} 次`,
      `│  平均压缩延迟   : ${avgMs} ms`,
      "╰──────────────────────────────────────────────────────╯",
    ].join("\n");
  }

  /** 生成可直接贴进 GitHub Issue / 社区讨论的脱敏统计报告（零隐私内容）。 */
  formatMarkdownReport() {
    const st = this.load();
    const avgRatio = st.totalColdRawChars
      ? ((st.totalCompactedColdChars / st.totalColdRawChars) * 100).toFixed(1) + "%"
      : "n/a";
    const avgMs = st.totalCompactions
      ? (st.totalLatencyMs / st.totalCompactions).toFixed(1) + " ms"
      : "n/a";
    return [
      "### dsh-plugin-memory-bridge 脱敏使用统计",
      `- 累计压缩次数：${st.totalCompactions}（内置纯JS: ${st.standaloneCompactions} / Python后端: ${st.remoteCompactions} / LLM降级: ${st.llmFallbacks}）`,
      `- 平均冷区压缩比：${avgRatio}`,
      `- 估算累计节省 Token：~${st.estimatedSavedTokens.toLocaleString("en-US")}`,
      `- Swap 回捞次数：${st.swapRecalls}`,
      `- 跨会话记忆写入：${st.projectMemoriesSaved}`,
      `- 跨会话记忆召回：${st.projectRecalls}`,
      `- 防失忆简报编译：${st.briefsCompiled}`,
      `- 平均压缩耗时：${avgMs}`,
    ].join("\n");
  }
}
