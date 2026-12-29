/**
 * 纯 JS 零外部依赖的本地虚拟内存压缩引擎（Standalone Mode）。
 * 完整对齐 memory_bridge/app/compactor 核心算法：
 *  - 6 类工作事件抽取 + 科普/表格/标题防误抽 + 全谱系密钥脱敏
 *  - 4 项归约（同文件合并 / 决策替代墓碑 / 同类已解决报错聚合 / 跨文件防误关待办闭环）
 *  - 多轮增量 carry_state（抗复印机失真）+ prefix_hash 稳定前缀 + 工作区状态快照
 *  - 本地 JSON Swap 持久化 + 符号/千分位数字精确回捞（零原生二进制依赖，全平台通用）
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const KIND_IMPORTANCE = {
  constraint: 0.95,
  open_task: 0.92,
  decision: 0.86,
  error_fix: 0.80,
  file_state: 0.72,
  exploration: 0.35,
};

const WRITE_TOOLS = new Set([
  "edit_file",
  "write_file",
  "apply_edits",
  "replace_file_content",
  "multi_replace_file_content",
  "edit",
  "write",
]);

const READ_ONLY_TOOLS = new Set([
  "read_file",
  "read",
  "grep",
  "grep_search",
  "glob",
  "find_by_name",
  "list_dir",
  "batch_search",
  "quick_outline",
]);

const FILE_PATH_RE =
  /(?:[a-zA-Z]:[\\/])?(?:[\w.\-]+[\\/])+[\w.\-]+\.(?:py|ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|yaml|yml|toml|sql|sh|ps1|html|css|go|rs|java|cpp|h|txt)\b/g;
const SYMBOL_RE = /`([A-Za-z_][\w.\-:/]{1,64})`/g;
const SENT_SPLIT_RE =
  /(?:\r?\n)+|(?<=[。！？!?；;])\s*|(?=[，,]\s*(?:另外|此外|同时|还有|并且))|(?=\s+and\s+(?:remember to|don't forget|also\b|still need|need to))/i;

const CONSTRAINT_RE =
  /(?:必须|不要|禁止|严禁|不能|不得|不可|绝不能|切忌|务必|一律|保持.*不动|零回归|零漂移|零改动|不要动|只能|优先使用|统一使用|注意防污染|彻底隔离|绝不.*混用|\bmust\b|\bnever\b|\bdo not\b|\bdon't\b|\bstrictly\b|\bforbidden\b|\bprohibited\b|\bkeep .* (?:frozen|untouched|unchanged)\b|\balways (?:use|keep|ensure|preserve|record|store)\b)/i;
const OPEN_TASK_RE =
  /(?:待会儿|一会儿|回头|下一步|接下来|别忘了|记得要|待办\s*[A-Z0-9：:]|需要补|还要补|还要写|还要改|还要跑|还要验证|后续再|后续制作|稍后补|稍后处理|\bTODO\b|\bFIXME\b|\bnext step\b|\bfollow[- ]?up\b|\bremember to\b|\bdon't forget to\b|\bstill need(?:s)? to\b|\bneed to (?:add|fix|update|write|implement|test|verify|migrate)\b|\bremaining task\b)/i;
const ALREADY_DONE_IN_SENT_RE =
  /(?:已完成|已经完成|已补齐|已经补齐|已修好|已经修好|已实现|已经实现|已落地|已同步|已修复|全绿|通过了|完成啦|搞定啦|崩盘|翻车|仅把|\balready (?:done|fixed|implemented|completed|added)\b)/i;
const HYPOTHETICAL_RE =
  /(?:比如|例如|譬如|举个例子|通病是|结果往往是|往往会|一般会|通常用来|对应 .* 里的|适合用于|如果.*就|假设|万一|常见做法是|意味着|本质上是|换句话说|\bfor example\b|\be\.g\.\b|\bsuch as\b|\btypically\b|\busually\b|\bin general\b|\bhypothetical(?:ly)?\b)/i;
const DECISION_RE =
  /(?:决定|方案定为|改为|改用|采用|定为|根因是|根因在于|结论[：:]|确认使用|最终选择|放弃.*改|不走.*改走|保留.*默认关|默认关闭|解耦为|拆分为|确立.*架构|一核三模|\[main\s+[0-9a-f]{7}\]|\bcommit\s+`?[0-9a-f]{7}`?|\bdecided\b|\broot cause\b|\bconclusion\b|\bswitch(?:ed)? to\b|\bmigrat(?:ed|ing) to\b|\bwe will use\b|\bchose\b|\bopting for\b|\barchitecture\s*:)/i;
const SUPERSEDE_RE =
  /(?:改成|改为|改用|换成|换用|替换成|替换为|放弃|不再使用|不再用|取消|推翻|instead of|replace(?:d)? .* with|switch(?:ed)? to|migrat(?:ed|ing) to|drop(?:ped)? .* in favor of)/i;
const ERROR_RE =
  /(?:Traceback|Error:|Exception:|FAILED|AssertionError|TypeError|ValueError|KeyError|ModuleNotFoundError|SyntaxError|ReferenceError|RangeError|ENOENT|EACCES|Command exited with code [1-9]|报错|失败|异常|崩了|挂了|不通过)/i;
const PASS_RE =
  /(?:\b\d+\s+passed\b|all (?:\d+ )?tests? pass(?:ed)?|0 failed|Command exited with code 0|已修复|修好了|问题解决|全绿|通过了|搞定啦|验证通过)/i;
const QUESTION_HINT_RE =
  /(?:能不能|可不可以|是不是|有没有|为什么|怎么|如何|啥|什么|吗[？?]?$|呢[？?]?$|^(?:can|could|should|would|is|are|do|does|did|what|why|how)\b.*\?$)/i;
const DONE_RE =
  /(?:已完成|已补齐|已添加|已修好|已实现|搞定啦|已通过|全绿|\bcompleted\b|\bdone\b|\bfixed\b|\bresolved\b|\bimplemented\b|\bfinished\b|\bmerged\b|\ball (?:\d+ )?tests? pass(?:ed)?\b)/i;
const SECRET_RE =
  /(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9\-]{16,}|Bearer\s+[A-Za-z0-9._\-]{20,}|(?:api_key|secret_key|access_token|password)\s*[:=]\s*['"]?[A-Za-z0-9._\-]{12,}['"]?)/gi;

export function sanitizeSecrets(text) {
  return String(text || "").replace(SECRET_RE, "[REDACTED_SECRET]");
}

export function clip(text, limit = 200) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  return s.length <= limit ? s : s.slice(0, limit - 1).trimEnd() + "…";
}

function clipHeadTail(text, limit = 2200) {
  const s = String(text || "").trim();
  if (s.length <= limit) return s;
  const half = Math.floor((limit - 20) / 2);
  return `${s.slice(0, half).trimEnd()}\n…[中间省略]…\n${s.slice(-half).trimStart()}`;
}

export function extractFiles(text) {
  if (!text) return [];
  const seen = new Set();
  const out = [];
  for (const m of String(text).matchAll(FILE_PATH_RE)) {
    let norm = m[0].replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (norm.length > 2 && norm[1] === ":") {
      const parts = norm.split("/");
      if (parts.length > 3) norm = parts.slice(-3).join("/");
    }
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(norm);
    }
  }
  return out;
}

export function extractSymbols(text) {
  if (!text) return [];
  const seen = new Set();
  const out = [];
  for (const m of String(text).matchAll(SYMBOL_RE)) {
    const s = m[1];
    if (s && s.length >= 2 && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

function bigrams(text) {
  const clean = String(text || "").toLowerCase().replace(/[\s\W_]+/g, "");
  const set = new Set();
  if (clean.length < 2) {
    if (clean) set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

export function overlap(a, b) {
  const ga = bigrams(a);
  const gb = bigrams(b);
  if (!ga.size || !gb.size) return 0;
  let inter = 0;
  for (const g of ga) {
    if (gb.has(g)) inter += 1;
  }
  return inter / Math.max(1, Math.min(ga.size, gb.size));
}

function splitSentences(text) {
  const out = [];
  for (const raw of String(text || "").split(SENT_SPLIT_RE)) {
    let s = raw.trim();
    if (!s || s.startsWith("```") || s.startsWith("|") || s.startsWith("> ") || s.startsWith("#")) continue;
    if (/^[\|\-:\s]+$/.test(s)) continue;
    s = s.replace(/^(?:[，,、]+|[-*•]+|\d+[.、)）]+|[)）])\s*/, "").trim();
    if (s.length < 8) continue;
    if (s.length <= 14 && (s.endsWith(":") || s.endsWith("："))) continue;
    out.push(s);
  }
  return out;
}

