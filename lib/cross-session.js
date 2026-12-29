/**
 * 零依赖跨会话长期工程记忆与防失忆简报编译器（Cross-Session Memory & Context Brief）。
 *  - 项目记忆按 repo 隔离，另有全局工程偏好 _owner.json，统一原子落盘到 <swapDir>/projects/
 *  - 复用 local-compactor 的密钥脱敏与字符二元组重叠算法，零外部运行时依赖
 *  - 支持决策改口替代与双时间轴历史回溯（t_created / t_invalid / superseded_by）
 *  - 为「新会话冷启动」与「派发子代理」编译严格受字数上限约束的开工简报
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  clip,
  defaultSwapDir,
  extractFiles,
  extractSymbols,
  loadCarryState,
  localSwapRecall,
  sanitizeSecrets,
} from "./local-compactor.js";

const MEMORY_KINDS = new Set(["constraint", "decision", "architecture", "pitfall", "preference"]);
const PROMOTE_KINDS = new Set(["constraint", "decision"]);
const DECISION_FAMILY = new Set(["decision", "architecture"]);

const SUPERSEDE_RE =
  /(?:改成|改为|改用|换成|换用|替换成|替换为|放弃|不再使用|不再用|取消|推翻|instead of|replace(?:d)? .* with|switch(?:ed)? to|migrat(?:ed|ing) to|drop(?:ped)? .* in favor of)/i;
const HISTORY_RE =
  /(?:以前|原来|曾经|当初|之前|为什么放弃|历史|history|previously|formerly|used to|why .* (?:dropped|replaced|abandoned))/i;
const QUERY_TOKEN_RE =
  /[A-Za-z_][A-Za-z0-9_.\-/]{2,}|[0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,}|[\u4e00-\u9fff]{2,}/g;
const NUMBER_RE = /\d{1,3}(?:,\d{3})+|\d{4,}/g;
const COMMA_NUM_RE = /(?<=\d),(?=\d)/g;

export function safeRepoName(repo) {
  let s = String(repo ?? "default")
    .trim()
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, 80)
    .replace(/[._]+$/g, "");
  if (!s) return "default";
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s.split(".")[0])) s = `_${s.slice(0, 79)}`;
  return s;
}

function projectFilePath(repo, scope, swapDir) {
  const base = path.resolve(swapDir || defaultSwapDir(), "projects");
  const name = scope === "owner" ? "_owner" : safeRepoName(repo);
  const fp = path.resolve(base, `${name}.json`);
  const rel = path.relative(base, fp);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    return path.join(base, "default.json");
  }
  return fp;
}

function readProjectStore(fp) {
  try {
    if (!fs.existsSync(fp)) return [];
    const parsed = JSON.parse(fs.readFileSync(fp, "utf-8"));
    const rows = Array.isArray(parsed) ? parsed : parsed?.items;
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r === "object") : [];
  } catch {
    // 截断/乱码自愈：隔离损坏文件并返回空库，后续写入将重建干净存储，绝不抛出未捕获异常
    try {
      if (fs.existsSync(fp)) fs.renameSync(fp, `${fp}.corrupt`);
    } catch {
      // 隔离失败不影响安全降级为空库
    }
    return [];
  }
}

function writeProjectStore(fp, items, repo, scope) {
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  const payload = {
    version: "0.4.0",
    repo: scope === "owner" ? "*" : String(repo || "default"),
    scope,
    updated_at: new Date().toISOString(),
    items,
  };
  const tmp = `${fp}.tmp.${process.pid}`;
  try {
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf-8");
    fs.renameSync(tmp, fp);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // 清理临时文件失败不覆盖原始错误
    }
    throw err;
  }
}

function normalizeText(text) {
  return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function mergeList(provided, extracted, limit = 8) {
  const out = [];
  const seen = new Set();
  for (const raw of [...(Array.isArray(provided) ? provided : []), ...extracted]) {
    const s = String(raw || "").trim().slice(0, 120);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= limit) break;
  }
  return out;
}

// 中文感知的字符二元组：local-compactor 的 overlap 会剔除中文，这里保留中英文字符
function bigrams(text) {
  const clean = String(text || "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  const set = new Set();
  if (clean.length < 2) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i += 1) set.add(clean.slice(i, i + 2));
  return set;
}

function overlapText(a, b) {
  const ga = bigrams(a);
  const gb = bigrams(b);
  if (!ga.size || !gb.size) return 0;
  let inter = 0;
  for (const g of ga) if (gb.has(g)) inter += 1;
  return inter / Math.max(1, Math.min(ga.size, gb.size));
}

function extractQueryParts(query) {
  const text = String(query || "");
  const tokens = [...new Set((text.match(QUERY_TOKEN_RE) || []).map((t) => t.toLowerCase()))];
  const numbers = [...new Set(text.match(NUMBER_RE) || [])];
  return { tokens, numbers };
}

function needleHint(content, query, limit = 130) {
  const flat = String(content || "").replace(/\s+/g, " ").trim();
  if (flat.length <= limit) return flat;
  const { tokens } = extractQueryParts(query);
  for (const t of tokens) {
    if (!/^[A-Za-z0-9_.,\-/]+$/.test(t) || t.length < 3) continue;
    const idx = flat.toLowerCase().indexOf(t.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 20);
      const chunk = flat.slice(start, start + limit);
      return `${start > 0 ? "…" : ""}${chunk}${start + limit < flat.length ? "…" : ""}`;
    }
  }
  return clip(flat, limit);
}

function scoreItem(item, queryText, tokens, numbers) {
  const content = String(item.content || "");
  const low = content.toLowerCase();
  const lowNoComma = low.replace(COMMA_NUM_RE, "");
  const files = (Array.isArray(item.files) ? item.files : []).map((f) => String(f).toLowerCase());
  const syms = (Array.isArray(item.symbols) ? item.symbols : []).map((s) => String(s).toLowerCase());

  let tokenHits = 0;
  let symHits = 0;
  let fileHits = 0;
  for (const t of tokens) {
    const tn = t.replace(COMMA_NUM_RE, "");
    if (syms.some((s) => s === t || s.includes(t) || t.includes(s))) symHits += 1;
    if (files.some((f) => f === t || f.endsWith(`/${t}`) || f.includes(t))) fileHits += 1;
    if (low.includes(t) || lowNoComma.includes(tn)) tokenHits += 1;
  }
  let numHits = 0;
  for (const n of numbers) {
    if (lowNoComma.includes(n.replace(/,/g, ""))) numHits += 1;
  }

  const exact = Math.min(1, 0.12 * tokenHits + 0.38 * symHits + 0.34 * fileHits + 0.30 * numHits);
  const bg = overlapText(queryText, `${content} ${files.join(" ")} ${syms.join(" ")}`);
  return Number(Math.min(1.5, exact + bg * 0.5).toFixed(4));
}

/**
 * 判断一条项目记忆是否已过 TTL。
 * 仅当 status === "active"、t_expired 非空且到期时间 <= nowMs 时返回 true。
 */
