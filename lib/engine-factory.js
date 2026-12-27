/**
 * 零外部依赖的引擎工厂：支持「纯 JS 开箱即用（standalone，默认）」与
 * 「远端 memory_bridge Python 后端（remote，享 ONNX bge-m3 向量）」双模无缝切换，
 * 并内置三级高可用降级（remote -> standalone -> BasicCompactionEngine LLM）与纯数字脱敏账本。
 */

import { MemoryBridgeClient } from "./client.js";
import {
  loadCarryState,
  localCompactContext,
  localSwapRecall,
  saveCarryState,
} from "./local-compactor.js";
import { normalizeDshMessages } from "./normalize.js";
import { LocalTelemetryLedger } from "./telemetry.js";

function buildConfigSchema(BaseEngine, z) {
  if (!z || typeof z.object !== "function") return BaseEngine?.Config;
  const mbSchema = z.object({
    mode: z.union(["standalone", "remote"]).default("standalone").description("压缩模式：standalone（纯 JS 零依赖开箱）或 remote（连接本地 Python memory_bridge 享 ONNX 向量）"),
    bridgeUrl: z.string().default("").description("可选：远端 memory_bridge HTTP 服务地址（如 http://127.0.0.1:8770）"),
    bridgeToken: z.string().default("").description("可选：memory_bridge API Token"),
    bridgeTimeoutMs: z.number().default(8000).description("远端请求超时毫秒数"),
    budgetChars: z.number().default(3200).description("单次冷区压缩硬字符上限"),
    keepRecentTurns: z.number().default(0).description("在 DSH 预切冷区基础上额外保留的尾部对话轮数（默认 0）"),
    adaptiveBudget: z.boolean().default(true).description("短冷区时自动收紧压缩预算，避免触发 summary-is-not-smaller"),
    offload: z.boolean().default(true).description("是否将冷区明细卸载至本地/远端 Swap 供按需回捞"),
    swapDir: z.string().default("").description("自定义本地 Swap 与 carry_state 存储目录"),
    statsPath: z.string().default("").description("自定义脱敏统计账本路径"),
    useHybridLlm: z.boolean().default(false).description("remote 模式下是否开启轻量 Hybrid LLM 增量提炼"),
    fallbackToBasicLlm: z.boolean().default(true).description("压缩异常时是否兜底回退到官方 BasicCompactionEngine LLM 摘要"),
  });
  if (BaseEngine?.Config && typeof z.intersect === "function") {
    return z.intersect([BaseEngine.Config, mbSchema]);
  }
  return mbSchema;
}

