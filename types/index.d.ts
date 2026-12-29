import type { Context } from '@deepseek-ai/cordis';
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic';
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';

export interface MemoryBridgeCompactionConfig extends BasicCompactionConfig {
  /** 压缩模式：standalone（默认纯 JS 零依赖）| remote（连 Python memory_bridge） */
  mode?: 'standalone' | 'remote';
  /** 本地 memory_bridge 服务地址，默认 http://127.0.0.1:8770 */
  bridgeUrl?: string;
  /** 可选：memory_bridge API 鉴权令牌 */
  bridgeToken?: string;
  /** 本地压缩请求超时（毫秒），默认 8000 */
  bridgeTimeoutMs?: number;
  /** 冷区压缩硬字符预算，默认 3200 */
  budgetChars?: number;
  /** 热区额外保留最近 N 轮对话，默认 0（DSH 已预切热区） */
  keepRecentTurns?: number;
  /** 短冷区时自动收紧压缩预算，避免触发 summary-is-not-smaller，默认 true */
  adaptiveBudget?: boolean;
  /** 是否将冷数据卸载到 Swap，默认 true */
  offload?: boolean;
  /** 多轮压缩时冻结 Tier 1 前缀仅追加新条目以保 KV-Cache，默认 false */
  appendOnlyPrefix?: boolean;
  /** 自定义本地 Swap 与 carry_state 存储目录 */
  swapDir?: string;
  /** 自定义脱敏统计账本路径 */
  statsPath?: string;
  /** 是否启用 Hybrid 轻量 LLM 增量提炼，默认 false */
  useHybridLlm?: boolean;
  /** 压缩异常时是否自动降级到默认 LLM 摘要，默认 true */
  fallbackToBasicLlm?: boolean;
}

export declare class MemoryBridgeCompactionEngine extends BasicCompactionEngine {
  readonly mbConfig: Readonly<Required<Pick<
    MemoryBridgeCompactionConfig,
    | 'mode'
    | 'bridgeUrl'
    | 'bridgeToken'
    | 'bridgeTimeoutMs'
    | 'budgetChars'
    | 'keepRecentTurns'
    | 'adaptiveBudget'
    | 'offload'
    | 'appendOnlyPrefix'
    | 'swapDir'
    | 'useHybridLlm'
    | 'fallbackToBasicLlm'
  >>>;
  constructor(ctx: Context, config?: MemoryBridgeCompactionConfig);
  recallSwap(sessionId: string, query: string, topK?: number): Promise<{
    session_id: string;
    count: number;
    items: Array<{ id: string; kind: string; score: number; source: string; content: string }>;
  }>;
  rememberProject(opts: SaveProjectMemoryOptions): Promise<SaveProjectMemoryResult>;
  recallProject(opts?: RecallProjectMemoryOptions): Promise<RecallProjectMemoryResult>;
  promoteSession(opts?: PromoteSessionOptions): Promise<PromoteSessionResult>;
  compileBrief(opts?: CompileContextBriefOptions): Promise<ContextBriefResult>;
  getFeedbackReport(): string;
}

export type ProjectMemoryKind = 'constraint' | 'decision' | 'architecture' | 'pitfall' | 'preference';
export type ProjectMemoryScope = 'repo' | 'owner';

export interface ProjectMemoryItem {
  id: string;
  repo: string;
  scope: ProjectMemoryScope;
  kind: ProjectMemoryKind | string;
  content: string;
  files: string[];
  symbols: string[];
  status: 'active' | 'superseded';
  t_created: string;
  t_expired: string | null;
  t_invalid: string | null;
  superseded_by: string | null;
}

export interface SaveProjectMemoryOptions {
  repo?: string;
  kind?: ProjectMemoryKind;
  content?: string;
  files?: string[];
  symbols?: string[];
  scope?: ProjectMemoryScope;
  ttlDays?: number;
  swapDir?: string;
}

export interface SaveProjectMemoryResult {
  status: 'written' | 'duplicate' | 'error';
  item: ProjectMemoryItem | null;
  supersededIds: string[];
}

