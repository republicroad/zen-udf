// zen-udf 核心运行时：引擎适配 / UdfPack 注册表 / L1 决策缓存 / ExecContext /
// 断路器 / 分区端口。
// 2.0.0 起**不再内置参考域**（batteries-included 拆除）——参考域迁移至
// @republicroad/zen-udf-contrib（独立包独立 registry，宿主按需装载/组合）。

// zen-udf 版本常量（7.1.0）：与 package.json 双点维护（bump 时同步）——
// 哨兵消息双版本对的诊断数据源
export const ZEN_UDF_VERSION = "7.1.0";

// 多实例哨兵（依赖分裂防御）：globalThis 哨兵检测依赖树中的多个 zen-udf 副本——
// 副本各自持有独立 globalUdfRegistry（注册面分裂·宿主跨包注册静默丢失）。
// 生产实证：宿主 overrides 强制单实例前，contrib 依赖锁 ^6 拉出 6.0.2 第二
// 实例致九域静默消失。修复=宿主 overrides/lock 收敛单实例；哨兵让此类分裂
// 加载期一行告警直指根因。7.1.0 升级：旗标=版本戳（warn 消息带双版本对——
// "哪两个版本在打架"）；ZDF_STRICT_SINGLETON=1（env，加载期唯一生效通道）
// 时 warn → throw——测试/CI 硬失败把"上线后排查目录缺域"变成"CI 红灯一行
// 根因"；生产缺省 warn 不变（可运行降级态不拒绝启动）。
const g = globalThis as unknown as { __zen_udf_instance_loaded?: string };
if (g.__zen_udf_instance_loaded) {
  const msg =
    `[zen-udf] multiple instances detected (${g.__zen_udf_instance_loaded} vs ${ZEN_UDF_VERSION}) — ` +
    "依赖树存在多个 zen-udf 副本，globalUdfRegistry 各自独立（注册面分裂）。" +
    "检查宿主 overrides/lock 收敛单实例。";
  if (process.env.ZDF_STRICT_SINGLETON === "1") {
    throw new Error(msg);
  }
  console.warn(msg);
}
g.__zen_udf_instance_loaded = ZEN_UDF_VERSION;

export { type CircuitBreaker, InMemoryCircuitBreaker, NoopCircuitBreaker } from "./breaker.ts";
export {
  type CacheMetricsSnapshot,
  DecisionCache,
  type DecisionCacheEntry,
  type DecisionCacheOptions,
} from "./decision-cache.ts";
export {
  DecisionRuntime,
  type DecisionRuntimeOptions,
  type MetricsEvent,
  type SubDecisionLoader,
  type UdfTrace,
  type UpsertDecisionOptions,
} from "./engine.ts";
export {
  type ExecContext,
  getExecContext,
  runWithExecContext,
} from "./exec-context.ts";
export { createZenExpressionEvaluator } from "./expression-evaluator.ts";
export { type ZdfErrorCode, ZdfError } from "./errors.ts";
export {
  type DecisionFixture,
  type DecisionTestExecutor,
  type Expectation,
  type ExpressionEvaluator,
  type FixtureOutcome,
  type FixtureReport,
  type FixtureResult,
  type RunDecisionTestsOptions,
  runDecisionTests,
} from "./fixtures.ts";
export { type ConcurrencyLimiter, InMemoryConcurrencyLimiter, NoopConcurrencyLimiter } from "./limiter.ts";
export {
  type ContribToolDef,
  type CreateUdfRuntimeOptions,
  type CustomFunctionTool,
  type CustomNodeNamespace,
  createUdfRuntime,
  globalUdfRegistry,
  type JsonSchema,
  type JsonSchemaProperty,
  type PackQualityIssue,
  packChecks,
  RESERVED_NAMESPACE_PREFIXES,
  reservedNamespaceViolation,
  type UdfPack,
  type UdfPackMeta,
  UdfRegistry,
  type UdfSchema,
  type UdfSchemaParameter,
  validatePack,
} from "./register.ts";
export { createRuntimeExecutor } from "./runtime-executor.ts";
export type { ToolContext, ToolExample, UdfPackDef, UdfTool, UdfToolDef } from "./tool.ts";
export { pack, toConformance, tool } from "./tool.ts";
