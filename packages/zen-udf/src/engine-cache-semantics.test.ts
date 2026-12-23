import { ZenEngine } from "@republicroad/zen-engine";
import { describe, expect, test } from "vitest";

/**
 * zen-engine 缓存语义哨兵（探针实证；2.1.11 起语义升级——哨兵同步改版）：
 * - 【2.0.2 时代】函数 loader 无引擎级缓存：evaluate/getDecision 每次回调 loader 并全量重解析+编译
 * - 【2.1.11 起】内核 CachedLoader：函数 loader 的 content **load-once 记忆化**——
 *   同 key 二次 evaluate/getDecision **零回调**（解析+编译产物以 Arc 复用）；
 *   新鲜度协议 = `loaderTtlMs`（TTL 再校验档）/ `invalidateDecision(key?)`（立即失效，
 *   返回清除数）/ `refreshDecision(key)`（失效+预热，级联子键）——失效后 loader 恢复回调
 * - createDecision 返回的 ZenDecision 可复用：解析一次、evaluate N 次（不变）
 * - customNode 不影响上述语义；customHandler 每次 evaluate 回调（不变）
 * 多租户缓存架构（宿主自管 Map<key, ZenDecision> = zen-udf L1）建立在分层之上：
 * L1 命中零 loader 回调（外环），内核缓存覆盖 decideNode 子图/裸引擎路径（内环）；
 * 升级 zen-engine 后本测试若失败，说明缓存行为变化，需重新评估缓存设计。
 */
const graph = {
  id: "g",
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [],
};

describe("zen-engine 缓存语义（2.1.11 CachedLoader 实证）", () => {
  test("函数 loader：evaluate(key) load-once 记忆化——二次 evaluate 零回调（2.1.11 语义）", async () => {
    let loads = 0;
    const engine = new ZenEngine({
      loader: async () => {
        loads += 1;
        return Buffer.from(JSON.stringify(graph));
      },
    });
    await engine.evaluate("k", { a: 1 });
    await engine.evaluate("k", { a: 2 });
    expect(loads).toBe(1); // 2.0.2 时代为 2——2.1.11 内核 CachedLoader 记忆化
  });

  test("函数 loader：getDecision(key) 同 key 二次零回调", async () => {
    let loads = 0;
    const engine = new ZenEngine({
      loader: async () => {
        loads += 1;
        return Buffer.from(JSON.stringify(graph));
      },
    });
    await engine.getDecision("k");
    await engine.getDecision("k");
    expect(loads).toBe(1);
  });

  test("失效协议：invalidateDecision(key) 后 loader 恢复回调（发布流新鲜度入口）", async () => {
    let loads = 0;
    const engine = new ZenEngine({
      loader: async () => {
        loads += 1;
        return Buffer.from(JSON.stringify(graph));
      },
    });
    await engine.evaluate("k", { a: 1 });
    expect(loads).toBe(1);
    const cleared = engine.invalidateDecision("k");
    expect(cleared).toBeGreaterThanOrEqual(1);
    await engine.evaluate("k", { a: 2 });
    expect(loads).toBe(2); // 失效后恢复回调（发布新内容可见）
  });

  test("createDecision 实例可复用：解析一次 evaluate 多次", async () => {
    const engine = new ZenEngine({});
    const decision = engine.createDecision(structuredClone(graph));
    const first = await decision.evaluate({ x: 1 });
    const second = await decision.evaluate({ x: 2 });
    expect(first.result).toBeDefined();
    expect(second.result).toBeDefined();
  });

  test("customNode：缓存决策复用不受影响，handler 每次 evaluate 回调", async () => {
    let handlerCalls = 0;
    const engine = new ZenEngine({
      customHandler: async () => {
        handlerCalls += 1;
        return { output: { handled: true } };
      },
    });
    const customGraph = {
      id: "gc",
      nodes: [
        { id: "in", type: "inputNode", name: "Request" },
        {
          id: "c1",
          type: "customNode",
          name: "custom",
          content: { kind: "UDF", config: { expressions: [{ id: "e1", key: "r", value: "some_udf;;x" }] } },
        },
        { id: "out", type: "outputNode", name: "Response" },
      ],
      edges: [
        { id: "e1", sourceId: "in", targetId: "c1", type: "edge" },
        { id: "e2", sourceId: "c1", targetId: "out", type: "edge" },
      ],
    };
    const decision = engine.createDecision(customGraph);
    await decision.evaluate({ x: 1 });
    await decision.evaluate({ x: 2 });
    expect(handlerCalls).toBe(2);
  });
});
