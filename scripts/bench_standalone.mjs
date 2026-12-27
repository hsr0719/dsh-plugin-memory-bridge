/**
 * dsh-plugin-memory-bridge Standalone 纯 JS 零依赖自测基准（0 LLM Token / 0 Python）。
 * 覆盖：中文/英文/中英混合多轮滚动压缩、大文件只读折叠、科普防误抽、重启恢复与 Swap 精确回捞。
 *
 * 运行方式：node scripts/bench_standalone.mjs
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMemoryBridgeCompactionEngine } from "../lib/engine-factory.js";

class DummyBase {
  constructor(ctx, cfg) {
    this.ctx = ctx;
    this.basicConfig = cfg;
  }
  async summarize() {
    throw new Error("LLM fallback should not be called in standalone benchmark");
  }
}

const SCENARIOS = [
  {
    id: "zh_multi_round",
    name: "中文多轮滚动压缩 + 重启恢复",
    rounds: [
      [
        { role: "user", content: [{ type: "text", text: "硬约束：严禁改动 v2_final 默认参数，大体积数据集必须留在 E 盘。" }] },
        { role: "assistant", content: [{ type: "text", text: "初始方案定为在 app/core/cache.py 使用 Redis 缓存热记忆。" }] },
        { role: "assistant", content: [{ type: "text", text: "待会儿需要补齐 app/core/parser.py 单测，另外别忘了回头更新 docs/GUIDE.md。" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "read_file", input: { Path: "app/core/store.py" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: "def scan_rows(): return []\n".repeat(320) + "\nMAX_WAL_FRAMES = 4096\n" }] }] },
      ],
      [
        { role: "assistant", content: [{ type: "text", text: "app/core/parser.py 单测已补齐并 18 passed 全部通过。" }] },
        { role: "assistant", content: [{ type: "text", text: "复盘后决定放弃 Redis，改用本地 SQLite WAL 存储 app/core/cache.py。" }] },
        { role: "assistant", content: [{ type: "text", text: "例如常见做法是加分布式锁，但这只是假设情况。" }] },
      ],
    ],
    checks: {
      mustHave: [/v2_final/, /SQLite WAL/, /docs\/GUIDE\.md/],
      mustNotHave: [/待办：.*parser\.py/, /(?:决策|待办)：.*分布式锁/],
      swapQuery: "MAX_WAL_FRAMES 4096",
      swapExpect: /4096/,
    },
  },
  {
    id: "en_repo_refactor",
    name: "纯英文仓库重构 + 重启恢复",
    rounds: [
      [
        { role: "user", content: [{ type: "text", text: "Strict rule: never modify config/prod.yaml directly, always use env vars." }] },
        { role: "assistant", content: [{ type: "text", text: "Architecture: we will use Postgres in src/db/pool.ts for session storage." }] },
        { role: "assistant", content: [{ type: "text", text: "Still need to add unit tests in tests/auth.test.ts and remember to update docs/API.md." }] },
        { role: "assistant", content: [{ type: "tool_use", id: "e1", name: "read_file", input: { Path: "src/db/pool.ts" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "e1", content: [{ type: "text", text: "export function query() { return []; }\n".repeat(260) + "\nexport const POOL_TIMEOUT_MS = 12345;\n" }] }] },
      ],
      [
        { role: "assistant", content: [{ type: "text", text: "Implemented tests/auth.test.ts and all 24 tests passed." }] },
        { role: "assistant", content: [{ type: "text", text: "Switched to SQLite WAL in src/db/pool.ts instead of Postgres." }] },
        { role: "assistant", content: [{ type: "text", text: "For example, typically teams deploy Memcached, which is hypothetical." }] },
      ],
    ],
    checks: {
      mustHave: [/prod\.yaml/, /SQLite WAL/, /docs\/API\.md/],
      mustNotHave: [/待办：.*auth\.test\.ts/, /(?:决策|待办)：.*Memcached/],
      swapQuery: "POOL_TIMEOUT_MS 12345",
      swapExpect: /12345/,
    },
  },
  {
    id: "secret_and_noise",
    name: "密钥全谱系脱敏 + 大日志折叠",
    rounds: [
      [
        { role: "user", content: [{ type: "text", text: "必须确保任何密钥绝不入库，测试令牌 sk-test1234567890abcdef123456 仅用于本地调试。" }] },
        { role: "assistant", content: [{ type: "tool_use", id: "s1", name: "run_command", input: { command: "pytest" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "s1", is_error: true, content: [{ type: "text", text: "Traceback (most recent call last):\n" + "  line x\n".repeat(200) + "ValueError: ERR_CODE_8848 invalid payload\n" }] }] },
        { role: "assistant", content: [{ type: "tool_use", id: "s2", name: "run_command", input: { command: "pytest" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "s2", is_error: false, content: [{ type: "text", text: "42 passed in 1.2s" }] }] },
      ],
    ],
    checks: {
      mustHave: [/REDACTED_SECRET/, /已解决/],
      mustNotHave: [/sk-test1234567890/],
      swapQuery: "ERR_CODE_8848",
      swapExpect: /8848/,
    },
  },
];

async function main() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mb-bench-"));
  const Engine = createMemoryBridgeCompactionEngine(DummyBase);
  const rows = [];
  let passed = 0;

  try {
    for (const sc of SCENARIOS) {
      let rawChars = 0;
      let lastText = "";
      const t0 = performance.now();
      for (let r = 0; r < sc.rounds.length; r += 1) {
        // 每轮新建实例，强制验证磁盘 carry_state 跨重启恢复
        const engine = new Engine({ logger: { warn: () => {} } }, {
          swapDir: tmpDir,
          statsPath: path.join(tmpDir, "_stats.json"),
        });
        const msgs = sc.rounds[r];
        for (const m of msgs) {
          for (const b of m.content) {
            if (b.text) rawChars += b.text.length;
            if (Array.isArray(b.content)) {
              for (const sub of b.content) if (sub.text) rawChars += sub.text.length;
            }
          }
        }
        const out = await engine.summarize({ messages: msgs }, { session: { id: sc.id } });
        lastText = out.summary[0].text;
      }
      const elapsedMs = performance.now() - t0;

      const engineForRecall = new Engine({ logger: { warn: () => {} } }, {
        swapDir: tmpDir,
        statsPath: path.join(tmpDir, "_stats.json"),
      });
      const sw = await engineForRecall.recallSwap(sc.id, sc.checks.swapQuery, 3);
      const mustOk = sc.checks.mustHave.every((re) => re.test(lastText));
      const notOk = sc.checks.mustNotHave.every((re) => !re.test(lastText));
      const swapOk = sw.count >= 1 && sc.checks.swapExpect.test(sw.items[0].content);
      const ok = mustOk && notOk && swapOk;
      if (ok) passed += 1;

      rows.push({
        id: sc.id,
        name: sc.name,
        rawChars,
        compactedChars: lastText.length,
        ratio: ((lastText.length / Math.max(1, rawChars)) * 100).toFixed(1) + "%",
        ms: elapsedMs.toFixed(1) + "ms",
        swapHit: swapOk ? "PASS" : "FAIL",
        status: ok ? "PASS" : "FAIL",
      });
    }

    console.log("# dsh-plugin-memory-bridge Standalone Benchmark\n");
    console.log("| Scenario | Raw Chars | Compacted | Ratio | Latency | Swap | Result |");
    console.log("|---|---:|---:|---:|---:|:---:|:---:|");
    for (const r of rows) {
      console.log(`| ${r.name} | ${r.rawChars} | ${r.compactedChars} | ${r.ratio} | ${r.ms} | ${r.swapHit} | ${r.status} |`);
    }
    console.log(`\nSummary: ${passed}/${rows.length} PASSED (0 LLM tokens used)`);
    if (passed !== rows.length) process.exitCode = 1;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