export function isTtlExpired(row, nowMs = Date.now()) {
  if (!row || row.status !== "active" || !row.t_expired) return false;
  const exp = Date.parse(row.t_expired);
  return Number.isFinite(exp) && exp <= nowMs;
}

/**
 * 写入一条跨会话长期工程记忆。
 * @param {{ repo?: string, kind?: string, content?: string, files?: string[], symbols?: string[], scope?: "repo"|"owner", swapDir?: string, ttlDays?: number }} opts
 */
export function saveProjectMemory({
  repo = "default",
  kind = "decision",
  content = "",
  files,
  symbols,
  scope = "repo",
  swapDir,
  ttlDays,
} = {}) {
  const safeScope = scope === "owner" ? "owner" : "repo";
  const safeKind = MEMORY_KINDS.has(kind) ? kind : "decision";
  const clean = clip(sanitizeSecrets(content), 600);
  if (!clean) return { status: "duplicate", item: null, supersededIds: [] };

  const fp = projectFilePath(repo, safeScope, swapDir);
  const items = readProjectStore(fp);
  const norm = normalizeText(clean);
  const existing = items.find((it) => it.status === "active" && normalizeText(it.content) === norm);
  if (existing) return { status: "duplicate", item: existing, supersededIds: [] };

  const now = new Date().toISOString();
  const ttl = Number(ttlDays);
  const tExpired =
    Number.isFinite(ttl) && ttl > 0
      ? new Date(Date.now() + ttl * 86400_000).toISOString()
      : null;
  const item = {
    id: `pm_${crypto.randomBytes(6).toString("hex")}`,
    repo: safeScope === "owner" ? "*" : String(repo || "default"),
    scope: safeScope,
    kind: safeKind,
    content: clean,
    files: mergeList(files, extractFiles(clean), 8),
    symbols: mergeList(symbols, extractSymbols(clean), 8),
    status: "active",
    t_created: now,
    t_expired: tExpired,
    t_invalid: null,
    superseded_by: null,
  };

  const hasSignal = SUPERSEDE_RE.test(clean);
  const curFiles = new Set(item.files.map((f) => f.toLowerCase()));
  const curSyms = new Set(item.symbols);
  const supersededIds = [];

  for (const old of items) {
    if (old.status !== "active") continue;
    const sameFamily =
      old.kind === safeKind || (DECISION_FAMILY.has(old.kind) && DECISION_FAMILY.has(safeKind));
    if (!sameFamily) continue;

    const oldFiles = Array.isArray(old.files) ? old.files : [];
    const oldSyms = Array.isArray(old.symbols) ? old.symbols : [];
    const sharedFile = oldFiles.some((f) => curFiles.has(String(f).toLowerCase()));
    const sharedSym = oldSyms.some((s) => curSyms.has(s));
    const sim = overlapText(clean, String(old.content || ""));

    // 仅明确改口信号（且与旧条目存在文件/符号/语义关联）或高文本重合（>= 0.55）才替代；
    // 同文件下不同主题且无改口词的普通决策严禁误替代。
    if ((hasSignal && (sharedFile || sharedSym || sim >= 0.22)) || sim >= 0.55) {
      old.status = "superseded";
      old.t_invalid = now;
      old.superseded_by = item.id;
      supersededIds.push(old.id);
    }
  }

  items.push(item);
  try {
    writeProjectStore(fp, items, repo, safeScope);
  } catch {
    // 落盘失败不抛出未捕获异常阻塞压缩/对话主流程
    return { status: "error", item: null, supersededIds: [] };
  }
  return { status: "written", item, supersededIds };
}

