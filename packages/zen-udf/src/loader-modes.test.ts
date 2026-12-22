import { ZenDecisionContent } from "@republicroad/zen-engine";
import { describe, expect, test } from "vitest";

import { DecisionRuntime } from "./engine.ts";
import { getExecContext, runWithExecContext } from "./exec-context.ts";
import { UdfRegistry } from "./register.ts";

/**
 * loader 两模式立法钉（7.0.0 守卫退役 + 归一化桥）：
 * - 守卫史：`loader returned a Promise` 为 python zen-rule 移植遗产（当时 async
 *   loader 有问题）；TS 实证 async 无恙，两模式互斥死结在守卫本身——
 *   ① 引擎内核 TSFN 对返回值做 Promise.then（sync 返回值 LoaderError: oneshot
 *   canceled 崩）② async loader 被 sync getDecision 守卫拒。
 * - 归一化桥：构造期对内核统一 async + normalizeLoaderContent（object/Buffer/
 *   ZenDecisionContent 三形态）+ graphAddons 预处理（decisionNode 子图过桥即得
 *   expr_asts/passThrough/__meta__——内核自建子图不过 getDecision 管线）。
 * - getDecision async 化：sync/async 双形态 await 通吃；分区键入口同步段捕获
 *   （ALS 跨 await 存活）。
 */

const probeSeen: { from: string; tenant?: string }[] = [];

const probeRegistry = () => {
  const registry = new UdfRegistry();
  registry.registerFunction(function probe_udf() {
    probeSeen.push({ from: "probe_udf", tenant: getExecContext()?.meta?.tenantId as string | undefined });
    return { tenant: getExecContext()?.meta?.tenantId ?? null };
  }, "probe");
  registry.registerFunction(
    function echo_udf(kwargs: Record<string, unknown>) {
      return String(kwargs.value ?? "");
    },
    "echo",
    {
      description: "回显位置参数（分区/内容区分探针）",
      parametersSchema: { type: "object", properties: { value: { type: "string" } }, title: "echo_udf" },
      returnsSchema: { type: "string", title: "" },
    },
  );
  return registry;
};

const echoGraph = (id: string, literal: string) => ({
  id,
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    {
      id: "c1",
      type: "customNode",
      name: "custom",
      content: {
        kind: "UDF",
        config: { expressions: [{ id: "e1", key: "echo", value: `echo_udf;;'${literal}'` }] },
      },
    },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [
    { id: "ed1", sourceId: "in", targetId: "c1", type: "edge" },
    { id: "ed2", sourceId: "c1", targetId: "out", type: "edge" },
  ],
});

describe("模式① getDecision：sync/async loader 双形态（守卫退役）", () => {
  test("async loader：getDecision 构建 + L1 缓存命中（loader 只回调一次）", async () => {
    let loads = 0;
    const runtime = new DecisionRuntime({
      registry: probeRegistry(),
      loader: async (key: string) => {
        loads += 1;
        return echoGraph(key, "async-built");
      },
    });
    const first = await runtime.getDecision("k-async");
    const second = await runtime.getDecision("k-async");
    expect(loads).toBe(1);
    expect(second).toBe(first);

    const result = await runWithExecContext({ meta: { tenantId: "t-1" } }, () =>
      runtime.evaluateAsync("k-async", { x: 1 }),
    );
    expect((result.result as { echo?: string }).echo).toBe("async-built");
  });

  test("async loader + evaluateAsync：ALS 跨 await 存活（UDF 内租户可达）", async () => {
    probeSeen.length = 0;
    const runtime = new DecisionRuntime({
      registry: probeRegistry(),
      loader: async (key) => ({
        id: key,
        nodes: [
          { id: "in", type: "inputNode", name: "Request" },
          {
            id: "c1",
            type: "customNode",
            name: "custom",
            content: { kind: "UDF", config: { expressions: [{ id: "e1", key: "echo", value: "probe_udf;;x" }] } },
          },
          { id: "out", type: "outputNode", name: "Response" },
        ],
        edges: [
          { id: "ed1", sourceId: "in", targetId: "c1", type: "edge" },
          { id: "ed2", sourceId: "c1", targetId: "out", type: "edge" },
        ],
      }),
    });
    const result = await runWithExecContext({ meta: { tenantId: "t-als" } }, () =>
      runtime.evaluateAsync("k-als", { x: 1 }),
    );
    expect((result.result as { echo?: { tenant?: string } }).echo?.tenant).toBe("t-als");
    expect(probeSeen[0]?.tenant).toBe("t-als");
  });

  test("分区捕获：async loader 下 per-tenant 隔离（loader 读 ALS + 缓存键分区段）", async () => {
    const runtime = new DecisionRuntime({
      registry: probeRegistry(),
      partitionKey: (ctx) => ctx.meta?.tenantId as string | undefined,
      loader: async (key: string) =>
        echoGraph(key, `content-for-${getExecContext()?.meta?.tenantId as string}`),
    });
    const r1 = await runWithExecContext({ meta: { tenantId: "t-a" } }, () =>
      runtime.evaluateAsync("shared", { x: 1 }),
    );
    const r2 = await runWithExecContext({ meta: { tenantId: "t-b" } }, () =>
      runtime.evaluateAsync("shared", { x: 1 }),
    );
    expect((r1.result as { echo?: string }).echo).toBe("content-for-t-a");
    expect((r2.result as { echo?: string }).echo).toBe("content-for-t-b");
  });

  test("Buffer / ZenDecisionContent 内容归一化（loader 契约三形态）", async () => {
    const runtime = new DecisionRuntime({
      registry: probeRegistry(),
      loader: async (key: string) => {
        if (key === "k-buffer") return Buffer.from(JSON.stringify(echoGraph(key, "from-buffer")));
        if (key === "k-zdc") return new ZenDecisionContent(echoGraph(key, "from-zdc"));
        return echoGraph(key, "from-object");
      },
    });
    const rb = await runWithExecContext({ meta: { tenantId: "t" } }, () =>
      runtime.evaluateAsync("k-buffer", { x: 1 }),
    );
    expect((rb.result as { echo?: string }).echo).toBe("from-buffer");
    const rz = await runWithExecContext({ meta: { tenantId: "t" } }, () =>
      runtime.evaluateAsync("k-zdc", { x: 1 }),
    );
    expect((rz.result as { echo?: string }).echo).toBe("from-zdc");
  });
});

