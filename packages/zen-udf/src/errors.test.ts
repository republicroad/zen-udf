import { describe, expect, test } from "vitest";

import { DecisionRuntime } from "./engine.ts";
import { ZdfError } from "./errors.ts";
import { UdfRegistry } from "./register.ts";

/**
 * ZdfError 结构化错误收编（7.0.1）+ getDecisionEntry 双列取 + 双实例哨兵旗标。
 * 兼容性基线：ZdfError extends Error——message 逐字保持（宿主 message 断言不变）。
 */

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

describe("双实例哨兵（依赖分裂防御）", () => {
  test("模块加载后 globalThis 旗标置位（第二副本加载期据此 warn）", async () => {
    await import("./index.ts");
    const g = globalThis as unknown as { __zen_udf_instance_loaded?: boolean };
    expect(g.__zen_udf_instance_loaded).toBe(true);
  });
});