export function createMemoryBridgeCompactionEngine(BaseEngine, z = null) {
  class MemoryBridgeCompactionEngine extends BaseEngine {
    static name = "dsh-plugin-memory-bridge";

    constructor(ctx, config = {}) {
      const {
        mode = "standalone", // "standalone"（零外部服务，开箱即用）| "remote"（连 Python memory_bridge）
        bridgeUrl = "",
        bridgeToken = "",
        bridgeTimeoutMs = 8000,
        budgetChars = 3200,
        // DSH 的 BasicCompactionEngine 已负责按 retainRatio/retainTokens 保留尾部热区，
        // 传入 summarize() 的 input.messages 全部是待压缩冷区，因此默认 keepRecentTurns = 0。
        keepRecentTurns = 0,
        adaptiveBudget = true,
        offload = true,
        swapDir = "",
        statsPath = "",
        useHybridLlm = false,
        fallbackToBasicLlm = true,
        ...basicConfig
      } = config || {};

      super(ctx, basicConfig);

      const resolvedMode = bridgeUrl && mode !== "standalone" ? "remote" : (bridgeUrl ? "remote" : mode);
      this.mbConfig = Object.freeze({
        mode: resolvedMode,
        bridgeUrl: bridgeUrl || "http://127.0.0.1:8770",
        bridgeToken,
        bridgeTimeoutMs,
        budgetChars,
        keepRecentTurns,
        adaptiveBudget,
        offload,
        swapDir,
        useHybridLlm,
        fallbackToBasicLlm,
      });
      this.mbClient = new MemoryBridgeClient({
        baseUrl: this.mbConfig.bridgeUrl,
        apiToken: bridgeToken,
        timeoutMs: bridgeTimeoutMs,
      });
      this.ledger = new LocalTelemetryLedger(statsPath || undefined);
      this.carryStates = new Map();
      this._registerOptionalExtensions(ctx);
    }

    /**
     * 可选向宿主注册 Swap 回捞工具与 /mb-stats 统计指令。
     * 若宿主未暴露对应扩展点则静默跳过，绝不影响核心压缩引擎。
     */
    _registerOptionalExtensions(ctx) {
      if (!ctx || typeof ctx !== "object") return;
      const toolRegistry = ctx.tools || ctx.tool;
      if (toolRegistry && typeof toolRegistry.register === "function") {
        try {
          toolRegistry.register({
            name: "memory_bridge_swap_recall",
            description:
              "从当前会话被压缩卸载到 Swap 的冷区记录中，按关键词/符号/报错信息精确回捞原文片段，防止凭印象猜测。",
            inputSchema: {
              type: "object",
              properties: {
                session_id: { type: "string", description: "当前会话 ID（可从压缩摘要 Swap 提示中获取）" },
                query: { type: "string", description: "要回捞的变量名、报错关键词、常量或文件名" },
                top_k: { type: "number", description: "返回条数上限，默认 5" },
              },
              required: ["session_id", "query"],
            },
            execute: async (args) => {
              const res = await this.recallSwap(
                String(args?.session_id || "dsh-session"),
                String(args?.query || ""),
                Number(args?.top_k || 5),
              );
              return JSON.stringify(res, null, 2);
            },
          });
        } catch {
          // 宿主工具注册接口签名不匹配时安全忽略
        }
      }

      if (typeof ctx.command === "function") {
        try {
          ctx
            .command("mb-stats", "输出 dsh-plugin-memory-bridge 脱敏统计卡片（纯数字、零隐私）")
            .action(() => this.ledger.formatTerminalCard());
        } catch {
          // 宿主命令系统不可用时安全忽略
        }
      }
    }

    _getCarryState(sessionId) {
      if (this.carryStates.has(sessionId)) {
        return this.carryStates.get(sessionId);
      }
      const fromDisk = loadCarryState(sessionId, this.mbConfig.swapDir || undefined);
      if (fromDisk) {
        this.carryStates.set(sessionId, fromDisk);
      }
      return fromDisk;
    }

    _setCarryState(sessionId, state) {
      if (!state || typeof state !== "object") return;
      this.carryStates.set(sessionId, state);
      saveCarryState(sessionId, state, this.mbConfig.swapDir || undefined);
    }

    async summarize(input, agent, signal) {
      const t0 = performance.now();
      const sessionId = String(agent?.session?.id || "dsh-session");
      const messages = normalizeDshMessages(input?.messages || []);
      const prevState = this._getCarryState(sessionId);

      // 1) 若显式配置了 remote 模式（连接完整 Python memory_bridge 服务），优先走远端
      if (this.mbConfig.mode === "remote") {
        try {
          const res = await this.mbClient.compact(
            {
              session_id: sessionId,
              messages,
              goal: "",
              keep_recent_turns: this.mbConfig.keepRecentTurns,
              budget_chars: this.mbConfig.budgetChars,
              offload: this.mbConfig.offload,
              use_llm: this.mbConfig.useHybridLlm,
              prev_state: prevState,
            },
            signal,
          );
          if (res?.carry_state && typeof res.carry_state === "object") {
            this._setCarryState(sessionId, res.carry_state);
          }
          const rendered = String(res?.rendered_prompt || "").trim();
          if (!rendered) throw new Error("memory_bridge returned empty rendered_prompt");

          this.ledger.recordCompaction({
            mode: "remote",
            coldRawChars: res?.stats?.cold_raw_chars || 0,
            compactedColdChars: rendered.length,
            latencyMs: performance.now() - t0,
          });
          const summary = [{ type: "text", text: rendered }];
          return {
            summary,
            rawOutput: summary,
            provider: "memory-bridge",
            model: this.mbConfig.useHybridLlm ? "compactor-hybrid-v1" : "compactor-swap-v1",
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.ctx?.logger?.warn?.(
            `[dsh-plugin-memory-bridge] 远端服务不可达（${msg}），自动切换至内置纯 JS 压缩模式`,
          );
        }
      }

      // 2) 默认开箱即用：纯 JS 内嵌压缩引擎（0 Python / 0 LLM Token）
      try {
        const res = localCompactContext({
          sessionId,
          messages,
          keepRecentTurns: this.mbConfig.keepRecentTurns,
          budgetChars: this.mbConfig.budgetChars,
          adaptiveBudget: this.mbConfig.adaptiveBudget,
          offload: this.mbConfig.offload,
          swapDir: this.mbConfig.swapDir || undefined,
          prevState,
        });
        if (res?.carry_state) this._setCarryState(sessionId, res.carry_state);
        const rendered = String(res?.rendered_prompt || "").trim();
        if (!rendered) throw new Error("standalone compactor returned empty rendered_prompt");

        this.ledger.recordCompaction({
          mode: "standalone",
          coldRawChars: res.stats.cold_raw_chars,
          compactedColdChars: rendered.length,
          latencyMs: performance.now() - t0,
        });
        const summary = [{ type: "text", text: rendered }];
        return {
          summary,
          rawOutput: summary,
          provider: "memory-bridge-standalone",
          model: "compactor-js-v1",
        };
      } catch (err) {
        if (!this.mbConfig.fallbackToBasicLlm) throw err;
        this.ledger.recordCompaction({ mode: "fallback_llm", latencyMs: performance.now() - t0 });
        return super.summarize(input, agent, signal);
      }
    }

    /** 便捷 Swap 回捞入口（自动按当前模式选择本地 JSON Swap 或远端 ONNX Swap）。 */
    async recallSwap(sessionId, query, topK = 5) {
      this.ledger.recordSwapRecall();
      if (this.mbConfig.mode === "remote") {
        try {
          return await this.mbClient.swapRecall({ session_id: sessionId, query, top_k: topK });
        } catch {
          // 降级到本地 Swap
        }
      }
      return localSwapRecall({
        sessionId,
        query,
        topK,
        swapDir: this.mbConfig.swapDir || undefined,
      });
    }

    /** 导出脱敏纯数字反馈报告（零隐私内容）。 */
    getFeedbackReport() {
      return this.ledger.formatMarkdownReport();
    }
  }

  const schema = buildConfigSchema(BaseEngine, z);
  if (schema) MemoryBridgeCompactionEngine.Config = schema;
  if (BaseEngine?.inject) MemoryBridgeCompactionEngine.inject = [...BaseEngine.inject];
  return MemoryBridgeCompactionEngine;
}