export interface RecallProjectMemoryOptions {
  repo?: string;
  query?: string;
  topK?: number;
  includeOwner?: boolean;
  includeHistory?: boolean;
  swapDir?: string;
}

export interface RecalledProjectMemoryItem {
  id: string;
  repo: string;
  scope: ProjectMemoryScope;
  kind: string;
  status: 'active' | 'superseded';
  tag: string;
  score: number;
  t_created: string;
  t_invalid: string | null;
  superseded_by: string | null;
  files: string[];
  symbols: string[];
  content: string;
}

export interface RecallProjectMemoryResult {
  repo: string;
  count: number;
  items: RecalledProjectMemoryItem[];
}

export interface PromoteSessionOptions {
  sessionId?: string;
  repo?: string;
  swapDir?: string;
  dryRun?: boolean;
}

export interface PromoteSessionResult {
  sessionId: string;
  repo: string;
  dryRun: boolean;
  candidates: Array<{
    unit_id: string;
    kind: string;
    content: string;
    files: string[];
    symbols: string[];
    step_index: number | null;
  }>;
  results?: Array<{ unit_id: string; status: string; id: string | null; supersededIds: string[] }>;
  stats: { scanned: number; candidates: number; written: number; duplicates: number; superseded: number };
}

export interface CompileContextBriefOptions {
  repo?: string;
  sessionId?: string;
  task?: string;
  maxChars?: number;
  swapDir?: string;
  injectedVersions?: Record<string, string>;
}

export interface ContextBriefResult {
  brief: string;
  chars: number;
  repo: string;
  sessionId: string | null;
  injectedVersions: Record<string, string>;
  stats: {
    projectItems: number;
    ownerItems: number;
    sessionConstraints: number;
    sessionDecisions: number;
    sessionOpenTasks: number;
    modifiedFiles: number;
    swapHits: number;
    expiredSkipped: number;
    dedupedItems: number;
    charsSavedByDedupe: number;
    budget: number;
    truncated: boolean;
  };
}

export declare function createMemoryBridgeCompactionEngine<T extends new (...args: any[]) => any>(
  BaseEngine?: T,
  z?: any,
): T;

export declare function localCompactContext(opts: {
  sessionId: string;
  messages?: Array<Record<string, any>>;
  goal?: string;
  keepRecentTurns?: number;
  budgetChars?: number;
  adaptiveBudget?: boolean;
  offload?: boolean;
  appendOnlyPrefix?: boolean;
  swapDir?: string;
  prevState?: Record<string, any> | null;
}): Record<string, any>;

export declare function localSwapRecall(opts: {
  sessionId: string;
  query: string;
  topK?: number;
  swapDir?: string;
}): {
  session_id: string;
  count: number;
  items: Array<{ id: string; kind: string; score: number; source: string; content: string }>;
};

export declare function loadCarryState(sessionId: string, swapDir?: string): Record<string, any> | null;
export declare function saveCarryState(sessionId: string, state: Record<string, any>, swapDir?: string): void;
export declare function defaultSwapDir(): string;

export declare class MemoryBridgeClient {
  constructor(opts?: { baseUrl?: string; apiToken?: string; timeoutMs?: number });
  compact(params: Record<string, any>, signal?: AbortSignal): Promise<Record<string, any>>;
  swapRecall(params: Record<string, any>, signal?: AbortSignal): Promise<Record<string, any>>;
  promote(params: Record<string, any>, signal?: AbortSignal): Promise<Record<string, any>>;
  memoryRecall(params: Record<string, any>, signal?: AbortSignal): Promise<Record<string, any>>;
}

export declare function saveProjectMemory(opts: SaveProjectMemoryOptions): SaveProjectMemoryResult;
export declare function recallProjectMemory(opts?: RecallProjectMemoryOptions): RecallProjectMemoryResult;
export declare function promoteSessionToProject(opts?: PromoteSessionOptions): PromoteSessionResult;
export declare function compileContextBrief(opts?: CompileContextBriefOptions): ContextBriefResult;

export declare function normalizeDshMessages(dshMessages?: Array<Record<string, any>>): Array<Record<string, any>>;

export default MemoryBridgeCompactionEngine;
