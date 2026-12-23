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

describe("内核缓存失效穿透（8.1.0·zen-engine 2.1.11 CachedLoader）", () => {
  const loads: Record<string, number> = {};
  let subExpr = "ver_a;;x"; // 模拟 DB 当前内容（可变——发布 = 内容更新）
  const registry = new UdfRegistry();
  registry.registerFunction(function ver_a() {
    return { v: "a" };
  }, "va");
  registry.registerFunction(function ver_b() {
    return { v: "b" };
  }, "vb");

  const subOf = (expr: string) => ({
    id: "sub-dec",
    nodes: [
      { id: "in", type: "inputNode", name: "Request" },
      {
        id: "c1",
        type: "customNode",
        name: "custom",
        content: { kind: "UDF", config: { expressions: [{ id: "s1", key: "subOut", value: expr }] } },
      },
      { id: "out", type: "outputNode", name: "Response" },
    ],
    edges: [
      { id: "se1", sourceId: "in", targetId: "c1" },
      { id: "se2", sourceId: "c1", targetId: "out" },
    ],
  });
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
      { id: "pe1", sourceId: "in", targetId: "dec" },
      { id: "pe2", sourceId: "dec", targetId: "out" },
    ],
  };

  const runtime = new DecisionRuntime({
    registry,
    loader: (key: string) => {
      loads[key] = (loads[key] ?? 0) + 1;
      return key === "sub-dec" ? subOf(subExpr) : parentGraph;
    },
  });

  const evalParent = async (): Promise<string> => {
    const r = await runWithExecContext({ meta: { tenantId: "t-inv" } }, () =>
      runtime.evaluateAsync("parent-dec", { x: 1 }),
    );
    return JSON.stringify(r.result);
  };

  test("decideNode 子图 load-once 记忆化 + invalidateDecisionCache 发布新鲜度全流程", async () => {
    runtime.upsertDecisionWithCacheKey("parent-dec", parentGraph);

    const first = await evalParent();
    
    expect(first).toContain('"v":"a"'); // 子图 v1 输出可达（decideNode 合并 subOut 字段）
    expect(loads["sub-dec"]).toBe(1); // 子图 load-once：第二次父求值零穿透

    // 发布模拟：内容更新但未失效 → 内核缓存供陈旧子图（模型 A 语义文档化）
    subExpr = "ver_b;;x";
    const stale = await evalParent();
    
    expect(stale).toContain('"v":"a"'); // 内核缓存陈旧——模型 A 语义文档化

    // 失效穿透：发布流调用 invalidateDecisionCache → 下次解析回源新内容
    runtime.invalidateDecisionCache("sub-dec");
    const fresh = await evalParent();
    
    expect(fresh).toContain('"v":"b"'); // 失效穿透后新内容生效
    expect(loads["sub-dec"]).toBe(2); // 失效后恢复回源
  });
});