function extractErrorHeadline(text) {
  for (const line of String(text || "").split(/\r?\n/)) {
    const s = line.trim();
    if (s && ERROR_RE.test(s)) return clip(s, 140);
  }
  return clip(text, 140);
}

function extractTurnUnits(turn, seqRef, roundPrefix) {
  const units = [];
  const text = sanitizeSecrets(turn.content || "");
  const nextId = (prefix) => {
    seqRef.n += 1;
    return `${roundPrefix}${prefix}_${String(seqRef.n).padStart(4, "0")}`;
  };

  if (turn.role === "tool") {
    const tname = String(turn.name || "tool");
    const tfiles = extractFiles(text.slice(0, 2000));
    const tsyms = extractSymbols(text.slice(0, 2000)).slice(0, 8);
    if (WRITE_TOOLS.has(tname)) {
      const target = tfiles.slice(0, 3).join(", ") || "workspace";
      units.push({
        unit_id: nextId("file"),
        kind: "file_state",
        summary: clip(`修改/写入文件 ${target}`, 180),
        raw_text: clip(text, 1200) || `修改/写入文件 ${target}`,
        step_index: turn.step_index,
        role: "tool",
        importance: KIND_IMPORTANCE.file_state,
        status: "active",
        files: tfiles,
        symbols: tsyms,
        tool_name: tname,
        meta: {},
      });
      return units;
    }

    const isReadonly = READ_ONLY_TOOLS.has(tname);
    const isErr = turn.exit_code != null ? turn.exit_code !== 0 : (!isReadonly && ERROR_RE.test(text.slice(0, 1500)));
    if (isErr) {
      const headline = extractErrorHeadline(text);
      units.push({
        unit_id: nextId("err"),
        kind: "error_fix",
        summary: clip(`[${tname}] 失败: ${headline}`, 200),
        raw_text: clipHeadTail(text, 2200),
        step_index: turn.step_index,
        role: "tool",
        importance: KIND_IMPORTANCE.error_fix,
        status: "active",
        files: tfiles,
        symbols: tsyms,
        tool_name: tname,
        meta: { exit_code: turn.exit_code },
      });
      return units;
    }

    const target = tfiles.slice(0, 3).join(", ") || tname;
    const isPass = !isReadonly && PASS_RE.test(text.slice(0, 1500));
    units.push({
      unit_id: nextId("exp"),
      kind: "exploration",
      summary: clip(`[${tname}] ${isPass ? "通过/正常" : "已查/已读"} ${target}（原文 ${text.length} 字）`, 180),
      raw_text: clipHeadTail(text, 2200),
      step_index: turn.step_index,
      role: "tool",
      importance: isPass ? 0.45 : KIND_IMPORTANCE.exploration,
      status: "active",
      files: tfiles,
      symbols: tsyms,
      tool_name: tname,
      meta: { passed: isPass, raw_chars: text.length },
    });
    return units;
  }

  let matchedAny = false;
  const turnFiles = extractFiles(text.slice(0, 3000));
  for (const sent of splitSentences(text)) {
    const sentShort = sent.length > 400 ? clip(sent, 220) : sent;
    const isQuestion = /[?？吗呢]$/.test(sent) || QUESTION_HINT_RE.test(sent);
    const isHypo = turn.role === "assistant" && HYPOTHETICAL_RE.test(sent);
    const sFiles = extractFiles(sent);
    const files = sFiles.length ? sFiles : turnFiles.slice(0, 3);
    const symbols = extractSymbols(sent);

    if (turn.role === "user" && CONSTRAINT_RE.test(sent) && !isQuestion) {
      units.push({
        unit_id: nextId("cons"),
        kind: "constraint",
        summary: clip(`用户约束：${sentShort}`, 200),
        raw_text: sent,
        step_index: turn.step_index,
        role: turn.role,
        importance: KIND_IMPORTANCE.constraint,
        status: "active",
        files,
        symbols,
        tool_name: "",
        meta: {},
      });
      matchedAny = true;
      continue;
    }

    if (OPEN_TASK_RE.test(sent) && !isQuestion && !isHypo && !ALREADY_DONE_IN_SENT_RE.test(sent)) {
      units.push({
        unit_id: nextId("todo"),
        kind: "open_task",
        summary: clip(`待办：${sentShort}`, 200),
        raw_text: sent,
        step_index: turn.step_index,
        role: turn.role,
        importance: KIND_IMPORTANCE.open_task,
        status: "active",
        files,
        symbols,
        tool_name: "",
        meta: {},
      });
      matchedAny = true;
      continue;
    }

    if (DECISION_RE.test(sent) && !isQuestion && !isHypo) {
      units.push({
        unit_id: nextId("dec"),
        kind: "decision",
        summary: clip(`决策：${sentShort}`, 200),
        raw_text: sent,
        step_index: turn.step_index,
        role: turn.role,
        importance: KIND_IMPORTANCE.decision,
        status: "active",
        files,
        symbols,
        tool_name: "",
        meta: {},
      });
      matchedAny = true;
      continue;
    }
  }

  if (!matchedAny && text.trim()) {
    const prefix = turn.role === "user" ? "用户" : "助手";
    units.push({
      unit_id: nextId("exp"),
      kind: "exploration",
      summary: clip(`${prefix}（第 ${turn.step_index} 步）：${text}`, 180),
      raw_text: clip(text, 1500),
      step_index: turn.step_index,
      role: turn.role,
      importance: turn.role === "user" ? 0.42 : KIND_IMPORTANCE.exploration,
      status: "active",
      files: turnFiles,
      symbols: extractSymbols(text.slice(0, 2000)).slice(0, 8),
      tool_name: "",
      meta: {},
    });
  }
  return units;
}

