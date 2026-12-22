import type { DecisionRuntime } from "./engine.ts";
import type { ExecContext } from "./exec-context.ts";
import { runWithExecContext } from "./exec-context.ts";
import type { DecisionFixture, DecisionTestExecutor } from "./fixtures.ts";

/** 夹具专用键命名空间：不碰宿主服务键空间（隔离修复，ADR-014 问题 4） */
const FIXTURES_KEY_PREFIX = "__fixtures__:";

/**
 * 服务端便利适配器：runtime 世界一行接入 executor 契约（ADR-014 附 A.3）。
 * 服务端面——与 runner 子路径（@republicroad/zen-udf/runner，零依赖）分离，
 * 浏览器消费走宿主自造 executor（ADR-014 包面注记）。
 */
export const createRuntimeExecutor = (
  runtime: DecisionRuntime,
  options: { key: string; model: string | object; rev?: string; tenantId?: string },
): DecisionTestExecutor => {
  // 夹具租户标识走 meta 数据面（批次 167：参考域约定键 `meta.tenantId`）——
  // 分区派生仍由 runtime 的 partitionKey 提取器决定（宿主配置了才分区，
  // 未配置 = 夹具键全局共享，单租户测试形态零影响）
  const tenantId = options.tenantId ?? "fixtures";
  const rev = options.rev ?? "latest";
  const cacheKey = `${FIXTURES_KEY_PREFIX}${options.key}`;
  // promise memo：并发首跑只登记一次（闭包 boolean 有竞态窗口）
  let registration: Promise<void> | null = null;

  const ensureRegistered = (): Promise<void> => {
    registration ??= runWithExecContext({ meta: { tenantId } }, async () => {
      // upsert 单次注册（7.1.2）：create/catch/update 双步退役——deprecation 遥测
      // G1 动态证据通道的框架自身消费点清退（verdict 复测遥测归零依赖）；语义等价
      // 且 content 未变时短路复用编译实例（旧双步的无条件重建不再发生）
      await runtime.upsertDecisionWithCacheKey(cacheKey, options.model, rev);
    });
    return registration;
  };

  return async (fixture: DecisionFixture) => {
    await ensureRegistered();
    const startedAt = Date.now();
    const execCtx: ExecContext = {
      meta: { tenantId, ...(fixture.asOf ? { eventTime: fixture.asOf } : {}) },
    };
    // trace 开销是测试语义的一部分（traceHits 矩阵列）——此处显式要 trace
    const outcome = await runWithExecContext(execCtx, () =>
      runtime.evaluateAsync(cacheKey, fixture.input, { trace: true }, rev),
    );
    return {
      result: outcome.result,
      durationMs: Date.now() - startedAt,
      traceHits: Object.keys((outcome.trace ?? {}) as Record<string, unknown>),
    };
  };
};
