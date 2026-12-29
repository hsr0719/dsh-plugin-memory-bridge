import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { normalizeDshMessages } from "../lib/normalize.js";
import { createMemoryBridgeCompactionEngine } from "../lib/engine-factory.js";
import { localCompactContext } from "../lib/local-compactor.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mb-test-"));
}

test("normalizeDshMessages 正确还原 tool_use / tool_result 与退出码", () => {
  const dshMsgs = [
    { role: "user", content: [{ type: "text", text: "硬约束：严禁改动 v2_final" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "我来跑一下单测" },
        { type: "tool_use", id: "call_1", name: "run_command", input: { command: "pytest -q" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_1", is_error: true, content: [{ type: "text", text: "FAILED test_a" }] },
      ],
    },
  ];
  const out = normalizeDshMessages(dshMsgs);
  assert.equal(out.length, 3);
  assert.equal(out[0].role, "user");
  assert.match(out[0].content, /v2_final/);
  assert.equal(out[1].tool_calls[0].name, "run_command");
  assert.equal(out[2].role, "tool");
  assert.equal(out[2].name, "run_command");
  assert.equal(out[2].exit_code, 1);
  assert.equal(out[2].content, "FAILED test_a");
});

test("Standalone 默认开箱模式：零外部服务完成 2 轮增量压缩 + Swap 回捞 + 脱敏统计", async () => {
  const tmpDir = makeTempDir();
  class FakeBasicEngine {
    constructor(ctx, cfg) { this.ctx = ctx; this.basicConfig = cfg; }
    async summarize() { throw new Error("should not call LLM fallback in standalone"); }
  }

  try {
    const Engine = createMemoryBridgeCompactionEngine(FakeBasicEngine);
    const engine = new Engine(
      { logger: { warn: () => {} } },
      { swapDir: tmpDir, statsPath: path.join(tmpDir, "_stats.json"), keepRecentTurns: 2 },
    );
    const agent = { session: { id: "standalone_s1" }, options: {} };

    // 第 1 轮：硬约束 + 初始方案 + 大文件常量 + 2 条待办
    const r1 = await engine.summarize({
      messages: [
        { role: "user", content: [{ type: "text", text: "硬约束：严禁改动 v2_final 默认参数，大文件必须留在 E 盘。" }] },
        { role: "assistant", content: [{ type: "text", text: "初始方案定为在 app/core/cache.py 用 Redis 缓存。" }] },
        { role: "assistant", content: [{ type: "text", text: "待会儿需要补齐 app/core/parser.py 单测，另外别忘了回头更新 docs/GUIDE.md。" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "read_file", input: { Path: "app/core/store.py" } }],
        },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "def scan(): pass\n".repeat(120) + "\nDSH_SWAP_CONST = 9091\n" }],
          }],
        },
        { role: "user", content: [{ type: "text", text: "热区1" }] },
        { role: "assistant", content: [{ type: "text", text: "热区答1" }] },
      ],
    }, agent);

    assert.equal(r1.provider, "memory-bridge-standalone");
    assert.equal(r1.llmStreamCall, undefined);
    assert.match(r1.summary[0].text, /v2_final/);
    assert.match(r1.summary[0].text, /Redis/);
    assert.match(r1.summary[0].text, /docs\/GUIDE\.md/);

    // 第 2 轮增量：完成 parser.py、推翻 Redis 改用 SQLite WAL
    const r2 = await engine.summarize({
      messages: [
        { role: "assistant", content: [{ type: "text", text: "app/core/parser.py 单测已补齐并全部通过！" }] },
        { role: "assistant", content: [{ type: "text", text: "复盘后决定放弃 Redis，改用本地 SQLite WAL 存 app/core/cache.py。" }] },
        { role: "user", content: [{ type: "text", text: "热区2" }] },
        { role: "assistant", content: [{ type: "text", text: "热区答2" }] },
      ],
    }, agent);

    assert.match(r2.summary[0].text, /v2_final/);
    assert.match(r2.summary[0].text, /SQLite WAL/);
    assert.match(r2.summary[0].text, /docs\/GUIDE\.md/);
    assert.doesNotMatch(r2.summary[0].text, /待办：.*parser\.py/);

    // 本地 Swap 精确回捞第 1 轮隐藏常量
    const sw = await engine.recallSwap("standalone_s1", "DSH_SWAP_CONST 9091", 3);
    assert.ok(sw.count >= 1);
    assert.match(sw.items[0].content, /9091/);

    // 脱敏统计报告（纯数字、零对话原文）
    const report = engine.getFeedbackReport();
    assert.match(report, /累计压缩次数：2/);
    assert.match(report, /Swap 回捞次数：1/);
    assert.doesNotMatch(report, /DSH_SWAP_CONST/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Remote 模式多轮 carry_state 透传，且远端不可达时自动降级到内置纯 JS 模式", async () => {
  const tmpDir = makeTempDir();
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const parsed = JSON.parse(body);
      received.push(parsed);
      const round = received.length;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        rendered_prompt: `【核心约束】round=${round} v2_final 冻结`,
        carry_state: { round, carried_units: [{ unit_id: `r${round}_c1` }] },
        stats: { cold_raw_chars: 10000 },
      }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  class FakeBasicEngine {
    constructor(ctx, cfg) { this.ctx = ctx; this.basicConfig = cfg; }
    async summarize() {
      return { summary: [{ type: "text", text: "FALLBACK_LLM" }], llmStreamCall: true, provider: "ds", model: "ds" };
    }
  }

  try {
    const Engine = createMemoryBridgeCompactionEngine(FakeBasicEngine);
    const warnings = [];
    const engine = new Engine(
      { logger: { warn: (m) => warnings.push(m) } },
      {
        mode: "remote",
        bridgeUrl: `http://127.0.0.1:${port}`,
        swapDir: tmpDir,
        statsPath: path.join(tmpDir, "_stats.json"),
      },
    );
    const agent = { session: { id: "dsh_remote_01" }, options: {} };
    const input = { messages: [{ role: "user", content: [{ type: "text", text: "硬约束：保持零回归" }] }] };

    const r1 = await engine.summarize(input, agent);
    assert.equal(r1.provider, "memory-bridge");
    assert.equal(received[0].prev_state, null);

    const r2 = await engine.summarize(input, agent);
    assert.equal(received[1].prev_state.round, 1);

    // 关闭远端服务，验证自动降级到内置纯 JS 模式（仍不花 LLM Token！）
    await new Promise((resolve) => server.close(resolve));
    const r3 = await engine.summarize({
      messages: [
        { role: "user", content: [{ type: "text", text: "硬约束：严禁改动 v2_final 档案" }] },
        { role: "user", content: [{ type: "text", text: "热区" }] },
        { role: "assistant", content: [{ type: "text", text: "热区答" }] },
      ],
    }, { session: { id: "dsh_fallback_to_js" } });
    assert.equal(r3.provider, "memory-bridge-standalone");
    assert.ok(warnings.length >= 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("重启不断链 + 动态自适应预算 + 英文双语抽取 + 可选 Tool/Command 自动注册", async () => {
  const tmpDir = makeTempDir();
  class FakeBasicEngine {
    static inject = ["llm", "tokenMeter", "sessions"];
    constructor(ctx, cfg) { this.ctx = ctx; this.basicConfig = cfg; }
    async summarize() { throw new Error("should not fallback"); }
  }

  try {
    const Engine = createMemoryBridgeCompactionEngine(FakeBasicEngine);
    assert.deepEqual(Engine.inject, ["llm", "tokenMeter", "sessions"]);

    // 模拟宿主注册 tools 与 command
    const registeredTools = [];
    const registeredCommands = {};
    const mockCtx = {
      logger: { warn: () => {} },
      tools: { register: (t) => registeredTools.push(t) },
      command: (name) => ({
        action: (fn) => { registeredCommands[name] = fn; },
      }),
    };

    const e1 = new Engine(mockCtx, { swapDir: tmpDir, statsPath: path.join(tmpDir, "_stats.json") });
    assert.equal(registeredTools.length, 5);
    assert.deepEqual(registeredTools.map((t) => t.name), [
      "memory_bridge_swap_recall",
      "memory_bridge_project_remember",
      "memory_bridge_project_recall",
      "memory_bridge_promote",
      "memory_bridge_brief",
    ]);
    assert.equal(typeof registeredCommands["mb-stats"], "function");
    assert.equal(typeof registeredCommands["mb-brief"], "function");

    const agent = { session: { id: "restart_en_s1" }, options: {} };
    // 第 1 轮：纯英文工程会话（硬约束 + 初始决策 + 待办 + 英文科普防误抽 + 大文件常量）
    const r1 = await e1.summarize({
      messages: [
        { role: "user", content: [{ type: "text", text: "Strict rule: never modify config/prod.yaml directly, always use env vars." }] },
        { role: "assistant", content: [{ type: "text", text: "Architecture: we will use Postgres in src/db/pool.ts for session storage." }] },
        { role: "assistant", content: [{ type: "text", text: "For example, usually people add Redis cache here, which is hypothetical." }] },
        { role: "assistant", content: [{ type: "text", text: "Still need to add unit tests in tests/auth.test.ts and remember to update docs/API.md." }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read_file", input: { Path: "src/db/pool.ts" } }] },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "t1",
            content: [{ type: "text", text: "export const x = 1;\n".repeat(80) + "\nexport const POOL_MAX_RETRY = 7788;\n" }],
          }],
        },
      ],
    }, agent);

    assert.match(r1.summary[0].text, /prod\.yaml/);
    assert.match(r1.summary[0].text, /Postgres/);
    assert.match(r1.summary[0].text, /tests\/auth\.test\.ts/);
    assert.doesNotMatch(r1.summary[0].text, /(?:决策|待办)：.*hypothetical/i);

    // 模拟 DSH 重启：全新实例 e2，内存 carryStates 为空，应自动从磁盘 .state.json 续接！
    const e2 = new Engine(mockCtx, { swapDir: tmpDir, statsPath: path.join(tmpDir, "_stats.json") });
    const r2 = await e2.summarize({
      messages: [
        { role: "assistant", content: [{ type: "text", text: "Implemented tests/auth.test.ts and all 12 tests passed." }] },
        { role: "assistant", content: [{ type: "text", text: "Switched to SQLite WAL in src/db/pool.ts instead of Postgres." }] },
      ],
    }, agent);

    assert.match(r2.summary[0].text, /prod\.yaml/);
    assert.match(r2.summary[0].text, /SQLite WAL/);
    assert.match(r2.summary[0].text, /docs\/API\.md/);
    assert.doesNotMatch(r2.summary[0].text, /待办：.*auth\.test\.ts/);

    // 验证模型通过注册的 Tool 回捞冷区常量，以及 /mb-stats 指令
    const toolOut = JSON.parse(await registeredTools[0].execute({ session_id: "restart_en_s1", query: "POOL_MAX_RETRY 7788" }));
    assert.ok(toolOut.count >= 1);
    assert.match(toolOut.items[0].content, /7788/);
    assert.match(registeredCommands["mb-stats"](), /累计压缩次数\s*[:：]\s*2/);

    // 动态自适应预算验证：短冷区 (~650 chars) 压缩结果严格小于原文
    const shortMsg = "Strict rule: must keep v2_final frozen. ".repeat(16);
    const rShort = await e2.summarize({
      messages: [{ role: "user", content: [{ type: "text", text: shortMsg }] }],
    }, { session: { id: "short_cold_s1" } });
    assert.ok(rShort.summary[0].text.length < shortMsg.length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("appendOnlyPrefix 多轮压缩：第 2 轮冻结第 1 轮前缀并追加新决策", () => {
  const tmpDir = makeTempDir();
  try {
    const sessionId = "append_only_prefix_s1";
    const r1 = localCompactContext({
      sessionId,
      keepRecentTurns: 0,
      swapDir: tmpDir,
      appendOnlyPrefix: true,
      messages: [
        { role: "user", content: "硬约束：严禁改动 v2_final 默认参数，大文件必须留在 E 盘。" },
        { role: "assistant", content: "初始方案定为在 app/core/cache.py 使用 Redis 缓存。" },
      ],
    });
    assert.ok(r1.carry_state.prefix_block.length > 0);
    assert.ok(Array.isArray(r1.carry_state.prefix_lines) && r1.carry_state.prefix_lines.length > 0);
    assert.equal(r1.stats.prefix_lcp_ratio, 0);

    const r2 = localCompactContext({
      sessionId,
      keepRecentTurns: 0,
      swapDir: tmpDir,
      prevState: r1.carry_state,
      appendOnlyPrefix: true,
      messages: [
        { role: "assistant", content: "复盘后决定放弃 Redis，改用本地 SQLite WAL 存 app/core/cache.py。" },
      ],
    });
    assert.ok(r2.carry_state.prefix_block.startsWith(r1.carry_state.prefix_block));
    assert.match(r2.carry_state.prefix_block, /Redis/);
    assert.match(r2.carry_state.prefix_block, /SQLite WAL/);
    assert.equal(r2.stats.prefix_lcp_ratio, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