function reduceUnits(units, allTurns) {
  // 1. 同文件写覆盖
  const lastFile = new Map();
  const fileCount = new Map();
  for (const u of units) {
    if (u.kind !== "file_state" || !u.files.length) continue;
    const primary = u.files[0].toLowerCase();
    fileCount.set(primary, (fileCount.get(primary) || 0) + 1);
    const prev = lastFile.get(primary);
    if (prev && prev.unit_id !== u.unit_id) {
      prev.status = "superseded";
      prev.superseded_by = u.unit_id;
    }
    lastFile.set(primary, u);
  }
  for (const [primary, u] of lastFile.entries()) {
    const cnt = fileCount.get(primary) || 1;
    if (cnt > 1 && !u.summary.includes("累计改动")) {
      u.summary = `${u.summary}（本会话累计改动 ${cnt} 次，已合并旧记录）`;
    }
  }

  // 2. 决策冲突替代
  const decisions = units.filter((u) => u.kind === "decision" && u.status === "active");
  for (let i = 0; i < decisions.length; i += 1) {
    const cur = decisions[i];
    const hasSig = SUPERSEDE_RE.test(cur.raw_text);
    const curFiles = new Set(cur.files.map((f) => f.toLowerCase()));
    const curSyms = new Set(cur.symbols);
    for (let j = 0; j < i; j += 1) {
      const prev = decisions[j];
      if (prev.status !== "active") continue;
      const sharedFile = prev.files.some((f) => curFiles.has(f.toLowerCase()));
      const sharedSym = prev.symbols.some((s) => curSyms.has(s));
      const sim = overlap(cur.raw_text, prev.raw_text);
      if ((hasSig && (sharedFile || sharedSym || sim >= 0.22)) || sim >= 0.55) {
        prev.status = "superseded";
        prev.superseded_by = cur.unit_id;
      }
    }
  }

  // 3. 报错闭环折叠
  const passSteps = [];
  for (const t of allTurns) {
    const txt = String(t.content || "").slice(0, 1500);
    if ((t.role === "tool" && t.exit_code === 0 && PASS_RE.test(txt)) || (t.role === "assistant" && PASS_RE.test(txt))) {
      passSteps.push({ step: t.step_index, files: new Set(extractFiles(txt).map((f) => f.toLowerCase())), text: txt });
    }
  }
  for (const u of units) {
    if (u.kind !== "error_fix" || u.status !== "active") continue;
    for (const p of passSteps) {
      if (p.step <= u.step_index) continue;
      const fileHit = u.files.some((f) => p.files.has(f.toLowerCase()));
      if (fileHit || /\b\d+\s+passed\b|全绿|已修复|修好了/i.test(p.text)) {
        u.status = "resolved";
        u.importance = 0.45;
        u.summary = `[已解决] ${u.summary}（于第 ${p.step} 步验证通过）`;
        break;
      }
    }
  }

  // 4. 待办闭环消除（跨不同文件防误关）
  for (const u of units) {
    if (u.kind !== "open_task" || u.status !== "active") continue;
    const uFiles = new Set(u.files.map((f) => f.toLowerCase()));
    const uSyms = new Set(u.symbols);
    for (const t of allTurns) {
      if (t.step_index <= u.step_index || t.role !== "assistant") continue;
      const txt = String(t.content || "");
      if (!DONE_RE.test(txt)) continue;
      const tFiles = new Set(extractFiles(txt).map((f) => f.toLowerCase()));
      const hasFileOverlap = [...uFiles].some((f) => tFiles.has(f));
      if (uFiles.size > 0 && tFiles.size > 0 && !hasFileOverlap) continue;
      const hasSymOverlap = [...uSyms].some((s) => txt.includes(s));
      if (hasFileOverlap || hasSymOverlap || overlap(u.raw_text, txt) >= 0.32) {
        u.status = "closed";
        break;
      }
    }
  }

  // 5. 同类已解决报错聚合
  const resolvedGroups = new Map();
  for (const u of units) {
    if (u.kind === "error_fix" && u.status === "resolved") {
      const key = `${u.tool_name || "cmd"}::${(u.files[0] || "").toLowerCase()}`;
      if (!resolvedGroups.has(key)) resolvedGroups.set(key, []);
      resolvedGroups.get(key).push(u);
    }
  }
  for (const grp of resolvedGroups.values()) {
    if (grp.length <= 1) continue;
    grp.sort((a, b) => a.step_index - b.step_index);
    const latest = grp[grp.length - 1];
    for (const older of grp.slice(0, -1)) {
      older.status = "folded";
      older.superseded_by = latest.unit_id;
    }
    latest.summary = `[已解决×${grp.length}] 曾失败 ${grp.length} 次（末次：${latest.summary.replace("[已解决] ", "")}）`;
  }

  return units;
}