describe("内核缓存协议补全（zen-engine 2.1.11：TTL/refresh/级联/环检测）", () => {
  const chainGraph = (id: string, subKey: string | null) => ({
    id,
    nodes: [
      { id: "in", type: "inputNode", name: "Request" },
      ...(subKey
        ? [{
            id: "dec",
            type: "decisionNode",
            name: "子图",
            position: { x: 200, y: 0 },
            data: {},
            content: { key: subKey },
          }]
        : []),
      { id: "out", type: "outputNode", name: "Response" },
    ],
    edges: subKey
      ? [
          { id: "e1", sourceId: "in", targetId: "dec" },
          { id: "e2", sourceId: "dec", targetId: "out" },
        ]
      : [{ id: "e1", sourceId: "in", targetId: "out" }],
  });

  test("TTL 三档（内核 loader 路径 = decideNode 子图；L1 顶层不受影响）", async () => {
    // >0：子图写后过期再校验（TTL 内零穿透，过期恢复回调）
    const loads: Record<string, number> = {};
    const runtime = new DecisionRuntime({
      registry: new UdfRegistry(),
      loaderTtlMs: 100,
      loader: (key: string) => {
        loads[key] = (loads[key] ?? 0) + 1;
        return chainGraph(key, null);
      },
    });
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      runtime.upsertDecisionWithCacheKey("parent-ttl", chainGraph("parent-ttl", "k-ttl"));
      await runtime.evaluateAsync("parent-ttl", {}); // 子图 k-ttl 加载（内核 loader 路径）
    });
    expect(loads["k-ttl"]).toBe(1);
    await runWithExecContext({ meta: { tenantId: "t" } }, () => runtime.evaluateAsync("parent-ttl", {}));
    expect(loads["k-ttl"]).toBe(1); // TTL 内零穿透
    await new Promise((r) => setTimeout(r, 150));
    await runWithExecContext({ meta: { tenantId: "t" } }, () => runtime.evaluateAsync("parent-ttl", {}));
    expect(loads["k-ttl"]).toBe(2); // 过期再校验（loader 恢复回调）

    // 0：禁用缓存——子图每求值回源
    const loads0: Record<string, number> = {};
    const runtime0 = new DecisionRuntime({
      registry: new UdfRegistry(),
      loaderTtlMs: 0,
      loader: (key: string) => {
        loads0[key] = (loads0[key] ?? 0) + 1;
        return chainGraph(key, null);
      },
    });
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      runtime0.upsertDecisionWithCacheKey("k-nocache", chainGraph("k-nocache", "k-ttl"));
      await runtime0.evaluateAsync("k-nocache", {});
      await runtime0.evaluateAsync("k-nocache", {});
    });
    expect(loads0["k-ttl"]).toBe(2); // 禁用缓存：两次求值两次回源
  });

  test("refreshDecisionCache 预热：回源一次，后续求值零穿透", async () => {
    const loads: Record<string, number> = {};
    const runtime = new DecisionRuntime({
      registry: new UdfRegistry(),
      loader: (key: string) => {
        loads[key] = (loads[key] ?? 0) + 1;
        return chainGraph(key, null);
      },
    });
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      runtime.upsertDecisionWithCacheKey("parent-warm", chainGraph("parent-warm", "k-warm"));
      await runtime.evaluateAsync("parent-warm", {}); // 子图加载 1
    });
    expect(loads["k-warm"]).toBe(1);
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      await runtime.refreshDecisionCache("k-warm"); // 预热：失效+回源重编译（移出热路径）
    });
    expect(loads["k-warm"]).toBe(2); // 预热回源
    await runWithExecContext({ meta: { tenantId: "t" } }, () => runtime.evaluateAsync("parent-warm", {}));
    expect(loads["k-warm"]).toBe(2); // 热路径零穿透
  });

  test("级联失效实测：invalidate(mid) 的 leaf 传播形态", async () => {
    const loads: Record<string, number> = {};
    const runtime = new DecisionRuntime({
      registry: new UdfRegistry(),
      loader: (key: string) => {
        loads[key] = (loads[key] ?? 0) + 1;
        return chainGraph(key, key === "sub-mid" ? "sub-leaf" : null);
      },
    });
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      runtime.upsertDecisionWithCacheKey("parent-dec", chainGraph("parent-dec", "sub-mid"));
      await runtime.evaluateAsync("parent-dec", {});
      expect(loads["sub-mid"]).toBe(1);
      expect(loads["sub-leaf"]).toBe(1);

      // 实测（2026-12-23）：invalidate 仅清点名键（cleared=1）——release notes
      // 「级联自动收集 decisionNode 子 key」与实测不符，上游确认项（哨兵观察）
      const cleared = runtime.invalidateDecisionCache("sub-mid");
      expect(cleared).toBe(1);

      await runtime.evaluateAsync("parent-dec", {});
      expect(loads["sub-mid"]).toBe(2); // mid 失效回源
      expect(loads["sub-leaf"]).toBe(1); // 实测：leaf 未被级联清除（发布流需对 mid/leaf 逐一失效或用 refresh）
    });
  });

  test("跨文档环检测：精确环链（Depth limit exceeded 退役——8.0-design §12 语义升级注记）", async () => {
    const runtime = new DecisionRuntime({
      registry: new UdfRegistry(),
      loader: (key: string) =>
        chainGraph(key, key === "parent-cyc" ? "sub-cyc" : "parent-cyc"), // parent→sub→parent 环
    });
    await runWithExecContext({ meta: { tenantId: "t" } }, async () => {
      runtime.upsertDecisionWithCacheKey("parent-cyc", chainGraph("parent-cyc", "sub-cyc"));
      await expect(runtime.evaluateAsync("parent-cyc", {})).rejects.toThrow(/Circular decision reference/);
    });
  });
});
