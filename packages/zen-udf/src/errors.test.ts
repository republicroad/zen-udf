import { describe, expect, test, vi } from "vitest";

import { DecisionRuntime } from "./engine.ts";
import { ZdfError } from "./errors.ts";
import { __resetDeprecationWarnings } from "./deprecation.ts";
import { createUdfRuntime, UdfRegistry } from "./register.ts";

/**
 * ZdfError 结构化错误收编（7.0.1）+ getDecisionEntry 双列取 + 双实例哨兵旗标。
 * 兼容性基线：ZdfError extends Error——message 逐字保持（宿主 message 断言不变）。
 */

const graphOf = (v: string) => ({
  id: "g-" + v,
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [{ id: "e", sourceId: "in", targetId: "out" }],
});
const makeRuntime = () => new DecisionRuntime({ registry: new UdfRegistry() });

const graph = {
  id: "g",
  nodes: [
    { id: "in", type: "inputNode", name: "Request" },
    { id: "out", type: "outputNode", name: "Response" },
  ],
  edges: [],
};

describe("ZdfError 类形态", () => {
  test("code/key/name/instanceof Error", () => {
    const e = new ZdfError("ALREADY_EXISTS", "msg", "k-1");
    expect(e.code).toBe("ALREADY_EXISTS");
    expect(e.key).toBe("k-1");
    expect(e.name).toBe("ZdfError");
    expect(e.message).toBe("msg");
    expect(e instanceof Error).toBe(true);
    expect(e instanceof ZdfError).toBe(true);
  });
});

describe("存量 throw 收编（message 逐字保持·仅 Error → ZdfError）", () => {
  test("graphAddons content null → DECISION_NOT_FOUND（key 穿线）", () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry() });
    try {
      runtime.createDecisionWithCacheKey("k-null", null as never);
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("DECISION_NOT_FOUND");
      expect((e as ZdfError).key).toBe("k-null");
      expect((e as Error).message).toMatch(/decision not found for key: k-null/);
    }
  });

  test("loader null → SUB_DECISION_NOT_REGISTERED", async () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry(), loader: (() => null) as never });
    await expect(runtime.getDecision("missing-sub")).rejects.toThrow(ZdfError);
    await expect(runtime.getDecision("missing-sub")).rejects.toMatchObject({
      code: "SUB_DECISION_NOT_REGISTERED",
      key: "missing-sub",
    });
  });

  test("create 已存在 → ALREADY_EXISTS；update/delete 不存在 → NOT_EXISTS", () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry() });
    runtime.createDecisionWithCacheKey("k-dup", graph);
    try {
      runtime.createDecisionWithCacheKey("k-dup", graph);
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("ALREADY_EXISTS");
      expect((e as Error).message).toBe(
        "rule key:k-dup is existed, if confirm to overwrite this key, please use updateDecisionWithCacheKey",
      );
    }
    try {
      runtime.updateDecisionWithCacheKey("k-missing", graph);
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("NOT_EXISTS");
    }
    try {
      runtime.deleteDecisionWithCacheKey("k-missing");
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("NOT_EXISTS");
      expect((e as Error).message).toBe("delete failed! rule key:k-missing is not existed");
    }
  });

  test("funcBindParams 必填缺失 → INVALID_PARAM（key=函数名）", () => {
    const registry = new UdfRegistry();
    registry.registerFunction(function strict_udf(_kwargs: Record<string, unknown>) {
      return null;
    }, "strict", {
      description: "必填校验",
      parametersSchema: {
        type: "object",
        properties: { deviceId: { type: "string", title: "DeviceId" } },
        required: ["deviceId"],
        title: "strict_udf",
      },
      returnsSchema: { type: "null", title: "", properties: {} },
    });
    try {
      registry.funcBindParams("strict_udf", []);
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("INVALID_PARAM");
      expect((e as ZdfError).key).toBe("strict_udf");
      expect((e as Error).message).toMatch(/INVALID_PARAM: deviceId is required/);
    }
  });
});

describe("getDecisionEntry 双列一次取（7.0.1）", () => {
  test("已注册 → {decision, content} 同返；未注册 → undefined", () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry() });
    runtime.createDecisionWithCacheKey("k-entry", graph);
    const entry = runtime.getDecisionEntry("k-entry");
    expect(entry).toBeDefined();
    expect(entry?.decision).toBeDefined();
    expect(entry?.content).toEqual(graph);
    expect(runtime.getDecisionEntry("k-absent")).toBeUndefined();
    // rev 维度同样可达
    runtime.createDecisionWithCacheKey("k-entry", graph, "v2");
    expect(runtime.getDecisionEntry("k-entry", "v2")).toBeDefined();
  });
});