function packLines(header, items, budget) {
  if (!items.length || budget <= header.length + 10) return { text: "", kept: [], dropped: items.map((x) => x.u) };
  const lines = [header];
  let used = header.length + 1;
  const kept = [];
  const dropped = [];
  for (const item of items) {
    const line = `- ${item.text}`;
    if (used + line.length + 1 <= budget) {
      lines.push(line);
      used += line.length + 1;
      kept.push(item.u);
    } else {
      dropped.push(item.u);
    }
  }
  return { text: kept.length ? lines.join("\n") : "", kept, dropped };
}

export function defaultSwapDir() {
  return path.join(os.homedir(), ".dsh", "memory-bridge-swap");
}

const MAX_NAME_LEN = 80;
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function safeFileName(sessionId) {
  let s = String(sessionId ?? "default")
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^[._]+|[._]+$/g, "")
    .slice(0, MAX_NAME_LEN)
    .replace(/[._]+$/g, "");
  if (!s) return "default";
  if (WIN_RESERVED_RE.test(s.split(".")[0])) s = `_${s.slice(0, MAX_NAME_LEN - 1)}`;
  return s || "default";
}

function resolveSwapPath(swapDir, sessionId, suffix) {
  const root = path.resolve(swapDir || defaultSwapDir());
  const name = safeFileName(sessionId);
  const candidate = path.resolve(root, `${name}${suffix}`);
  const rel = path.relative(root, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    return path.join(root, `default${suffix}`);
  }
  return candidate;
}

