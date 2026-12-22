import { describe, expect, test } from "vitest";

import { DecisionRuntime } from "./engine.ts";
import { getExecContext, runWithExecContext } from "./exec-context.ts";
import { UdfRegistry } from "./register.ts";

// 缺省构造回落 globalUdfRegistry：装载参考域

const graph = {
  id: "tenant-graph",
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [],
};

/** 带 customNode 的图：expr 调用 probe_udf 并把结果写到 out 字段 */
const customGraph = (id: string) => ({
  id,
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    {
      id: "c1",
      type: "customNode",
      name: "custom",
      content: {
        kind: "UDF",
        config: { expressions: [{ id: "e1", key: "out", value: "probe_udf;;x" }] },
      },
    },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [
    { id: "ed1", sourceId: "in", targetId: "c1", type: "edge" },
    { id: "ed2", sourceId: "c1", targetId: "out", type: "edge" },
  ],
});

describe("DecisionRuntime 分区强制门（U2，批次 167 泛化）", () => {
  test("requirePartition 开启时分区缺失拒绝执行（fail closed）", async () => {
    const runtime = new DecisionRuntime({ requirePartition: true });
    await runWithExecContext({ meta: { tenantId: "setup" } }, () => {
      runtime.upsertDecisionWithCacheKey("k", structuredClone(graph));
      return Promise.resolve();
    });

    await expect(runtime.evaluateAsync("k", { x: 1 })).rejects.toThrow("missing exec context partition");
    await expect(runWithExecContext({ meta: { userId: "u1" } }, () => runtime.evaluateAsync("k", { x: 1 }))).rejects.toThrow(
      "missing exec context partition",
    );
  });

  test("缺省不强制：无分区形态照常执行（宿主自管）", async () => {
    const runtime = new DecisionRuntime({});
    await runWithExecContext({ meta: { tenantId: "t-1" } }, () => {
      runtime.upsertDecisionWithCacheKey("k", structuredClone(graph));
      return Promise.resolve();
    });

    const result = await runWithExecContext({ meta: { tenantId: "t-1", userId: "u1" } }, () =>
      runtime.evaluateAsync("k", { x: 1 }),
    );
    expect(result.result).toBeDefined();
  });

  test("无分区形态（未配 partitionKey）与分区形态互不串键", async () => {
    const bare = new DecisionRuntime({ registry: new UdfRegistry() });
    const parted = new DecisionRuntime({
      registry: new UdfRegistry(),
      partitionKey: (ctx) => (typeof ctx.meta?.tenantId === "string" ? ctx.meta.tenantId : undefined),
    });
    const g = structuredClone(graph);
    await runWithExecContext({ meta: { tenantId: "single" } }, () => {
      bare.upsertDecisionWithCacheKey("k", structuredClone(g));
      parted.upsertDecisionWithCacheKey("k", structuredClone(g));
      return Promise.resolve();
    });
    // 同 key@rev 在无分区与有分区运行时是不同缓存键——各自在匹配分区下可见
    await runWithExecContext({ meta: { tenantId: "single" } }, async () => {
      expect(parted.getDecisionCache("k")).toBeDefined();
      expect(bare.getDecisionCache("k")).toBeDefined();
    });
    const result = await runWithExecContext({ meta: { tenantId: "single" } }, () => parted.evaluateAsync("k", { x: 1 }));
    expect(result.result).toBeDefined();
  });

  test("meta.tenantId 经 AsyncLocalStorage 贯穿并发链路", async () => {
    const probe = async (): Promise<string | undefined> => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 10));
      return getExecContext()?.meta?.tenantId as string | undefined;
    };
    const results = await Promise.all([
      runWithExecContext({ meta: { tenantId: "t-a" } }, probe),
      runWithExecContext({ meta: { tenantId: "t-b" } }, probe),
      runWithExecContext({ meta: { tenantId: "t-c" } }, probe),
    ]);
    expect(results).toEqual(["t-a", "t-b", "t-c"]);
  });
});