/**
 * 联合检索项目记忆库与全局偏好库。
 * @param {{ repo?: string, query?: string, topK?: number, includeOwner?: boolean, includeHistory?: boolean, swapDir?: string }} opts
 */
export function recallProjectMemory({
  repo = "default",
  query = "",
  topK = 6,
  includeOwner = true,
  includeHistory = false,
  swapDir,
} = {}) {
  const limit = Math.max(1, Math.min(50, Math.floor(Number(topK) || 6)));
  const dir = swapDir || defaultSwapDir();
  const rows = [...readProjectStore(projectFilePath(repo, "repo", dir))];
  if (includeOwner) rows.push(...readProjectStore(projectFilePath(repo, "owner", dir)));

  const withHistory = Boolean(includeHistory) || HISTORY_RE.test(String(query || ""));
  const { tokens, numbers } = extractQueryParts(query);
  const queryText = String(query || "");

  const scored = [];
  for (const row of rows) {
    if (row.status !== "active" && !(withHistory && row.status === "superseded")) continue;
    if (isTtlExpired(row)) continue;
    const score = tokens.length || numbers.length ? scoreItem(row, queryText, tokens, numbers) : 0;
    if ((tokens.length || numbers.length) && score < 0.18) continue;
    const isHistory = row.status === "superseded";
    scored.push({
      id: row.id,
      repo: row.repo,
      scope: row.scope === "owner" ? "owner" : "repo",
      kind: row.kind,
      status: row.status,
      tag: isHistory ? "[已替代]" : "",
      score,
      t_created: row.t_created || "",
      t_invalid: row.t_invalid || null,
      superseded_by: row.superseded_by || null,
      files: Array.isArray(row.files) ? row.files.slice(0, 8) : [],
      symbols: Array.isArray(row.symbols) ? row.symbols.slice(0, 8) : [],
      content: clip(isHistory ? `[已替代] ${row.content || ""}` : row.content || "", 220),
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.status === "active" ? 0 : 1) - (b.status === "active" ? 0 : 1) ||
      String(b.t_created).localeCompare(String(a.t_created)),
  );
  const items = scored.slice(0, limit);
  return { repo: String(repo || "default"), count: items.length, items };
}

/**
 * 将当前会话 carry_state 中的高质量约束/决策升格到项目长期记忆库。
 * @param {{ sessionId?: string, repo?: string, swapDir?: string, dryRun?: boolean }} opts
 */
export function promoteSessionToProject({
  sessionId = "dsh-session",
  repo = "default",
  swapDir,
  dryRun = false,
} = {}) {
  const dir = swapDir || defaultSwapDir();
  const state = loadCarryState(sessionId, dir);
  const units = Array.isArray(state?.carried_units) ? state.carried_units : [];

  const candidates = [];
  const seen = new Set();
  for (const u of units) {
    if (!u || u.status !== "active" || !PROMOTE_KINDS.has(u.kind)) continue;
    if (u.importance != null && Number(u.importance) < 0.8) continue;
    const text = clip(sanitizeSecrets(u.raw_text || u.summary || ""), 400);
    if (text.length < 8) continue;
    const norm = normalizeText(text);
    if (seen.has(norm)) continue;
    seen.add(norm);
    candidates.push({
      unit_id: u.unit_id || "",
      kind: u.kind,
      content: text,
      files: mergeList(u.files, extractFiles(text), 8),
      symbols: mergeList(u.symbols, extractSymbols(text), 8),
      step_index: u.step_index ?? null,
    });
  }

  const stats = {
    scanned: units.length,
    candidates: candidates.length,
    written: 0,
    duplicates: 0,
    superseded: 0,
  };
  if (dryRun) return { sessionId, repo, dryRun: true, candidates, stats };

  const results = [];
  for (const c of candidates) {
    const res = saveProjectMemory({
      repo,
      kind: c.kind,
      content: c.content,
      files: c.files,
      symbols: c.symbols,
      scope: "repo",
      swapDir: dir,
    });
    if (res.status === "written") {
      stats.written += 1;
      stats.superseded += res.supersededIds.length;
    } else {
      stats.duplicates += 1;
    }
    results.push({
      unit_id: c.unit_id,
      status: res.status,
      id: res.item?.id || null,
      supersededIds: res.supersededIds,
    });
  }
  return { sessionId, repo, dryRun: false, candidates, results, stats };
}

/**
 * 编译新会话冷启动 / 子代理开工简报，严格不超过 maxChars 字。
 * @param {{ repo?: string, sessionId?: string, task?: string, maxChars?: number, swapDir?: string, injectedVersions?: Record<string, string> }} opts
 */
export function compileContextBrief({
  repo = "default",
  sessionId = "",
  task = "",
  maxChars = 1500,
  swapDir,
  injectedVersions,
} = {}) {
  const budget = Math.max(1, Math.floor(Number(maxChars) || 1500));
  const dir = swapDir || defaultSwapDir();
  const taskText = clip(sanitizeSecrets(task), 300);
  const sections = [];
  const state = sessionId ? loadCarryState(sessionId, dir) : null;
  const versionSource = injectedVersions != null ? injectedVersions : state?.injected_versions;
  const updatedVersions =
    versionSource && typeof versionSource === "object" ? { ...versionSource } : {};
  const stats = {
    projectItems: 0,
    ownerItems: 0,
    sessionConstraints: 0,
    sessionDecisions: 0,
    sessionOpenTasks: 0,
    modifiedFiles: 0,
    swapHits: 0,
    dedupedItems: 0,
    charsSavedByDedupe: 0,
    expiredSkipped:
      readProjectStore(projectFilePath(repo, "repo", dir)).filter((r) => isTtlExpired(r)).length +
      readProjectStore(projectFilePath(repo, "owner", dir)).filter((r) => isTtlExpired(r)).length,
    budget,
    truncated: false,
  };

  // 1. 项目长期铁律与相关决策（硬约束与全局偏好始终兜底带入，防止子代理失忆）
  const recalledItems = recallProjectMemory({ repo, query: taskText, topK: 4, includeOwner: true, swapDir: dir }).items;
  const seenIds = new Set(recalledItems.map((it) => it.id));
  const fallback = recallProjectMemory({ repo, query: "", topK: 20, includeOwner: true, swapDir: dir });
  for (const it of fallback.items) {
    if (seenIds.has(it.id) || it.status !== "active") continue;
    if (it.kind !== "constraint" && it.scope !== "owner") continue;
    recalledItems.push(it);
    seenIds.add(it.id);
    if (recalledItems.length >= 4) break;
  }
  const projectLines = [];
  const dedupedIds = [];
  for (const it of recalledItems.slice(0, 4)) {
    if (it.scope === "owner") stats.ownerItems += 1;
    else stats.projectItems += 1;
    const ver = crypto
      .createHash("sha1")
      .update(String(it.content || ""))
      .digest("hex")
      .slice(0, 8);
    if (updatedVersions[it.id] === ver) {
      stats.dedupedItems += 1;
      stats.charsSavedByDedupe += `- [${it.kind}] ${it.content}`.length;
      dedupedIds.push(it.id);
      continue;
    }
    updatedVersions[it.id] = ver;
    projectLines.push(`- [${it.kind}] ${it.content}`);
  }
  if (dedupedIds.length) {
    projectLines.push(
      `- [同会话已注入未变更] 沿用前文铁律（${dedupedIds.length} 条：${dedupedIds.join(", ")}）`,
    );
  }
  if (projectLines.length) sections.push({ title: "【项目长期铁律与相关决策】", lines: projectLines });

  // 2. 当前会话热状态
  if (state) {
    const units = Array.isArray(state.carried_units) ? state.carried_units : [];
    const active = units.filter((u) => u && u.status === "active");
    const cons = active.filter((u) => u.kind === "constraint").slice(0, 2);
    const decs = active
      .filter((u) => u.kind === "decision")
      .sort((a, b) => Number(b.step_index || 0) - Number(a.step_index || 0))
      .slice(0, 2);
    const todos = active
      .filter((u) => u.kind === "open_task")
      .sort((a, b) => Number(b.step_index || 0) - Number(a.step_index || 0))
      .slice(0, 3);
    const modFiles = [];
    const seenFiles = new Set();
    for (const u of active) {
      if (u.kind !== "file_state") continue;
      for (const f of Array.isArray(u.files) ? u.files : []) {
        const key = String(f).toLowerCase();
        if (seenFiles.has(key) || modFiles.length >= 6) continue;
        seenFiles.add(key);
        modFiles.push(String(f));
      }
    }
    stats.sessionConstraints = cons.length;
    stats.sessionDecisions = decs.length;
    stats.sessionOpenTasks = todos.length;
    stats.modifiedFiles = modFiles.length;

    const hotLines = [];
    if (state.round) hotLines.push(`- 会话轮次：第 ${state.round} 轮`);
    for (const u of cons) hotLines.push(`- 硬约束：${clip(sanitizeSecrets(u.summary || u.raw_text), 120)}`);
    for (const u of decs) hotLines.push(`- 最新决策：${clip(sanitizeSecrets(u.summary || u.raw_text), 120)}`);
    for (const u of todos) hotLines.push(`- 未闭环待办：${clip(sanitizeSecrets(u.summary || u.raw_text), 120)}`);
    if (modFiles.length) hotLines.push(`- 已修改文件：${modFiles.join(", ")}`);
    if (hotLines.length) sections.push({ title: "【当前会话热状态】", lines: hotLines });
  }

  // 3. 相关 Swap 冷区指针
  if (sessionId) {
    const sw = localSwapRecall({ sessionId, query: taskText, topK: 2, swapDir: dir });
    const swapLines = sw.items.slice(0, 2).map((it) => `- [Swap·${it.kind}] ${needleHint(it.content, taskText, 130)}`);
    stats.swapHits = swapLines.length;
    if (swapLines.length) sections.push({ title: "【相关 Swap 冷区指针】", lines: swapLines });
  }

  const lead = `【开工简报 · repo:${safeRepoName(repo)}${sessionId ? ` · session:${String(sessionId).slice(0, 24)}` : ""}】`;
  const out = [lead];
  let used = lead.length + 1;
  for (const sec of sections) {
    if (used + sec.title.length + 2 > budget) {
      stats.truncated = true;
      break;
    }
    let added = 0;
    for (const line of sec.lines) {
      const titleCost = added === 0 ? sec.title.length + 2 : 0;
      if (used + titleCost + line.length + 1 > budget) {
        stats.truncated = true;
        break;
      }
      if (added === 0) {
        out.push("", sec.title);
        used += sec.title.length + 2;
      }
      out.push(line);
      used += line.length + 1;
      added += 1;
    }
    if (added < sec.lines.length) stats.truncated = true;
  }

  let brief = out.join("\n").trim();
  if (brief.length > budget) {
    brief = brief.slice(0, budget).trimEnd();
    stats.truncated = true;
  }
  return {
    brief,
    chars: brief.length,
    repo: String(repo || "default"),
    sessionId: sessionId || null,
    stats,
    injectedVersions: updatedVersions,
  };
}