/** 从磁盘加载指定会话的跨轮 carry_state（重启不断链；损坏/非法 JSON 自动回退 null）。 */
export function loadCarryState(sessionId, swapDir = defaultSwapDir()) {
  try {
    const fp = resolveSwapPath(swapDir, sessionId, ".state.json");
    if (!fs.existsSync(fp)) return null;
    const parsed = JSON.parse(fs.readFileSync(fp, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** 将指定会话的 carry_state 原子持久化到磁盘。 */
export function saveCarryState(sessionId, state, swapDir = defaultSwapDir()) {
  if (!state || typeof state !== "object" || Array.isArray(state)) return;
  let tmp = "";
  try {
    const dir = path.resolve(swapDir || defaultSwapDir());
    fs.mkdirSync(dir, { recursive: true });
    const fp = resolveSwapPath(dir, sessionId, ".state.json");
    tmp = `${fp}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
    fs.renameSync(tmp, fp);
  } catch {
    // 持久化失败不阻断压缩主流程
    try {
      if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
  }
}

function persistSwap(swapDir, sessionId, units) {
  let tmp = "";
  try {
    const dir = path.resolve(swapDir || defaultSwapDir());
    fs.mkdirSync(dir, { recursive: true });
    const fp = resolveSwapPath(dir, sessionId, ".json");
    let existing = [];
    if (fs.existsSync(fp)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(fp, "utf-8"));
        if (Array.isArray(parsed)) existing = parsed.filter((it) => it && typeof it === "object");
      } catch {
        // 损坏/截断的旧 Swap 文件自愈：丢弃脏数据并以干净数组重建
        existing = [];
      }
    }
    const seen = new Set(existing.map((it) => String(it.content ?? "")));
    let added = 0;
    for (const u of units) {
      const tag = `[${u.kind}|step=${u.step_index}|${u.status}]`;
      const fileHint = u.files.length ? ` files=${u.files.slice(0, 3).join(",")}` : "";
      const content = `${tag}${fileHint} ${String(u.raw_text || u.summary).slice(0, 2200)}`;
      if (seen.has(content)) continue;
      existing.push({
        id: `sw_${crypto.randomBytes(6).toString("hex")}`,
        kind: u.kind,
        status: u.status,
        step_index: u.step_index,
        importance: u.importance,
        content,
      });
      seen.add(content);
      added += 1;
    }
    tmp = `${fp}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(existing, null, 2), "utf-8");
    fs.renameSync(tmp, fp);
    return added;
  } catch {
    try {
      if (tmp && fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup failure
    }
    return 0;
  }
}

/**
 * 本地纯 JS Swap 回捞（字符二元组 + 精确常量/千分位数字命中）。
 */
export function localSwapRecall({ sessionId, query, topK = 5, swapDir = defaultSwapDir() }) {
  let rows = [];
  try {
    const fp = resolveSwapPath(swapDir, sessionId, ".json");
    if (!fs.existsSync(fp)) return { session_id: sessionId, count: 0, items: [] };
    const parsed = JSON.parse(fs.readFileSync(fp, "utf-8"));
    rows = Array.isArray(parsed) ? parsed.filter((r) => r && typeof r === "object") : [];
  } catch {
    return { session_id: sessionId, count: 0, items: [] };
  }

  const tokens = String(query || "").match(/[A-Za-z_][A-Za-z0-9_.\-/]{2,}|[0-9]{4,}|[\u4e00-\u9fff]{2,}/g) || [];
  const scored = [];
  for (const row of rows) {
    const content = String(row.content ?? "");
    const low = content.toLowerCase();
    const lowNoComma = low.replace(/(?<=\d),(?=\d)/g, "");
    const hits = tokens.filter((t) => low.includes(t.toLowerCase()) || lowNoComma.includes(t.toLowerCase()));
    const bgScore = overlap(query, content.slice(0, 1200));
    const exactScore = hits.length ? Math.min(1.0, 0.55 + 0.15 * hits.length) : 0;
    const score = Math.max(bgScore, exactScore);
    if (score >= 0.2) {
      scored.push({
        id: row.id,
        kind: row.kind,
        score: Number(score.toFixed(4)),
        source: exactScore >= bgScore ? "exact_needle" : "lexical",
        content: clipHeadTail(content, 700),
      });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, topK);
  return { session_id: sessionId, count: top.length, items: top };
}

/**
 * 纯 JS 内嵌版上下文压缩（零外部服务、零 LLM 成本）。
 */
export function localCompactContext({
  sessionId,
  messages = [],
  goal = "",
  keepRecentTurns = 4,
  budgetChars = 3200,
  adaptiveBudget = true,
  offload = true,
  swapDir = defaultSwapDir(),
  prevState = null,
  appendOnlyPrefix = false,
}) {
  const prevRound = Number(prevState?.round || 0);
  const prevMaxStep = prevState?.last_step_index != null ? Number(prevState.last_step_index) : -1;
  const carriedUnits = Array.isArray(prevState?.carried_units) ? prevState.carried_units.map((u) => ({ ...u })) : [];

  const allTurns = messages.map((m, i) => ({
    step_index: m.step_index != null ? Number(m.step_index) : i,
    role: String(m.role || "user").toLowerCase(),
    name: String(m.name || ""),
    content: String(m.content || ""),
    exit_code: m.exit_code != null ? Number(m.exit_code) : null,
  }));

  if (prevMaxStep >= 0 && allTurns.length > 0 && allTurns[0].step_index <= prevMaxStep) {
    const offset = prevMaxStep + 1;
    for (const t of allTurns) t.step_index += offset;
  }

  const rawTotalChars = allTurns.reduce((s, t) => s + t.content.length, 0);
  const dialogIdx = [];
  allTurns.forEach((t, idx) => {
    if (t.role === "user" || t.role === "assistant") dialogIdx.push(idx);
  });
  let coldTurns = allTurns;
  let hotTurns = [];
  if (keepRecentTurns > 0 && dialogIdx.length > keepRecentTurns) {
    const cut = dialogIdx[dialogIdx.length - keepRecentTurns];
    coldTurns = allTurns.slice(0, cut);
    hotTurns = allTurns.slice(cut);
  } else if (keepRecentTurns > 0) {
    coldTurns = [];
    hotTurns = allTurns;
  }

  const coldRawChars = coldTurns.reduce((s, t) => s + t.content.length, 0);
  const curRound = prevRound + 1;
  const seqRef = { n: 0 };
  let newUnits = [];
  for (const t of coldTurns) {
    newUnits.push(...extractTurnUnits(t, seqRef, `r${curRound}_`));
  }
  newUnits = reduceUnits(newUnits, allTurns);

  let units = newUnits;
  if (carriedUnits.length) {
    const seenIds = new Set(carriedUnits.map((u) => u.unit_id));
    units = reduceUnits([...carriedUnits, ...newUnits.filter((u) => !seenIds.has(u.unit_id))], allTurns);
  }

  const maxStep = allTurns.reduce((mx, t) => Math.max(mx, t.step_index), Math.max(0, prevMaxStep));

  // 动态自适应预算：防止单轮极短冷区时摘要反而大于原文，触发 DSH 的 summary-is-not-smaller 校验失败；
  // 多轮滚动压缩时将跨轮继承的 carriedUnits 纳入基准，避免短增量轮次把历史约束/决策挤出 Tier 1。
  const carriedChars = carriedUnits.reduce((s, u) => s + String(u.summary || "").length, 0);
  const basisChars = coldRawChars + carriedChars * 2;
  const effectiveBudget =
    adaptiveBudget && basisChars > 0
      ? Math.min(budgetChars, Math.max(carriedUnits.length ? 600 : 240, Math.floor(basisChars * 0.62)))
      : budgetChars;

  // Tier 1: 核心约束与决策
  const TIER1_HEADER = "【核心约束与已定决策（稳定前缀）】";
  const coreUnits = units
    .filter((u) => u.status === "active" && (u.kind === "constraint" || u.kind === "decision"))
    .sort((a, b) => (a.kind === "constraint" ? 0 : 1) - (b.kind === "constraint" ? 0 : 1) || a.step_index - b.step_index);
  const tier1Budget = Math.floor(effectiveBudget * 0.45);
  const prevPrefixLines = Array.isArray(prevState?.prefix_lines)
    ? prevState.prefix_lines.map((l) => String(l)).filter(Boolean)
    : [];
  let tier1;
  let prefixLines;
  if (appendOnlyPrefix && prevPrefixLines.length) {
    // 追加冻结前缀：原样保留上轮 Tier 1 所有行（0 字节偏移），新活跃约束/决策仅在预算内追加到末尾
    const lines = [...prevPrefixLines];
    const lineSet = new Set(lines);
    let used = TIER1_HEADER.length + 1 + lines.reduce((s, l) => s + l.length + 1, 0);
    const kept = [];
    const dropped = [];
    for (const u of coreUnits) {
      const line = `- ${u.summary}`;
      if (lineSet.has(line) && !kept.includes(u)) kept.push(u);
    }
    const prevIds = new Set(
      Array.isArray(prevState?.carried_units) ? prevState.carried_units.map((u) => u?.unit_id) : [],
    );
    for (const u of coreUnits) {
      if (prevIds.has(u.unit_id)) continue;
      const line = `- ${u.summary}`;
      if (lineSet.has(line)) {
        if (!kept.includes(u)) kept.push(u);
        continue;
      }
      if (used + line.length + 1 <= tier1Budget) {
        lines.push(line);
        lineSet.add(line);
        used += line.length + 1;
        kept.push(u);
      } else {
        dropped.push(u);
      }
    }
    prefixLines = lines;
    tier1 = { text: [TIER1_HEADER, ...lines].join("\n"), kept, dropped };
  } else {
    const packed = packLines(
      TIER1_HEADER,
      coreUnits.map((u) => ({ u, text: u.summary })),
      tier1Budget,
    );
    prefixLines = packed.text ? packed.text.split("\n").slice(1) : [];
    tier1 = { ...packed, text: packed.text };
  }
  const prefixBlock = tier1.text || "";
  const prefixHash = prefixBlock
    ? crypto.createHash("sha256").update(prefixBlock, "utf-8").digest("hex").slice(0, 16)
    : "";
  const prevPrefixBlock = typeof prevState?.prefix_block === "string" ? prevState.prefix_block : "";
  let prefixLcpRatio = 0;
  if (prevPrefixBlock && prefixBlock) {
    const maxLen = Math.min(prevPrefixBlock.length, prefixBlock.length);
    let i = 0;
    while (i < maxLen && prevPrefixBlock.charCodeAt(i) === prefixBlock.charCodeAt(i)) i += 1;
    prefixLcpRatio = Number((i / prevPrefixBlock.length).toFixed(4));
  }

  // 状态快照
  const modFiles = [];
  const seenMod = new Set();
  for (const u of units) {
    if (u.kind === "file_state" && u.status === "active") {
      for (const f of u.files) {
        if (!seenMod.has(f.toLowerCase()) && modFiles.length < 8) {
          seenMod.add(f.toLowerCase());
          modFiles.push(f);
        }
      }
    }
  }
  const stateLines = [];
  if (goal.trim()) stateLines.push(`- 当前目标：${goal.trim().slice(0, 120)}`);
  if (modFiles.length) stateLines.push(`- 已修改文件：${modFiles.join(", ")}`);
  const stateBlock = stateLines.length ? `【当前工作区状态快照】\n${stateLines.join("\n")}` : "";

  // Tier 2: 未闭环任务
  const openUnits = units
    .filter((u) => u.status === "active" && (u.kind === "open_task" || u.kind === "error_fix"))
    .sort((a, b) => (a.kind === "open_task" ? 0 : 1) - (b.kind === "open_task" ? 0 : 1) || b.step_index - a.step_index);
  const tier2 = packLines(
    "【未闭环任务与待解决问题】",
    openUnits.map((u) => ({ u, text: u.summary })),
    Math.floor(effectiveBudget * 0.25),
  );

  // Tier 3: 墓碑 + 限流文件改动 + 只读探索折叠 + 其余高优
  const keptIds = new Set([...tier1.kept, ...tier2.kept].map((u) => u.unit_id));
  const remBudget = Math.max(120, effectiveBudget - tier1.text.length - stateBlock.length - tier2.text.length);
  const fileStates = [];
  const otherHigh = [];
  const readonlyExpls = [];
  const tombstones = [];
  const offloadPool = [];

  for (const u of units) {
    if (keptIds.has(u.unit_id)) continue;
    if (u.status === "superseded") {
      offloadPool.push(u);
      if (u.kind === "decision") tombstones.push(u);
    } else if (u.status === "folded" || u.status === "closed") {
      offloadPool.push(u);
    } else if (u.kind === "exploration" && READ_ONLY_TOOLS.has(u.tool_name)) {
      readonlyExpls.push(u);
    } else if (u.kind === "file_state") {
      fileStates.push(u);
    } else if (u.kind !== "exploration") {
      otherHigh.push(u);
    } else {
      otherHigh.push(u);
    }
  }

  fileStates.sort((a, b) => b.step_index - a.step_index);
  const compItems = [
    ...otherHigh.filter((u) => u.kind !== "exploration").map((u) => ({ u, text: u.summary })),
    ...tombstones.slice(-4).map((u) => ({ u, text: `[已否决/替代] ${u.summary}` })),
    ...fileStates.slice(0, 5).map((u) => ({ u, text: u.summary })),
  ];
  offloadPool.push(...fileStates.slice(5));

  if (readonlyExpls.length >= 2) {
    const roChars = readonlyExpls.reduce((s, u) => s + Number(u.meta?.raw_chars || u.raw_text.length), 0);
    offloadPool.push(...readonlyExpls);
    compItems.push({
      u: readonlyExpls[readonlyExpls.length - 1],
      text: `[只读探索×${readonlyExpls.length}] 原文共 ${roChars} 字，细节已卸载 Swap`,
    });
  } else {
    for (const u of readonlyExpls) compItems.push({ u, text: u.summary });
  }
  for (const u of otherHigh.filter((x) => x.kind === "exploration")) {
    compItems.push({ u, text: u.summary });
  }

  const tier3 = packLines("【精选上下文状态与已验证进展】", compItems, remBudget);
  offloadPool.push(...tier1.dropped, ...tier2.dropped, ...tier3.dropped);

  let persisted = 0;
  if (offload && units.length) {
    persisted = persistSwap(swapDir, sessionId, units);
  }

  const swapBlock = offloadPool.length
    ? `【已卸载冷上下文目录（Swap: \`session:${sessionId}\`）】\n- 已折叠/卸载 ${offloadPool.length} 条冷记录，细节切勿凭印象猜测，可按需通过 Swap 回捞。`
    : "";

  const renderedPrompt = [tier1.text, stateBlock, tier2.text, tier3.text, swapBlock].filter(Boolean).join("\n\n");
  const carryState = {
    round: curRound,
    last_step_index: maxStep,
    carried_units: units.filter(
      (u) => ["constraint", "decision", "open_task", "file_state"].includes(u.kind) && ["active", "superseded"].includes(u.status),
    ),
    prefix_lines: prefixLines,
    prefix_block: prefixBlock,
  };

  return {
    session_id: sessionId,
    prefix_hash: prefixHash,
    rendered_prompt: renderedPrompt,
    carry_state: carryState,
    stats: {
      compaction_round: curRound,
      raw_total_chars: rawTotalChars,
      cold_raw_chars: coldRawChars,
      compacted_cold_chars: renderedPrompt.length,
      cold_compression_ratio: coldRawChars ? Number((renderedPrompt.length / coldRawChars).toFixed(4)) : 1.0,
      units_extracted: units.length,
      units_persisted: persisted,
      prefix_lcp_ratio: prefixLcpRatio,
    },
  };
}
