import { describe, expect, test, vi } from "vitest";

import { DecisionRuntime } from "./engine.ts";
import { __resetDeprecationWarnings } from "./deprecation.ts";
import { createRuntimeExecutor } from "./runtime-executor.ts";
import { ZdfError } from "./errors.ts";
import { UdfRegistry } from "./register.ts";

/**
 * upsert 写意图家族立法钉（7.1.0，§2.3 修订版语义表全量 + §11.3 钉清单）：
 * 缺省 create-or-replace / ifNotExists（排他，Redis SET NX 同款）/ ifExists（防孤儿，
 * SET XX 同款）/ content-hash 短路（键序归一化——zen-rule 意图一「仅规则修改时
 * 才重新反序列化」）/ 旗标优先于短路 / delegate message 逐字兼容。
 */

const graph = (v: string) => ({
  id: "g-" + v,
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [{ id: "e", sourceId: "in", targetId: "out" }],
});

/** 同构不同键序（顶层 + 嵌套节点对象键序漂移；数组序不动——图语义非键序）：R-A 靶标 */
const graphReordered = (v: string) => ({
  edges: [{ targetId: "out", sourceId: "in", id: "e" }],
  nodes: [
    { name: "Request", type: "inputNode", id: "in" },
    { name: "Response", type: "outputNode", id: "out" },
  ],
  id: "g-" + v,
});

const makeRuntime = (onSnap?: (builds: number) => void) =>
  new DecisionRuntime({
    registry: new UdfRegistry(),
    metricsSink: onSnap ? (s) => onSnap(s.builds) : undefined,
  });

describe("upsert 缺省语义（create-or-replace）", () => {
  test("钉1 新建：键不存在 → 编译实例返回 + L1 落条", () => {
    const runtime = makeRuntime();
    const d = runtime.upsertDecisionWithCacheKey("k1", graph("v1"));
    expect(d).toBeDefined();
    expect(runtime.getDecisionEntry("k1")?.decision).toBe(d);
  });

  test("钉2 覆盖：同 key@rev content 异 → 重建（实例引用更换）", () => {
    const runtime = makeRuntime();
    const d1 = runtime.upsertDecisionWithCacheKey("k2", graph("v1"));
    const d2 = runtime.upsertDecisionWithCacheKey("k2", graph("v2"));
    expect(d2).not.toBe(d1);
    expect(runtime.getDecisionEntry("k2")?.decision).toBe(d2);
  });

  test("钉3 hash 短路：同 key@rev content 未变 → toBe 同实例引用 + builds 零增长", () => {
    let builds = -1;
    const runtime = makeRuntime((b) => (builds = b));
    const d1 = runtime.upsertDecisionWithCacheKey("k3", graph("v1"));
    const buildsAfterFirst = builds;
    const d2 = runtime.upsertDecisionWithCacheKey("k3", graph("v1"));
    expect(d2).toBe(d1); // 同一编译实例（零重建的直接证据）
    expect(builds).toBe(buildsAfterFirst); // markBuildStart/End 未触发（metrics 可观测面）
  });

  test("钉4 键序漂移不误判：同构 JSON 键序排列不同 → 命中短路（R-A 守卫）", () => {
    const runtime = makeRuntime();
    const d1 = runtime.upsertDecisionWithCacheKey("k4", graph("v1"));
    const d2 = runtime.upsertDecisionWithCacheKey("k4", graphReordered("v1"));
    expect(d2).toBe(d1);
  });

  test("钉5 content 变更判定：规则输出改动 → 重建", () => {
    const runtime = makeRuntime();
    const d1 = runtime.upsertDecisionWithCacheKey("k5", graph("v1"));
    const d2 = runtime.upsertDecisionWithCacheKey("k5", graph("v1-diff"));
    expect(d2).not.toBe(d1);
  });

  test("钉10 string 形态与 object 形态短路等价（R-B 守卫）", () => {
    const runtime = makeRuntime();
    const d1 = runtime.upsertDecisionWithCacheKey("k-str", JSON.stringify(graph("sv")));
    const d2 = runtime.upsertDecisionWithCacheKey("k-str", graph("sv"));
    expect(d2).toBe(d1);
  });

  test("钉11 rev 轴：同 key 异 rev 各自成条（互不短路）", () => {
    const runtime = makeRuntime();
    const dV1 = runtime.upsertDecisionWithCacheKey("k-rev", graph("v1"), "v1");
    const dV2 = runtime.upsertDecisionWithCacheKey("k-rev", graph("v2"), "v2");
    expect(dV1).not.toBe(dV2);
    expect(runtime.getDecisionEntry("k-rev", "v1")).toBeDefined();
    expect(runtime.getDecisionEntry("k-rev", "v2")).toBeDefined();
  });

  test("钉12 并发 last-wins：并发 upsert 不同 content → 最终态 ∈ 提交集合", async () => {
    const runtime = makeRuntime();
    const [a, b] = await Promise.all([
      Promise.resolve(runtime.upsertDecisionWithCacheKey("k-cc", graph("cc-a"))),
      Promise.resolve().then(() => runtime.upsertDecisionWithCacheKey("k-cc", graph("cc-b"))),
    ]);
    const final = runtime.getDecisionEntry("k-cc")?.decision;
    expect(final === a || final === b).toBe(true);
  });
});

