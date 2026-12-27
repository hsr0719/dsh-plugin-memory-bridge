/**
 * 零外部依赖的 memory_bridge HTTP 客户端（基于 Node 18+ 原生 fetch）。
 * 负责对接本地 memory_bridge 服务（默认 http://127.0.0.1:8770）：
 *  - POST /v1/context/compact
 *  - POST /v1/context/recall
 *  - POST /v1/context/promote
 *  - POST /v1/memory/recall (agent_v1)
 */

export class MemoryBridgeClient {
  /**
   * @param {{ baseUrl?: string, apiToken?: string, timeoutMs?: number }} [opts]
   */
  constructor(opts = {}) {
    this.baseUrl = String(opts.baseUrl || "http://127.0.0.1:8770").replace(/\/+$/, "");
    this.apiToken = String(opts.apiToken || "");
    this.timeoutMs = Number(opts.timeoutMs || 8000);
  }

  /**
   * @param {string} path
   * @param {Record<string, any>} payload
   * @param {AbortSignal} [signal]
   */
  async post(path, payload, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`memory_bridge timeout after ${this.timeoutMs}ms`)), this.timeoutMs);
    const mergedSignal = signal && typeof AbortSignal.any === "function"
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;

    const headers = { "Content-Type": "application/json" };
    if (this.apiToken) headers["Authorization"] = `Bearer ${this.apiToken}`;

    try {
      const resp = await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: mergedSignal,
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => "");
        throw new Error(`memory_bridge HTTP ${resp.status}: ${body.slice(0, 200)}`);
      }
      return await resp.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async compact(params, signal) {
    return this.post("/v1/context/compact", params, signal);
  }

  async swapRecall(params, signal) {
    return this.post("/v1/context/recall", params, signal);
  }

  async promote(params, signal) {
    return this.post("/v1/context/promote", params, signal);
  }

  async memoryRecall(params, signal) {
    return this.post("/v1/memory/recall", { profile: "agent_v1", ...params }, signal);
  }
}