describe("模式② 归一化桥：decisionNode 子图（内核经桥加载）", () => {
  test("sync loader 宿主：内核 TSFN 经桥加载子图 + graphAddons 预处理生效 + 内核通道租户可达子图 UDF", async () => {
    probeSeen.length = 0;
    const registry = probeRegistry();
    registry.registerFunction(function sub_udf() {
      probeSeen.push({ from: "sub_udf", tenant: getExecContext()?.meta?.tenantId as string | undefined });
      return { tenantInSub: getExecContext()?.meta?.tenantId ?? null };
    }, "sub");

    const subGraph = {
      id: "sub-dec",
      nodes: [
        { id: "in", type: "inputNode", name: "Request" },
        {
          id: "c1",
          type: "customNode",
          name: "custom",
          content: {
            kind: "UDF",
            config: { expressions: [{ id: "s1", key: "subEcho", value: "sub_udf;;x" }] },
          },
        },
        { id: "out", type: "outputNode", name: "Response" },
      ],
      edges: [
        { id: "se1", sourceId: "in", targetId: "c1", type: "edge" },
        { id: "se2", sourceId: "c1", targetId: "out", type: "edge" },
      ],
    };
    const parentGraph = {
      id: "parent-dec",
      nodes: [
        { id: "in", type: "inputNode", name: "Request" },
        {
          id: "dec",
          type: "decisionNode",
          name: "子图",
          position: { x: 200, y: 0 },
          data: {},
          content: { key: "sub-dec" },
        },
        { id: "out", type: "outputNode", name: "Response" },
      ],
      edges: [
        { id: "pe1", sourceId: "in", targetId: "dec", type: "edge" },
        { id: "pe2", sourceId: "dec", targetId: "out", type: "edge" },
      ],
    };

    // sync loader 宿主（7.0.0 前模式②必炸 oneshot canceled——桥后通吃）
    const runtime = new DecisionRuntime({
      registry,
      loader: (key: string) => (key === "sub-dec" ? subGraph : parentGraph),
    });
    await runWithExecContext({ meta: { tenantId: "t-dec" } }, async () => {
      runtime.upsertDecisionWithCacheKey("parent-dec", parentGraph);
      const result = await runtime.evaluateAsync("parent-dec", { x: 1 });
      // 子图输出经 decisionNode 透传（结果形态随内核合并策略，断言子图 UDF 效果可见）
      const flat = JSON.stringify(result.result);
      expect(flat).toContain("tenantInSub");
    });
    // 内核 executionContext 通道贯通子图：UDF 内租户可达（D2 实证钉）
    expect(probeSeen.some((p) => p.from === "sub_udf")).toBe(true);
    expect(probeSeen.find((p) => p.from === "sub_udf")?.tenant).toBe("t-dec");
  });
});