describe("DecisionRuntime 实例注入（U3）", () => {
  const makeRegistry = (tag: string): UdfRegistry => {
    const registry = new UdfRegistry();
    registry.registerFunction(function probe_udf(kwargs: Record<string, unknown>) {
      return { tag, x: kwargs?.x ?? null };
    }, "probe");
    return registry;
  };

  test("两个运行时实例同名 UDF 各自解析，互不串扰", async () => {
    const ra = new DecisionRuntime({ registry: makeRegistry("A") });
    const rb = new DecisionRuntime({ registry: makeRegistry("B") });
    await runWithExecContext({ meta: { tenantId: "t-1" } }, () => {
      ra.upsertDecisionWithCacheKey("k", customGraph("ga"));
      rb.upsertDecisionWithCacheKey("k", customGraph("gb"));
      return Promise.resolve();
    });

    const [a, b] = await Promise.all([
      runWithExecContext({ meta: { tenantId: "t-1" } }, () => ra.evaluateAsync("k", { x: 1 })),
      runWithExecContext({ meta: { tenantId: "t-1" } }, () => rb.evaluateAsync("k", { x: 2 })),
    ]);
    expect((a.result as { out: { tag: string } }).out.tag).toBe("A");
    expect((b.result as { out: { tag: string } }).out.tag).toBe("B");
  });

  test("空注册表的运行时对未知 UDF 返回结构化错误而非抛出", async () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry() });
    await runWithExecContext({ meta: { tenantId: "t-1" } }, () => {
      runtime.upsertDecisionWithCacheKey("k", customGraph("g-empty"));
      return Promise.resolve();
    });

    const result = await runWithExecContext({ meta: { tenantId: "t-1" } }, () => runtime.evaluateAsync("k", { x: 1 }));
    const serialized = JSON.stringify(result);
    expect(serialized).toContain("udf probe_udf not found");
  });

  test("缺省构造回落 globalUdfRegistry（2.0 参考域已拆，缺省为空表——ghost 调用 NOT_REGISTERED 佐证）", async () => {
    const runtime = new DecisionRuntime();
    const ghostGraph = {
      id: "ghost-dr",
      nodes: [
        { id: "in", type: "inputNode", name: "Request" },
        {
          id: "c1",
          type: "customNode",
          name: "custom",
          content: { kind: "UDF", config: { expressions: [{ id: "e", key: "out", value: "ghost_udf_dr;;x" }] } },
        },
        { id: "out", type: "outputNode", name: "Response" },
      ],
      edges: [
        { id: "e1", sourceId: "in", targetId: "c1" },
        { id: "e2", sourceId: "c1", targetId: "out" },
      ],
    };
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      runtime.upsertDecisionWithCacheKey("k-ghost-dr", ghostGraph);
      const r = await runtime.evaluateAsync("k-ghost-dr", { x: 1 });
      expect(JSON.stringify(r.result)).toContain("ghost_udf_dr not found"); // 注册表空佐证：ghost UDF 无注册
    });
  });

  test("ExecContext 经输入保留键贯穿 TSFN 边界，UDF 内可读（ALS 重建立）", async () => {
    const registry = new UdfRegistry();
    registry.registerFunction(function probe_udf() {
      return { tenantInUdf: getExecContext()?.meta?.tenantId ?? null, userInUdf: getExecContext()?.meta?.userId ?? null };
    }, "probe");
    const runtime = new DecisionRuntime({ registry });
    await runWithExecContext({ meta: { tenantId: "t-1" } }, () => {
      runtime.upsertDecisionWithCacheKey("k", customGraph("g-als"));
      return Promise.resolve();
    });

    const result = await runWithExecContext({ meta: { tenantId: "t-1", userId: "u-9" } }, () =>
      runtime.evaluateAsync("k", { x: 1 }),
    );
    const out = (result.result as { out?: { tenantInUdf?: string; userInUdf?: string } }).out;
    expect(out?.tenantInUdf).toBe("t-1");
    expect(out?.userInUdf).toBe("u-9");
  });
});

describe("graph 内容 null 防御（6.0.3）", () => {
  test("upsertDecisionWithCacheKey(content null) → 明确报 decision not found for key（键穿线，非 TypeError）", () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry() });
    expect(() => runtime.upsertDecisionWithCacheKey("k-null", null as never)).toThrow(
      /decision not found for key: k-null/,
    );
    // update 路径：键须先存在（缓存存在性检查先于 build），再以 null content 更新
    runtime.upsertDecisionWithCacheKey("k-upd", graph);
    expect(() => runtime.upsertDecisionWithCacheKey("k-upd", null as never)).toThrow(
      /decision not found for key: k-upd/,
    );
    // 裸 createDecision 无键上下文：同护栏（(unknown) 占位）
    expect(() => runtime.createDecision(null as never)).toThrow(/decision not found for key: \(unknown\)/);
    // JSON 字符串形态 "null"：parse 后同路径
    expect(() => runtime.createDecision("null", "k-str")).toThrow(/decision not found for key: k-str/);
  });

  test("getDecision：loader 返回 null → 子决策未注册语义（键在消息内）", async () => {
    // 7.0.0 守卫退役：getDecision async 化——sync/async loader 双形态 await 通吃，
    // null 断言改 rejects 形态（sync throw 断言随守卫一并退役）
    const runtime = new DecisionRuntime({ registry: new UdfRegistry(), loader: (() => null) as never });
    await expect(runtime.getDecision("missing-sub")).rejects.toThrow(/子决策未注册/);
    await expect(runtime.getDecision("missing-sub")).rejects.toThrow(/"missing-sub"/);
    // loader 有内容：既有行为不受影响（构建并缓存）
    let loads = 0;
    const okRuntime = new DecisionRuntime({
      registry: new UdfRegistry(),
      loader: (() => {
        loads += 1;
        return graph;
      }) as never,
    });
    expect(await okRuntime.getDecision("present-sub")).toBeDefined();
    expect(loads).toBe(1);
    // 二次命中缓存，loader 不再回调
    expect(await okRuntime.getDecision("present-sub")).toBeDefined();
    expect(loads).toBe(1);
  });
});
