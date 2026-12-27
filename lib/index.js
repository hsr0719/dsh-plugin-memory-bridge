/**
 * DeepSeek Harness (dsh) 原生 Cordis 压缩插件入口。
 * 默认内置纯 JS 零依赖压缩与本地 Swap（开箱即用）；配置 bridgeUrl 后无缝切到 Python memory_bridge 享 ONNX 向量。
 * @module dsh-plugin-memory-bridge
 */

import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";
import { createMemoryBridgeCompactionEngine } from "./engine-factory.js";

let schemastery = null;
try {
  schemastery = (await import("@deepseek-ai/schemastery")).default;
} catch {
  schemastery = null;
}

export const MemoryBridgeCompactionEngine = createMemoryBridgeCompactionEngine(
  BasicCompactionEngine,
  schemastery,
);
export { createMemoryBridgeCompactionEngine } from "./engine-factory.js";
export {
  defaultSwapDir,
  loadCarryState,
  localCompactContext,
  localSwapRecall,
  saveCarryState,
} from "./local-compactor.js";
export {
  compileContextBrief,
  promoteSessionToProject,
  recallProjectMemory,
  saveProjectMemory,
} from "./cross-session.js";
export { LocalTelemetryLedger } from "./telemetry.js";
export { MemoryBridgeClient } from "./client.js";
export { normalizeDshMessages } from "./normalize.js";
export default MemoryBridgeCompactionEngine;