describe("deprecation 遥测（7.1.1·8.0.0 前置批 G1 运行时证据通道）", () => {
  test("warn-once：同 API 重复调用仅首次告警，五 API 各自独立去重", () => {
    __resetDeprecationWarnings();
    const warns: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((m) => warns.push(String(m)));
    try {
      const runtime = makeRuntime();
      // create ×2 → 仅一次
      runtime.createDecisionWithCacheKey("tw", graphOf("v1"));
      runtime.createDecisionWithCacheKey("tw2", graphOf("v1"));
      runtime.updateDecisionWithCacheKey("tw", graphOf("v2"));
      runtime.deleteDecisionWithCacheKey("tw");
      void runtime.evaluateMany("tw", [{ input: {} }]);
      runtime.udfFunctionSchemaTools();

      const apiOf = (m: string) => (m.match(/\[zen-udf\] (\S+) deprecated/) ?? [])[1];
      const names = warns.map(apiOf);
      expect(names).toContain("createDecisionWithCacheKey");
      expect(names).toContain("updateDecisionWithCacheKey");
      expect(names).toContain("deleteDecisionWithCacheKey");
      expect(names).toContain("evaluateMany");
      expect(names).toContain("udfFunctionSchemaTools");
      // warn-once：每个 API 名恰好出现一次（Set 去重）
      for (const api of names) expect(names.filter((n) => n === api).length).toBe(1);
      // 迁移指引在消息内
      expect(warns.join("\n")).toContain("upsertDecisionWithCacheKey");
      expect(warns.join("\n")).toContain("udfFunctionSchemaNamespaces");
    } finally {
      spy.mockRestore();
      __resetDeprecationWarnings();
    }
  });
});

describe("双实例哨兵（依赖分裂防御）", () => {
  test("模块加载后 globalThis 旗标 = 版本戳（第二副本加载期据此 warn/throw）", async () => {
    const idx = await import("./index.ts");
    const g = globalThis as unknown as { __zen_udf_instance_loaded?: string };
    expect(g.__zen_udf_instance_loaded).toBe(idx.ZEN_UDF_VERSION);
  });

  test("strict 模式：ZDF_STRICT_SINGLETON=1 时第二副本加载 throw（双版本对消息）", async () => {
    const g = globalThis as unknown as { __zen_udf_instance_loaded?: string };
    g.__zen_udf_instance_loaded = "7.0.1"; // 模拟第一副本（旧版本）
    const prevEnv = process.env.ZDF_STRICT_SINGLETON;
    process.env.ZDF_STRICT_SINGLETON = "1";
    vi.resetModules();
    try {
      const strictSpec = "./index.ts?strict";
      await expect(import(strictSpec)).rejects.toThrow(/7\.0\.1 vs \d+\.\d+\.\d+/);
    } finally {
      if (prevEnv === undefined) delete process.env.ZDF_STRICT_SINGLETON;
      else process.env.ZDF_STRICT_SINGLETON = prevEnv;
      vi.resetModules();
    }
  });
});

describe("B2 错误收编（7.1.0·message 逐字·十二处全量）", () => {
  test("engine：loader 对象形态 → DECISION_NOT_FOUND", async () => {
    const runtime = new DecisionRuntime({
      registry: new UdfRegistry(),
      loader: { type: "static", content: {} },
    });
    await expect(runtime.getDecision("x")).rejects.toMatchObject({
      code: "DECISION_NOT_FOUND",
      key: "x",
    });
  });

  test("engine：NaN/Infinity 输入 → INVALID_PARAM", async () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry() });
    await expect(runtime.evaluateAsync("any", { x: NaN })).rejects.toMatchObject({
      code: "INVALID_PARAM",
    });
  });

  test("engine：requirePartition 缺分区 → MISSING_PARTITION", async () => {
    const runtime = new DecisionRuntime({ registry: new UdfRegistry(), requirePartition: true });
    await expect(runtime.evaluateAsync("k", {})).rejects.toMatchObject({ code: "MISSING_PARTITION" });
  });

  test("register：函数↔namespace 双向撞名 → NAME_CONFLICT", () => {
    const manager = new UdfRegistry();
    manager.registerFunction(() => null, "counter", undefined, "rate_1h");
    try {
      manager.registerFunction(() => null, "debug", undefined, "counter");
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("NAME_CONFLICT");
    }
    try {
      manager.registerFunction(() => null, "rate_1h", undefined, "other");
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("NAME_CONFLICT");
    }
  });

  test("register：overwrite 闸 → NAME_CONFLICT", () => {
    const manager = new UdfRegistry();
    manager.registerFunction(() => null, "owned_fn", undefined, "ns_a");
    try {
      manager.registerTools(
        [{ name: "owned_fn", description: "x", parametersSchema: { properties: {}, title: "owned_fn", type: "object" }, fn: () => null }],
        "ns_b",
      );
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("NAME_CONFLICT");
    }
  });

  test("register：函数未注册 → NOT_REGISTERED", async () => {
    const manager = new UdfRegistry();
    await expect(manager.call("ghost_fn", {})).rejects.toMatchObject({
      code: "NOT_REGISTERED",
      key: "ghost_fn",
    });
  });

  test("register：无名/reserved/缺 namespace/invalid pack → INVALID_PARAM ×4", () => {
    const manager = new UdfRegistry();
    // 无名（匿名函数表达式）
    expect(() =>
      manager.registerFunction(function () {
        return null;
      }, "ns"),
    ).toThrow(ZdfError);
    try {
      manager.registerFunction(function anon_probe() {
        return null;
      }, "zen.probe");
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("INVALID_PARAM");
    }
    try {
      manager.register({
        // 无 id 且工具无 namespace → fallbackNs 缺失 → INVALID_PARAM（register.ts :564 收编点）
        tools: [{ name: "no_ns_fn", description: "x", run: () => ({}) } as never],
      });
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("INVALID_PARAM");
    }
    try {
      createUdfRuntime({
        packs: [{ namespace: "bad", tools: [{ name: "t", fn: undefined as never }] }],
      });
      expect.unreachable();
    } catch (e) {
      expect((e as ZdfError).code).toBe("INVALID_PARAM");
    }
  });
});