describe("upsert 意图旗标（ifNotExists / ifExists，Redis SET NX/XX 同款）", () => {
  test("钉6 ifNotExists：已存在即 ALREADY_EXISTS——含内容相同情形（旗标优先于短路）", () => {
    const runtime = makeRuntime();
    runtime.upsertDecisionWithCacheKey("k-ne", graph("v1"));
    try {
      runtime.upsertDecisionWithCacheKey("k-ne", graph("v1"), undefined, { ifNotExists: true });
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("ALREADY_EXISTS");
      expect((e as ZdfError).key).toBe("k-ne");
    }
  });

  test("钉7 ifExists：不存在即 NOT_EXISTS", () => {
    const runtime = makeRuntime();
    try {
      runtime.upsertDecisionWithCacheKey("k-ie", graph("v1"), undefined, { ifExists: true });
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("NOT_EXISTS");
    }
  });

  test("钉8 双旗标 → INVALID_PARAM", () => {
    const runtime = makeRuntime();
    expect(() =>
      runtime.upsertDecisionWithCacheKey("k-both", graph("v1"), undefined, {
        ifNotExists: true,
        ifExists: true,
      }),
    ).toThrow(ZdfError);
  });
});

describe("delegate 兼容（create/update 降级，message 逐字）", () => {
  test("delegate 走 upsert 管线：update 同内容命中短路（zen-rule 意图延续）", () => {
    const runtime = makeRuntime();
    runtime.createDecisionWithCacheKey("k-del", graph("v1"));
    const entry = runtime.getDecisionEntry("k-del");
    const d2 = runtime.updateDecisionWithCacheKey("k-del", graph("v1"));
    expect(d2).toBe(entry?.decision); // update 未变内容不再无谓重建
  });
});

describe("G1 动态证据通道框架侧闭环（7.1.2）", () => {
  test("fixtures 执行器全流程零 deprecation warn（ensureRegistered upsert 化）", async () => {
    __resetDeprecationWarnings();
    const warns: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((m) => warns.push(String(m)));
    try {
      const runtime = makeRuntime();
      const executor = createRuntimeExecutor(runtime, {
        key: "probe-fixture",
        model: graph("fixture-model"),
        rev: "v1",
      });
      // 两轮夹具执行（第二轮复用已注册实例——ensureRegistered memo 路径）
      const out1 = await executor({ name: "probe-1", input: { x: 1 } }, 0);
      const out2 = await executor({ name: "probe-2", input: { x: 2 } }, 1);
      expect(out1.result).toBeDefined();
      expect(out2.result).toBeDefined();
      // G1 动态门：框架自身流程不得触发 deprecation 遥测
      expect(warns.filter((w) => w.includes("deprecated"))).toEqual([]);
    } finally {
      spy.mockRestore();
      __resetDeprecationWarnings();
    }
  });
});
