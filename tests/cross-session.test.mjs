import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createMemoryBridgeCompactionEngine } from "../lib/engine-factory.js";
import {
  compileContextBrief,
  isTtlExpired,
  promoteSessionToProject,
  recallProjectMemory,
  saveProjectMemory,
} from "../lib/cross-session.js";
import { localCompactContext, saveCarryState } from "../lib/local-compactor.js";
import { normalizeDshMessages } from "../lib/normalize.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mb-cross-"));
}

class FakeBasicEngine {
  constructor(ctx, cfg) {
    this.ctx = ctx;
    this.basicConfig = cfg;
  }
  async summarize() {
    throw new Error("should not call LLM fallback");
  }
}

test("跨项目命名空间隔离 + owner 全局偏好联合召回 + 原子落盘与同文去重", () => {
  const tmpDir = makeTempDir();
  try {
    const a = saveProjectMemory({
      repo: "repoA",
      kind: "constraint",
      content: "严禁改动 repoA 的 v2_final 默认参数",
      files: ["app/a.py"],
      swapDir: tmpDir,
    });
    const b = saveProjectMemory({
      repo: "repoB",
      kind: "decision",
      content: "repoB 必须使用 Postgres 连接池",
      files: ["src/db.ts"],
      swapDir: tmpDir,
    });
    const o = saveProjectMemory({
      repo: "repoA",
      scope: "owner",
      kind: "preference",
      content: "全局偏好：所有工程保持零外部运行时依赖",
      swapDir: tmpDir,
    });
    assert.equal(a.status, "written");
    assert.equal(b.status, "written");
    assert.equal(o.status, "written");

    const projectsDir = path.join(tmpDir, "projects");
    assert.ok(fs.existsSync(path.join(projectsDir, "repoA.json")));
    assert.ok(fs.existsSync(path.join(projectsDir, "repoB.json")));
    assert.ok(fs.existsSync(path.join(projectsDir, "_owner.json")));
    assert.equal(fs.readdirSync(projectsDir).filter((f) => f.includes(".tmp.")).length, 0);

    const ra = recallProjectMemory({
      repo: "repoA",
      query: "v2_final 默认参数 零外部运行时依赖",
      swapDir: tmpDir,
    });
    const raText = ra.items.map((it) => it.content).join("\n");
    assert.match(raText, /v2_final/);
    assert.match(raText, /零外部运行时依赖/);
    assert.doesNotMatch(raText, /Postgres/);

    const rb = recallProjectMemory({
      repo: "repoB",
      query: "Postgres 零外部运行时依赖",
      swapDir: tmpDir,
    });
    const rbText = rb.items.map((it) => it.content).join("\n");
    assert.match(rbText, /Postgres/);
    assert.match(rbText, /零外部运行时依赖/);
    assert.doesNotMatch(rbText, /v2_final/);

    const rbNoOwner = recallProjectMemory({
      repo: "repoB",
      query: "零外部运行时依赖",
      includeOwner: false,
      swapDir: tmpDir,
    });
    assert.equal(rbNoOwner.count, 0);

    assert.equal(
      saveProjectMemory({
        repo: "repoA",
        kind: "constraint",
        content: "严禁改动 repoA 的 v2_final 默认参数",
        swapDir: tmpDir,
      }).status,
      "duplicate",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("密钥自动脱敏 + 决策冲突替代 + 双时间轴历史回溯与精确数字命中", () => {
  const tmpDir = makeTempDir();
  try {
    const dummyKey = `sk-${"A".repeat(32)}`;
    const old = saveProjectMemory({
      repo: "svc",
      kind: "decision",
      content: `初始方案在 app/core/cache.py 用 Redis，令牌 ${dummyKey}`,
      files: ["app/core/cache.py"],
      symbols: ["Redis"],
      swapDir: tmpDir,
    });
    assert.equal(old.status, "written");
    assert.match(old.item.content, /\[REDACTED_SECRET\]/);
    assert.doesNotMatch(old.item.content, /sk-AAAA/);

    const active = recallProjectMemory({ repo: "svc", query: "Redis cache.py", swapDir: tmpDir });
    assert.equal(active.count, 1);
    assert.equal(active.items[0].status, "active");
    assert.equal(active.items[0].tag, "");

    const next = saveProjectMemory({
      repo: "svc",
      kind: "decision",
      content: "复盘后决定放弃 Redis，改用本地 SQLite WAL 存 app/core/cache.py，上限 1,048,576",
      files: ["app/core/cache.py"],
      swapDir: tmpDir,
    });
    assert.equal(next.status, "written");
    assert.deepEqual(next.supersededIds, [old.item.id]);

    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, "projects", "svc.json"), "utf-8"));
    const oldRow = stored.items.find((it) => it.id === old.item.id);
    assert.equal(oldRow.status, "superseded");
    assert.ok(oldRow.t_created);
    assert.ok(oldRow.t_invalid);
    assert.ok(oldRow.t_created <= oldRow.t_invalid);
    assert.equal(oldRow.superseded_by, next.item.id);

    const activeOnly = recallProjectMemory({ repo: "svc", query: "Redis", swapDir: tmpDir });
    assert.equal(activeOnly.items.filter((it) => it.status === "superseded").length, 0);

    const byQuestion = recallProjectMemory({ repo: "svc", query: "以前为什么放弃 Redis", swapDir: tmpDir });
    assert.ok(
      byQuestion.items.some(
        (it) => it.status === "superseded" && it.tag === "[已替代]" && it.content.startsWith("[已替代]"),
      ),
    );

    const byFlag = recallProjectMemory({ repo: "svc", query: "Redis", includeHistory: true, swapDir: tmpDir });
    const histItem = byFlag.items.find((it) => it.id === old.item.id);
    assert.ok(histItem);
    assert.equal(histItem.status, "superseded");
    assert.ok(histItem.t_invalid);
    assert.equal(histItem.superseded_by, next.item.id);

    const byNumber = recallProjectMemory({ repo: "svc", query: "1,048,576", topK: 1, swapDir: tmpDir });
    assert.equal(byNumber.items[0].id, next.item.id);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("promoteSessionToProject：dryRun 不落盘，正式升格仅写入活跃硬约束与决策", () => {
  const tmpDir = makeTempDir();
  try {
    const state = {
      round: 1,
      last_step_index: 5,
      carried_units: [
        {
          unit_id: "r1_cons_0001",
          kind: "constraint",
          summary: "用户约束：严禁改动 v2_final 默认参数",
          raw_text: "严禁改动 v2_final 默认参数",
          status: "active",
          importance: 0.95,
          files: ["config/prod.yaml"],
          symbols: ["v2_final"],
          step_index: 0,
        },
        {
          unit_id: "r1_dec_0002",
          kind: "decision",
          summary: "决策：采用 SQLite WAL",
          raw_text: "决定采用 SQLite WAL 存 app/core/cache.py",
          status: "active",
          importance: 0.86,
          files: ["app/core/cache.py"],
          symbols: [],
          step_index: 1,
        },
        {
          unit_id: "r1_todo_0003",
          kind: "open_task",
          summary: "待办：补齐单测",
          raw_text: "待办：补齐单测",
          status: "active",
          importance: 0.92,
          files: [],
          symbols: [],
          step_index: 2,
        },
        {
          unit_id: "r1_old_0004",
          kind: "decision",
          summary: "决策：旧方案",
          raw_text: "旧方案已被替代",
          status: "superseded",
          importance: 0.86,
          files: [],
          symbols: [],
          step_index: 3,
        },
      ],
    };
    saveCarryState("session_p1", state, tmpDir);

    const dry = promoteSessionToProject({ sessionId: "session_p1", repo: "proj", swapDir: tmpDir, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.candidates.length, 2);
    assert.equal(dry.stats.written, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, "projects", "proj.json")), false);

    const real = promoteSessionToProject({ sessionId: "session_p1", repo: "proj", swapDir: tmpDir });
    assert.equal(real.dryRun, false);
    assert.equal(real.stats.scanned, 4);
    assert.equal(real.stats.candidates, 2);
    assert.equal(real.stats.written, 2);
    assert.equal(real.stats.duplicates, 0);
    assert.deepEqual(real.results.map((r) => r.status), ["written", "written"]);

    const recalled = recallProjectMemory({ repo: "proj", query: "v2_final SQLite WAL 补齐单测", swapDir: tmpDir });
    assert.equal(recalled.count, 2);
    assert.doesNotMatch(recalled.items.map((it) => it.content).join("\n"), /补齐单测/);

    const again = promoteSessionToProject({ sessionId: "session_p1", repo: "proj", swapDir: tmpDir });
    assert.equal(again.stats.written, 0);
    assert.equal(again.stats.duplicates, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("compileContextBrief：严格 <= 1500 字且同时含项目铁律、会话未闭环待办与 Swap 命中", () => {
  const tmpDir = makeTempDir();
  try {
    saveProjectMemory({
      repo: "memory_bridge",
      kind: "constraint",
      content: "严禁改动上层 v2_final 任何代码或配置文件",
      files: ["app/v2_final/config.yaml"],
      swapDir: tmpDir,
    });
    saveProjectMemory({
      scope: "owner",
      kind: "preference",
      content: "全局偏好：保持零外部运行时依赖，纯 Node 18+ ESM",
      swapDir: tmpDir,
    });

    const compacted = localCompactContext({
      sessionId: "brief_s1",
      messages: normalizeDshMessages([
        { role: "user", content: [{ type: "text", text: "硬约束：本次升级只改插件目录，不碰上层。" }] },
        { role: "assistant", content: [{ type: "text", text: "待会儿需要补齐 tests/cross-session.test.mjs 并跑 npm test 验收。" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: { Path: "lib/cross-session.js" } }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "export function compile() {}\n".repeat(120) + "\nBRIEF_CONST = 7788\n" }],
          }],
        },
        { role: "user", content: [{ type: "text", text: "热区" }] },
        { role: "assistant", content: [{ type: "text", text: "热区答" }] },
      ]),
      keepRecentTurns: 1,
      swapDir: tmpDir,
    });
    saveCarryState("brief_s1", compacted.carry_state, tmpDir);
    assert.ok(fs.existsSync(path.join(tmpDir, "brief_s1.json")));

    const out = compileContextBrief({
      repo: "memory_bridge",
      sessionId: "brief_s1",
      task: "补齐跨会话记忆并回捞 BRIEF_CONST 7788",
      swapDir: tmpDir,
    });
    assert.ok(out.chars <= 1500);
    assert.equal(out.chars, out.brief.length);
    assert.equal(out.repo, "memory_bridge");
    assert.equal(out.sessionId, "brief_s1");
    assert.match(out.brief, /严禁改动上层 v2_final/);
    assert.match(out.brief, /零外部运行时依赖/);
    assert.match(out.brief, /未闭环待办/);
    assert.match(out.brief, /tests\/cross-session\.test\.mjs/);
    assert.match(out.brief, /BRIEF_CONST|7788/);
    assert.equal(out.stats.projectItems, 1);
    assert.equal(out.stats.ownerItems, 1);
    assert.ok(out.stats.sessionOpenTasks >= 1);
    assert.ok(out.stats.swapHits >= 1);

    const tight = compileContextBrief({
      repo: "memory_bridge",
      sessionId: "brief_s1",
      task: "BRIEF_CONST 7788",
      maxChars: 400,
      swapDir: tmpDir,
    });
    assert.ok(tight.chars <= 400);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MemoryBridgeCompactionEngine 宿主工具自动注册：5 个工具全部注册成功且可调用", async () => {
  const tmpDir = makeTempDir();
  try {
    const registeredTools = [];
    const registeredCommands = {};
    const mockCtx = {
      logger: { warn: () => {} },
      tools: { register: (t) => registeredTools.push(t) },
      command: (name) => ({ action: (fn) => { registeredCommands[name] = fn; } }),
    };
    const Engine = createMemoryBridgeCompactionEngine(FakeBasicEngine);
    const engine = new Engine(mockCtx, {
      swapDir: tmpDir,
      statsPath: path.join(tmpDir, "_stats.json"),
    });

    assert.deepEqual(registeredTools.map((t) => t.name), [
      "memory_bridge_swap_recall",
      "memory_bridge_project_remember",
      "memory_bridge_project_recall",
      "memory_bridge_promote",
      "memory_bridge_brief",
    ]);
    assert.equal(typeof registeredCommands["mb-stats"], "function");
    assert.equal(typeof registeredCommands["mb-brief"], "function");

    const byName = new Map(registeredTools.map((t) => [t.name, t]));

    const rem = JSON.parse(await byName.get("memory_bridge_project_remember").execute({
      repo: "eng_repo",
      kind: "constraint",
      content: "严禁改动 v2_final 任何配置",
    }));
    assert.equal(rem.status, "written");

    const rec = JSON.parse(await byName.get("memory_bridge_project_recall").execute({
      repo: "eng_repo",
      query: "v2_final",
      top_k: 3,
    }));
    assert.ok(rec.count >= 1);

    const pro = JSON.parse(await byName.get("memory_bridge_promote").execute({
      session_id: "missing_session",
      repo: "eng_repo",
      dry_run: true,
    }));
    assert.equal(pro.dryRun, true);
    assert.equal(pro.stats.candidates, 0);

    const brf = JSON.parse(await byName.get("memory_bridge_brief").execute({
      repo: "eng_repo",
      task: "v2_final 配置",
      max_chars: 1500,
    }));
    assert.ok(brf.chars <= 1500);
    assert.match(brf.brief, /严禁改动 v2_final/);

    const swp = JSON.parse(await byName.get("memory_bridge_swap_recall").execute({
      session_id: "missing_session",
      query: "v2_final",
    }));
    assert.equal(swp.count, 0);

    const stats = JSON.parse(fs.readFileSync(path.join(tmpDir, "_stats.json"), "utf-8"));
    assert.equal(stats.version, "0.4.0");
    assert.equal(stats.projectMemoriesSaved, 1);
    assert.equal(stats.projectRecalls, 1);
    assert.equal(stats.briefsCompiled, 1);
    assert.equal(stats.swapRecalls, 1);
    assert.doesNotMatch(engine.getFeedbackReport(), /v2_final/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ttlDays 写入过期时间，过期条目在 recall 与 compileContextBrief 中自动过滤", () => {
  const tmpDir = makeTempDir();
  try {
    const permanent = saveProjectMemory({
      repo: "ttl_repo",
      kind: "constraint",
      content: "永久约束：严禁改动 v2_final 默认参数",
      swapDir: tmpDir,
    });
    const temporary = saveProjectMemory({
      repo: "ttl_repo",
      kind: "constraint",
      content: "临时约束：ttl_only_flag 到期后应自动失效",
      ttlDays: 2,
      swapDir: tmpDir,
    });
    assert.equal(permanent.status, "written");
    assert.equal(permanent.item.t_expired, null);
    assert.equal(temporary.status, "written");
    assert.ok(temporary.item.t_expired);
    const ttlDelta = Date.parse(temporary.item.t_expired) - Date.now();
    assert.ok(ttlDelta > 86400_000 && ttlDelta <= 2 * 86400_000 + 5000);
    assert.equal(isTtlExpired(permanent.item), false);
    assert.equal(isTtlExpired(temporary.item), false);

    // 将 TTL 记忆的到期时间改为过去，模拟自然过期
    const fp = path.join(tmpDir, "projects", "ttl_repo.json");
    const stored = JSON.parse(fs.readFileSync(fp, "utf-8"));
    const row = stored.items.find((it) => it.id === temporary.item.id);
    row.t_expired = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(fp, JSON.stringify(stored, null, 2), "utf-8");
    assert.equal(isTtlExpired(row), true);
    assert.equal(isTtlExpired(row, Date.now() - 2000), false);

    const recalled = recallProjectMemory({
      repo: "ttl_repo",
      query: "v2_final ttl_only_flag 默认参数",
      swapDir: tmpDir,
    });
    assert.ok(recalled.items.some((it) => it.id === permanent.item.id));
    assert.ok(!recalled.items.some((it) => it.id === temporary.item.id));

    const brief = compileContextBrief({
      repo: "ttl_repo",
      task: "v2_final ttl_only_flag 默认参数",
      swapDir: tmpDir,
    });
    assert.match(brief.brief, /严禁改动 v2_final/);
    assert.doesNotMatch(brief.brief, /ttl_only_flag/);
    assert.equal(brief.stats.expiredSkipped, 1);

    // 非 active 状态即使 TTL 已过也不计入过期跳过
    row.status = "superseded";
    fs.writeFileSync(fp, JSON.stringify(stored, null, 2), "utf-8");
    assert.equal(isTtlExpired(row), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("compileContextBrief injectedVersions 同会话去重并在内容变更后刷新全文", () => {
  const tmpDir = makeTempDir();
  try {
    const saved = saveProjectMemory({
      repo: "dedupe_repo",
      kind: "constraint",
      content: "严禁修改 dedupe_target 配置文件",
      swapDir: tmpDir,
    });
    assert.equal(saved.status, "written");

    const first = compileContextBrief({
      repo: "dedupe_repo",
      task: "dedupe_target 配置",
      swapDir: tmpDir,
    });
    assert.match(first.brief, /严禁修改 dedupe_target 配置文件/);
    assert.equal(first.stats.dedupedItems, 0);
    assert.equal(first.stats.charsSavedByDedupe, 0);
    const firstVer = first.injectedVersions[saved.item.id];
    assert.match(firstVer, /^[0-9a-f]{8}$/);

    const second = compileContextBrief({
      repo: "dedupe_repo",
      task: "dedupe_target 配置",
      swapDir: tmpDir,
      injectedVersions: first.injectedVersions,
    });
    assert.doesNotMatch(second.brief, /严禁修改 dedupe_target 配置文件/);
    assert.match(
      second.brief,
      new RegExp(`- \\[同会话已注入未变更\\] 沿用前文铁律（1 条：${saved.item.id}）`),
    );
    assert.equal(second.stats.dedupedItems, 1);
    assert.ok(second.stats.charsSavedByDedupe > 0);
    assert.equal(second.injectedVersions[saved.item.id], firstVer);

    // 修改落盘内容使版本号变化，应重新输出全文并刷新版本记录
    const fp = path.join(tmpDir, "projects", "dedupe_repo.json");
    const stored = JSON.parse(fs.readFileSync(fp, "utf-8"));
    stored.items.find((it) => it.id === saved.item.id).content =
      "严禁修改 dedupe_target_v2 配置文件（已更新）";
    fs.writeFileSync(fp, JSON.stringify(stored, null, 2), "utf-8");

    const third = compileContextBrief({
      repo: "dedupe_repo",
      task: "dedupe_target_v2 配置",
      swapDir: tmpDir,
      injectedVersions: second.injectedVersions,
    });
    assert.match(third.brief, /严禁修改 dedupe_target_v2 配置文件（已更新）/);
    assert.equal(third.stats.dedupedItems, 0);
    const thirdVer = third.injectedVersions[saved.item.id];
    assert.notEqual(thirdVer, firstVer);
    assert.match(thirdVer, /^[0-9a-f]{8}$/);

    // 未显式传 injectedVersions 时缺省从 state.injected_versions 读取
    saveCarryState(
      "dedupe_s1",
      { round: 1, carried_units: [], injected_versions: third.injectedVersions },
      tmpDir,
    );
    const fourth = compileContextBrief({
      repo: "dedupe_repo",
      sessionId: "dedupe_s1",
      task: "dedupe_target_v2 配置",
      swapDir: tmpDir,
    });
    assert.doesNotMatch(fourth.brief, /严禁修改 dedupe_target_v2/);
    assert.match(fourth.brief, /\[同会话已注入未变更\] 沿用前文铁律（1 条：/);
    assert.equal(fourth.stats.dedupedItems, 1);
    assert.equal(fourth.injectedVersions[saved.item.id], thirdVer);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("安全与鲁棒性边界：路径穿越防护、损坏 JSON 自愈、同文件不同主题防误替代、maxChars=300 硬截断", () => {
  const tmpDir = makeTempDir();
  try {
    // 1. 路径穿越与 Windows 保留名防护（所有文件严格落在 swapDir/projects 内）
    const p1 = saveProjectMemory({ repo: "../../etc/passwd", kind: "decision", content: "测试路径穿越防护", swapDir: tmpDir });
    const p2 = saveProjectMemory({ repo: "CON", kind: "decision", content: "测试 Windows 保留名防护", swapDir: tmpDir });
    assert.equal(p1.status, "written");
    assert.equal(p2.status, "written");
    const files = fs.readdirSync(path.join(tmpDir, "projects"));
    assert.ok(files.every((f) => !f.includes("..") && f.endsWith(".json")));
    assert.ok(!fs.existsSync(path.join(tmpDir, "etc")));

    // 2. 损坏 JSON 自愈：截断乱码不崩溃，自动隔离为 .corrupt 并重建干净库
    const corruptFp = path.join(tmpDir, "projects", "broken_repo.json");
    fs.writeFileSync(corruptFp, "{invalid_json_truncated...", "utf-8");
    const recEmpty = recallProjectMemory({ repo: "broken_repo", query: "anything", includeOwner: false, swapDir: tmpDir });
    assert.equal(recEmpty.count, 0);
    assert.ok(fs.existsSync(`${corruptFp}.corrupt`));
    const healed = saveProjectMemory({ repo: "broken_repo", kind: "constraint", content: "自愈后正常写入硬约束", swapDir: tmpDir });
    assert.equal(healed.status, "written");

    // 3. 同文件下不同主题且无改口词的决策严禁误替代
    const d1 = saveProjectMemory({
      repo: "safe_repo",
      kind: "decision",
      content: "app/server.js 的缓存层采用内存 LRU 策略控制上限",
      files: ["app/server.js"],
      swapDir: tmpDir,
    });
    const d2 = saveProjectMemory({
      repo: "safe_repo",
      kind: "decision",
      content: "app/server.js 的鉴权中间件校验 X-API-Token 请求头",
      files: ["app/server.js"],
      swapDir: tmpDir,
    });
    assert.equal(d1.status, "written");
    assert.equal(d2.status, "written");
    assert.deepEqual(d2.supersededIds, []);

    // 4. 极端短预算 maxChars=300 严格不越界
    const brief = compileContextBrief({
      repo: "safe_repo",
      task: "app/server.js 缓存与鉴权",
      maxChars: 300,
      swapDir: tmpDir,
    });
    assert.ok(brief.chars <= 300);
    assert.equal(brief.chars, brief.brief.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
