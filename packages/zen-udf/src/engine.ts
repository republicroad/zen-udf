import type {
  ZenDecision,
  ZenEngineHandlerRequest,
  ZenEngineHandlerResponse,
  ZenEngineOptions,
  ZenEvaluateOptions,
} from "@republicroad/zen-engine";
import { evaluateExpressionSync, ZenDecisionContent, ZenEngine } from "@republicroad/zen-engine";

import type { CircuitBreaker } from "./breaker.ts";
import { type CacheMetricsSnapshot, DecisionCache } from "./decision-cache.ts";
import { type ExecContext, getExecContext, runWithExecContext } from "./exec-context.ts";
import { warnDeprecatedOnce } from "./deprecation.ts";
import { ZdfError } from "./errors.ts";

/**
 * 键序归一化递归序列化（7.1.0 重引入，observe-memo 时代同款）：upsert content-hash
 * 短路的比对基准。同构 JSON 经 DB 往返/序列化路径键序漂移——朴素 JSON.stringify
 * 会误判"变了"触发假重建，必须键序归一化后比对。
 */
function stableStringifyValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stableStringifyValue);
  if (v !== null && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>)
        .map(([k, x]) => [k, stableStringifyValue(x)] as [string, unknown])
        .sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    );
  }
  return v;
}
const stableStringify = (v: unknown): string => JSON.stringify(stableStringifyValue(v));
import { asTypedValueEnvelope, type TypedValueEnvelope } from "./instances/envelope.ts";
import { buildInstanceSchedule, type ExprAstItem, extractInstanceRefs } from "./instances/plan.ts";
import { substituteInstanceRefs } from "./instances/substitute.ts";
import type { ConcurrencyLimiter } from "./limiter.ts";
import { withOtelSpan } from "./otel.ts";
import type { JsonSchema } from "./register.ts";
import { globalUdfRegistry, type UdfRegistry } from "./register.ts";

const CUSTOM_HANDLER_META = "__meta__";

/** UDF 函数粒度执行轨迹（执行规范 §6.6）：经 customHandler 的 traceData 下发；
 * 5.1.0 起同时经 traceSink 事实流逐条回调（回放 v2 材料，ADR：verdict-016） */
export interface UdfTrace {
  /** 表达式实例 key（customNode 输出字段） */
  key: string;
  name: string;
  micros: number;
  /** 节点 id（5.1.0 补齐——回放 cursor 定位维 nodeId:exprKey:occurrence） */
  nodeId?: string;
  /** 入参求值结果快照（5.1.0 补齐——kwargs 求值/绑定后的最终业务入参，不含
   * context/func_id/_node_input_ 注入键；bind 失败时为已求值部分） */
  args?: unknown;
  /** 违例/异常码：INVALID_PARAM / UDF_TIMEOUT / INVALID_RESULT / UDF_NOT_FOUND / UDF_ERROR / CIRCUIT_OPEN */
  code?: string;
  issues?: string[];
  /** UDF 返回值快照（traceData 调试面；错误路径为结构化错误对象） */
  outcome?: unknown;
}

interface EvaluateResponse {
  performance: string;
  result: unknown;
  trace?: unknown;
}

/** DecisionRuntime 构造项：zen-engine 原生 options + 实例级 UDF 注册表 + L1 缓存配置 */
/**
 * upsert 写意图旗标（7.1.0，Redis SET NX/XX 同款）：互斥，双 true = INVALID_PARAM。
 * 缺省（无旗标）= create-or-replace。
 */
export interface UpsertDecisionOptions {
  /** create-only：已存在 → ZdfError ALREADY_EXISTS——create 排他防御承接 */
  ifNotExists?: boolean;
  /** update-only：不存在 → ZdfError NOT_EXISTS——update 排他防御承接 */
  ifExists?: boolean;
}

/**
 * 子决策 loader 契约类型（7.1.0 显式化——§10.8 裁定仅函数形态；static/fs/zip
 * 对象形态为引擎原生内容源，保留在 ZenEngineOptions["loader"] 内联联合中）。
 * 给 key 返回图原料——三形态 object | Buffer | ZenDecisionContent
 * （getDecision 归一化为图对象）；**返 null/undefined = 子决策未注册**
 * （抛 ZdfError SUB_DECISION_NOT_REGISTERED）。语义纪律：loader 闭包自持
 * 上下文（宿主实例查询面勿混入——getDecisionCache(key).content 误用教训，
 * 取面用 getDecisionEntry）。
 */
export type SubDecisionLoader = (
  key: string,
) => object | Buffer | ZenDecisionContent | Promise<object | Buffer | ZenDecisionContent>;

export interface DecisionRuntimeOptions extends Omit<ZenEngineOptions, "customHandler" | "loader"> {
  /** 缺省回落 globalUdfRegistry（配合 `@republicroad/zen-udf` 根导入的 reference 装载） */
  registry?: UdfRegistry;
  /**
   * 子决策 loader（7.0.0 拓宽——守卫退役）：**sync/async 函数双形态** + 引擎原生
   * static/fs/zip 对象形态。TS 实证两模式真相：引擎内核 TSFN 对返回值做
   * Promise.then（sync 返回值 oneshot canceled 崩），async 无恙——构造期桥对内核
   * 统一 async（sync 宿主无感），getDecision await 双形态通吃。内容允许
   * object | Buffer | ZenDecisionContent（getDecision 归一化为图对象）；
   * 返 null/undefined = 子决策未注册（抛 ZdfError SUB_DECISION_NOT_REGISTERED）。
   * 守卫史："loader returned a Promise" 为 python zen-rule 移植遗产（当时 async
   * loader 有问题），TS 侧不成立——7.0.0 摘除。
   */
  loader?: ZenEngineOptions["loader"] | SubDecisionLoader;
  /**
   * L7/ADR-008：宿主自定义分发 handler。返回 undefined（not-handled 语义）时回落
   * 内置 UDF 分发（decline）；或显式委托 runtime.handleCustomNode（组合形态）。
   * 缺省 = 全部走内置 UDF 分发。详见 ADR-008。
   */
  customHandler?: (request: ZenEngineHandlerRequest) => Promise<ZenEngineHandlerResponse | undefined>;
  /** L1 决策缓存容量（条目数），缺省 500 */
  cacheCapacity?: number;
  /** 缓存指标 sink（verdict 接 Prometheus 用），每次读写后回调快照 */
  metricsSink?: (snapshot: CacheMetricsSnapshot) => void;
  /** 空闲 TTL 毫秒（BB3）：条目自 lastAccess 超过该时长即惰性过期；缺省关闭 */
  idleTtlMs?: number;
  /** per-tenant 并发闸（执行规范 §6.3）；缺省不限并发 */
  limiter?: ConcurrencyLimiter;
  /** 熔断器（Y5）：per 分区+udfName 故障隔离；缺省无熔断 */
  breaker?: CircuitBreaker;
  /**
   * 分区提取器端口（批次 167 立法）：宿主声明引擎机制（决策缓存键/熔断器/并发闸/
   * 审计与指标事件）的隔离分区键如何从执行上下文派生——应用域概念（如多租户的
   * `meta.tenantId`）由宿主在此映射，引擎自身零应用域概念、不读 meta（读取 meta
   * 的是宿主自己给的函数，data/control 分离保持；隔离键显式声明禁 ambient——
   * Stripe named rate limiter / Flink state descriptor 同款哲学）。
   * 缺省 undefined = 无分区形态（缓存键退化 `:key@rev`、熔断/并发闸全局共享）。
   */
  partitionKey?: (ctx: ExecContext) => string | undefined;
  /**
   * 分区强制门（可选，fail closed）：开启后 evaluate 入口在分区缺失时拒绝执行——
   * 泛化替代原 requireTenantContext 的多租户防线（防串染）。缺省 false = 宿主自管
   * （横切守卫在宿主边界层——Spring filter chain / gRPC interceptor 同款哲学）。
   */
  requirePartition?: boolean;
  /**
   * 返回值契约档位（执行规范 §6.5，宿主裁决 D5）：缺省 `warn`——违例计入 traceData、
   * 结果原样下发；`enforce` 把违例结果替换为 INVALID_RESULT 结构化错误。
   */
  resultValidation?: "off" | "warn" | "enforce";
  /** UDF 错误消息脱敏器（执行规范 §6.7）；缺省内置规则（路径/敏感环境值替换为占位） */
  sanitizer?: (message: string) => string;
  /** OpenTelemetry 桥（Y6）：置 true 且宿主安装 @opentelemetry/api 时，evaluate 产生根 span（UdfTrace 作为事件） */
  otel?: boolean;
  /** 统一观测 sink（BB5）：UDF/熔断/并发闸事件流；缺省 undefined = 不出观测事件。
   * 聚合信号契约——可采样、可丢弃、按 kind 聚合；保真事实流勿挂此处（见 traceSink） */
  metrics?: (event: MetricsEvent) => void;
  /**
   * UDF 事实流 sink（5.1.0 additive，回放 v2 材料——ADR：verdict-016）：每 UDF 调用
   * 一条保真记录（含 args/outcome/nodeId），与 metrics 分立——metrics 的合法聚合/采样
   * 优化不得静默丢失日志材料（OTel 三信号分离同构）。发射点 = handleCustomNode 汇总处
   * （拓扑序，§11 调度器单源——回放依赖稳定序）；不受 evaluate trace 开关卡控。
   * 缺省 undefined = 零开销零行为（与 5.0.0 一致）。关联键（request_id/model_id 等）
   * 由宿主 sink 实现内经 ALS（ExecContext.meta）自取——机制层只给事实不管关联。
   */
  traceSink?: (trace: UdfTrace) => void;
}

/**
 * 统一观测事件（BB5）：metrics sink 按 kind 聚合——
 * udf（每次 UDF 调用）/ circuit（熔断拒绝）/ limiter（并发闸等待）。
 * 聚合信号契约（可采样/可丢弃）；保真事实流走 traceSink（5.1.0 分立）。
 * verdict 侧聚合成 Prometheus 指标（如 zen_udf_udf_errors_total）。
 */
export type MetricsEvent =
  | { kind: "udf"; name: string; partition?: string; micros: number; code?: string }
  | { kind: "circuit"; key: string; allowed: false }
  | { kind: "limiter"; key: string; waitMicros: number };

interface GraphNode {
  type?: string;
  name?: string;
  content?: {
    config?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

interface GraphContent {
  id?: string;
  metadata?: Record<string, unknown>;
  nodes: GraphNode[];
  [key: string]: unknown;
}

function evaluateExpressionSafe(expr: string, input?: unknown): unknown {
  try {
    return evaluateExpressionSync(expr, input);
  } catch {
    return null;
  }
}

/** 内置脱敏规则（执行规范 §6.7）：绝对路径占位 + 敏感名环境变量值替换为 [ENV_NAME] */
/** AA3 输入序列化守卫：非有限数值（NaN/Infinity）无法跨 Rust 边界，执行前 fail fast */
const assertJsonSafeInput = (input: unknown): void => {
  JSON.stringify(input, (_key, value) => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new ZdfError("INVALID_PARAM", "[zen-udf] input contains a non-finite number (NaN/Infinity)");
    }
    return value;
  });
};

const sanitizeErrorDefault = (message: string): string => {
  let out = message.replace(/(?:[A-Za-z]:)?(?:[/\\][^\s'"`]+)+/g, "[path]");
  for (const [name, value] of Object.entries(process.env)) {
    if (/(secret|token|password|key|credential)/i.test(name) && value && value.length >= 4) {
      out = out.split(value).join(`[${name.toUpperCase()}]`);
    }
  }
  return out;
};

class DecisionRuntime {
  static CUSTOM_HANDLER_META = CUSTOM_HANDLER_META;

  engine: ZenEngine;
  options: DecisionRuntimeOptions;
  /** 实例级 UDF 注册表（缺省回落 globalUdfRegistry；多实例互不污染） */
  registry: UdfRegistry;
  /** L1 决策缓存（键含租户与 rev，见 docs/design/zen-udf-multi-tenant.md §3） */
  cache: DecisionCache;
  /** per-tenant 并发闸（缺省 undefined = 不限并发） */
  limiter?: ConcurrencyLimiter;
  /** 熔断器（缺省 undefined = 不熔断） */
  breaker?: CircuitBreaker;
  /** 分区提取器（缺省 undefined = 无分区形态）；分区键派生属宿主，见 DecisionRuntimeOptions.partitionKey */
  partitionKey?: (ctx: ExecContext) => string | undefined;
  /** 分区强制门（缺省 false） */
  requirePartition: boolean;
  /** 返回值契约档位（缺省 warn，宿主裁决 D5） */
  resultValidation: "off" | "warn" | "enforce";
  /** 错误消息脱敏器 */
  sanitizer: (message: string) => string;
  /** OTel 桥开关（缺省 false） */
  otel: boolean;
  /** 统一观测 sink（缺省 undefined = 不出观测事件） */
  metrics?: (event: MetricsEvent) => void;
  /** UDF 事实流 sink（5.1.0，缺省 undefined = 零行为）；契约见 DecisionRuntimeOptions.traceSink */
  traceSink?: (trace: UdfTrace) => void;

  constructor(options: DecisionRuntimeOptions = {}) {
    this.registry = options.registry ?? globalUdfRegistry;
    this.cache = new DecisionCache({
      capacity: options.cacheCapacity,
      metricsSink: options.metricsSink,
      idleTtlMs: options.idleTtlMs,
    });
    this.limiter = options.limiter;
    this.breaker = options.breaker;
    this.partitionKey = options.partitionKey;
    this.requirePartition = options.requirePartition ?? false;
    this.resultValidation = options.resultValidation ?? "warn";
    this.sanitizer = options.sanitizer ?? sanitizeErrorDefault;
    this.otel = options.otel ?? false;
    this.metrics = options.metrics;
    this.traceSink = options.traceSink;
    // L7（ADR-008）：宿主 customHandler 与内置 UDF 分发可组合——宿主 handler
    // 返回 undefined（not-handled 语义）时回落内置分发器（decline 语义）；
    // 内置分发器同时以 runtime.handleCustomNode 公开（显式委托形态，二选一或组合均可）。
    let installedHandler: NonNullable<ZenEngineOptions["customHandler"]>;
    if (options.customHandler != null) {
      const hostHandler = options.customHandler;
      installedHandler = async (request) => {
        const handled = await hostHandler(request);
        if (handled === undefined) {
          return this.handleCustomNode(request);
        }
        return handled;
      };
    } else {
      installedHandler = (request) => this.handleCustomNode(request);
    }
    // engine 视角的 handler 永不返回 undefined（decline 已回落内置），类型随之收窄。
    // loader 归一化桥（7.0.0）：内核 TSFN 对 loader 返回值做 Promise.then——sync
    // 返回值直接崩（LoaderError: oneshot canceled，实证）。宿主 sync/async 双形态
    // 统一包 async 供内核；内容经 normalizeLoaderContent 归一化（子决策未注册语义
    // 两路径一致）后 Buffer 化（内核 serde 契约）。this.options 保留宿主原始 loader
    // 供 getDecision await（sync 宿主无感）。
    const { loader: hostLoader, ...restOptions } = options;
    const engineOptions: ZenEngineOptions = { ...restOptions, customHandler: installedHandler };
    if (typeof hostLoader === "function") {
      engineOptions.loader = async (key: string) => {
        // graphAddons 预处理（D1 立法）：内核取 content 自建子图不过 getDecision
        // 管线——桥内补齐 graphAddons（expr_asts 预编译 / passThrough 缺省 /
        // __meta__ 命名空间），否则子图 customNode 静默空转（schedule 空）。幂等
        // （createDecision 二次处理同值）。
        const content = this.graphAddons(
          DecisionRuntime.normalizeLoaderContent(await hostLoader(key), key) as GraphContent,
          key,
        );
        return Buffer.from(JSON.stringify(content));
      };
    } else if (hostLoader !== undefined) {
      engineOptions.loader = hostLoader;
    }
    this.options = { ...engineOptions, loader: hostLoader } as DecisionRuntimeOptions;
    this.engine = new ZenEngine(engineOptions);
  }

  createDecision(content: string | object, key?: string): ZenDecision {
    const contentObj = typeof content === "string" ? JSON.parse(content) : content;
    const enhanced = this.graphAddons(contentObj, key);
    const decisionContent = new ZenDecisionContent(enhanced);
    return this.engine.createDecision(decisionContent);
  }

  /**
   * 分区键派生单源（批次 167）：引擎全部隔离机制（缓存键/熔断/并发闸/审计与指标
   * 事件）统一经此取分区——宿主 partitionKey 提取器是唯一来源，引擎自身不解读。
   */
  private partitionOf(ctx: ExecContext | undefined): string | undefined {
    return this.partitionKey?.(ctx ?? {});
  }

  /**
   * L1 缓存键：`${partition}:${key}@${rev}`——不可变版本键，与 verdict `modelId:v{rev}` 对齐。
   * 无分区形态（partitionKey 未配置或提取为 undefined）时分区段为空串，缓存键退化
   * `:key@rev`——同 key@rev 全局共享一份（宿主保证 key 全局唯一或自带分区段）。
   */
  private composeCacheKey(key: string, rev?: string): string {
    const partition = this.partitionOf(getExecContext()) ?? "";
    const ck = partition + ":" + key + "@" + (rev ?? "latest");
    return ck;
  }

  private buildAndCache(cacheKey: string, content: string | object, key?: string): ZenDecision {
    const startedAt = this.cache.markBuildStart();
    const decision = this.createDecision(content, key);
    this.cache.markBuildEnd(startedAt);
    this.cache.set(cacheKey, { decision, content });
    return decision;
  }

  /**
   * 幂等注册（7.1.0 主形态——写意图重设计，业界对照见 design 文档 §2.3 修订版）：
   * 缺省 create-or-replace；ifNotExists/ifExists 旗标收窄意图（Redis SET NX/XX
   * 同款，互斥，双旗标 = INVALID_PARAM）。content-hash 短路：同 (key, rev) 且
   * content 未变（键序归一化深比对——stableStringify）→ 返回缓存编译实例零重建
   * （zen-rule 核心意图「仅规则修改时才重新反序列化」的延续；比对双侧统一归一化
   * ——缓存内可能存历史 delegate 的原始形态）。旗标优先于短路：ifNotExists 下
   * 键存在即抛（排他意图先于内容比对）。并发 upsert 同 key@rev 不同 content =
   * last-wins（单线程同步路径无并发窗口，跨请求语义）。composeCacheKey 形态
   * 不变：`${partition}:${key}@${rev ?? "latest"}`。
   */
  upsertDecisionWithCacheKey(
    key: string,
    content: string | object,
    rev?: string,
    opts?: UpsertDecisionOptions,
  ): ZenDecision {
    if (opts?.ifNotExists && opts?.ifExists) {
      throw new ZdfError("INVALID_PARAM", "upsert opts: ifNotExists/ifExists are mutually exclusive", key);
    }
    const cacheKey = this.composeCacheKey(key, rev);
    const cached = this.cache.get(cacheKey);
    if (cached && opts?.ifNotExists) {
      // 旗标优先于短路：排他意图先于内容比对
      throw new ZdfError("ALREADY_EXISTS", `rule key:${key} is existed (upsert ifNotExists)`, key);
    }
    if (!cached && opts?.ifExists) {
      throw new ZdfError("NOT_EXISTS", `rule key:${key} is not existed (upsert ifExists)`, key);
    }
    const contentObj = typeof content === "string" ? JSON.parse(content) : content;
    if (cached && contentObj != null) {
      // content-hash 短路：比对双侧统一归一化（缓存内可能存 delegate 历史原始形态）。
      // null content 跳过短路 → buildAndCache → graphAddons DECISION_NOT_FOUND 语义。
      const incoming = DecisionRuntime.normalizeLoaderContent(contentObj, key);
      const stored = DecisionRuntime.normalizeLoaderContent(cached.content, key);
      if (stableStringify(incoming) === stableStringify(stored)) {
        return cached.decision;
      }
    }
    return this.buildAndCache(cacheKey, contentObj, key);
  }

  /**
   * 创建决策（注册到 L1 缓存键）。
   *
   * @deprecated 7.1.0：改用 `upsertDecisionWithCacheKey(key, content, rev, { ifNotExists: true })`
   * （写意图合一，Redis SET NX 同款）。本 delegate 保留既有存在性预检与 message
   * 逐字（宿主断言兼容），8.0.0 物理删除。
   */
  createDecisionWithCacheKey(key: string, content: string | object, rev?: string): ZenDecision {
    warnDeprecatedOnce(
      "createDecisionWithCacheKey",
      "upsertDecisionWithCacheKey(key, content, rev, { ifNotExists: true })",
    );
    const cacheKey = this.composeCacheKey(key, rev);
    if (this.cache.has(cacheKey)) {
      throw new ZdfError(
        "ALREADY_EXISTS",
        "rule key:" + key + " is existed, if confirm to overwrite this key, please use updateDecisionWithCacheKey",
        key,
      );
    }
    return this.upsertDecisionWithCacheKey(key, content, rev, { ifNotExists: true });
  }

  /**
   * 覆写决策（键必须已存在）。
   *
   * @deprecated 7.1.0：改用 `upsertDecisionWithCacheKey(key, content, rev, { ifExists: true })`。
   * 本 delegate 保留既有存在性预检与 message 逐字（宿主断言兼容），8.0.0 物理删除。
   */
  updateDecisionWithCacheKey(key: string, content: string | object, rev?: string): ZenDecision {
    warnDeprecatedOnce(
      "updateDecisionWithCacheKey",
      "upsertDecisionWithCacheKey(key, content, rev, { ifExists: true })",
    );
    const cacheKey = this.composeCacheKey(key, rev);
    if (!this.cache.has(cacheKey)) {
      throw new ZdfError(
        "NOT_EXISTS",
        "rule key:" + key + " is not existed, please use createDecisionWithCacheKey",
        key,
      );
    }
    return this.upsertDecisionWithCacheKey(key, content, rev, { ifExists: true });
  }

  /**
   * @deprecated 7.0.1：生产宿主普查零调用（容量淘汰宿主自管）。实现保留，
   * 双版本后物理删除。
   */
  deleteDecisionWithCacheKey(key: string, rev?: string): void {
    warnDeprecatedOnce(
      "deleteDecisionWithCacheKey",
      "capacity eviction is host-managed (LRU capacity / idleTtlMs)",
    );
    const cacheKey = this.composeCacheKey(key, rev);
    if (!this.cache.has(cacheKey)) {
      throw new ZdfError("NOT_EXISTS", "delete failed! rule key:" + key + " is not existed", key);
    }
    this.cache.delete(cacheKey);
  }

  /**
   * loader 内容归一化（7.0.0）：loader 契约允许 object | Buffer | ZenDecisionContent
   * 三形态——createDecision 只吃 string|object。null/undefined 报「子决策未注册」
   * （6.0.3 语义保持，键在消息内宿主 e2e 可断言）；Buffer/ZenDecisionContent 解析
   * 为图对象（Buffer 直喂 createDecision 会 JSON.stringify 成 {type:'Buffer',...}
   * 垃圾图——存量潜在 bug 一并修复）。
   */
  private static normalizeLoaderContent(c: unknown, key: string): object {
    if (c == null) {
      throw new ZdfError(
        "SUB_DECISION_NOT_REGISTERED",
        `sub-decision not registered: decision "${key}"（子决策未注册——loader 未返回图内容）`,
        key,
      );
    }
    if (Buffer.isBuffer(c)) {
      return JSON.parse(c.toString("utf8")) as object;
    }
    if (typeof (c as { toBuffer?: unknown })?.toBuffer === "function") {
      return JSON.parse((c as ZenDecisionContent).toBuffer().toString("utf8")) as object;
    }
    return c as object;
  }

  /**
   * 决策解析（7.0.0 async 化）：sync/async loader 双形态通吃——守卫退役
   * （"loader returned a Promise" 为 python zen-rule 移植遗产；TS 实证 async 无恙
   * 而两模式互斥死结在守卫本身：sync loader 传引擎内核 oneshot canceled 崩 /
   * async loader 被本守卫拒——构造期桥已对内核统一 async，此处 await 双形态）。
   * 分区键在入口同步段捕获（ALS 内），跨 await 不丢失。
   */
  async getDecision(key: string, rev?: string): Promise<ZenDecision> {
    const cacheKey = this.composeCacheKey(key, rev);
    const cached = this.cache.get(cacheKey);
    if (cached) {
      return cached.decision;
    }
    const loader = this.options.loader;
    // zen-engine 2.0：loader 为「函数 | static/fs/zip 对象」四形联合——对象形态
    // 无键解析语义（决策须经本仓 createDecision* 管线过 graphAddons）
    if (typeof loader !== "function") {
      throw new ZdfError(
        "DECISION_NOT_FOUND",
        "decision " + key + " not found, please use createDecisionWithCacheKey",
        key,
      );
    }
    const content = DecisionRuntime.normalizeLoaderContent(await loader(key), key);
    const startedAt = this.cache.markBuildStart();
    const decision = this.createDecision(content, key);
    this.cache.markBuildEnd(startedAt);
    this.cache.set(cacheKey, { decision, content });
    return decision;
  }

  /**
   * 返回 ZenDecision 编译实例（高频求值复用取面）——无 .content 列；取图 JSON
   * 原料用 getContentCache(key)。
   */
  getDecisionCache(key: string, rev?: string): ZenDecision | undefined {
    return this.cache.get(this.composeCacheKey(key, rev))?.decision;
  }

  /** 返回图 JSON 原料——loader 重建/审计/下发取面。 */
  getContentCache(key: string, rev?: string): unknown {
    return this.cache.get(this.composeCacheKey(key, rev))?.content;
  }

  /**
   * 双列一次取（entry 形态）：decision 编译实例 + content 原料 JSON 同返。
   * 宿主 loader 重建/审计/下发场景一行拿全（消除 getDecisionCache/content
   * 两 API 误用空间——2026-12 宿主误用教训：ZenDecision 无 .content 列）。
   * 未注册返回 undefined。
   */
  getDecisionEntry(key: string, rev?: string): { decision: ZenDecision; content: unknown } | undefined {
    const entry = this.cache.get(this.composeCacheKey(key, rev));
    if (!entry) return undefined;
    return { decision: entry.decision, content: entry.content };
  }

  /**
   * 分区强制门（可选，fail closed）：仅 DecisionRuntimeOptions.requirePartition 开启时
   * 在 evaluate 入口拒绝分区缺失的执行（防串染）；缺省零强制——宿主自管。
   */
  private requirePartitionContext(): void {
    if (!this.requirePartition) return;
    if (this.partitionOf(getExecContext()) === undefined) {
      throw new ZdfError(
        "MISSING_PARTITION",
        "[zen-udf] missing exec context partition — provide partitionKey extractor or wrap the call with partition-bearing meta",
      );
    }
  }

  /**
   * 批次 166（宿主裁定）：上下文传递已切原生 execution_context 通道
   * （fork 2.1.9+enriched 内核原生支持，CustomNodeRequest.execution_context），
   * 保留键嵌入 input 的变通整体退役——passThrough 衰减结构性根治。
   */

  evaluate(key: string, ctx: unknown, options?: unknown, rev?: string): Promise<EvaluateResponse> {
    return this.evaluateAsync(key, ctx, options, rev);
  }

  async evaluateAsync(key: string, ctx: unknown, options?: unknown, rev?: string): Promise<EvaluateResponse> {
    const evalInternal = async (
      span?: { addEvent(name: string, attrs: Record<string, unknown>): void } | undefined,
    ) => {
      this.requirePartitionContext();
      assertJsonSafeInput(ctx);
      const decision = await this.getDecision(key, rev);
      const execCtx = getExecContext();
      // OTel 桥（Y6）：宿主 otel:true 时强制上游 trace——span events 来源 =
      // 节点 traceData（批次 170：journal 通道随审计机制退役，traceData 为唯一来源）
      const evalOpts = this.otel
        ? ({ ...(options as Record<string, unknown> | undefined), trace: true } as ZenEvaluateOptions)
        : (options as ZenEvaluateOptions | null | undefined);
      const result: EvaluateResponse = (await decision.evaluate(
        ctx,
        evalOpts,
        execCtx,
      )) as EvaluateResponse;
      if (span) {
        const trace = result.trace as
          | Record<string, { traceData?: { udf?: Array<UdfTrace & { outcome?: unknown }> } }>
          | undefined;
        for (const nodeTrace of Object.values(trace ?? {})) {
          for (const t of nodeTrace?.traceData?.udf ?? []) {
            span.addEvent("zen-udf.udf", { key: t.key, name: t.name, micros: t.micros, code: t.code ?? "ok" });
          }
        }
      }
      return result;
    };
    if (this.otel) {
      return withOtelSpan(
        "zen-udf.evaluate",
        { attributes: { "zen-udf.key": key, "zen-udf.rev": rev ?? "latest" } },
        (span) => evalInternal(span),
      );
    }
    return evalInternal();
  }

  /**
   * 批量评估（AA4）：同模型多输入并发执行，逐条错误隔离（单条失败不影响他条）。
   * 每条独立走 evaluateAsync（租户上下文/审计/缓存语义与单请求完全一致）。
   *
   * @deprecated 7.0.1：生产宿主普查零调用（批量=宿主逐行 evaluateAsync 等价形态）。
   * 实现保留，双版本后物理删除。
   */
  async evaluateMany(
    key: string,
    jobs: Array<{ input: unknown; options?: unknown; rev?: string }>,
  ): Promise<Array<{ ok: true; result: EvaluateResponse } | { ok: false; error: string }>> {
    warnDeprecatedOnce("evaluateMany", "per-item evaluateAsync (Promise.all)");
    return Promise.all(
      jobs.map(async (job) => {
        try {
          return { ok: true as const, result: await this.evaluateAsync(key, job.input, job.options, job.rev) };
        } catch (e) {
          return { ok: false as const, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
  }

  graphAddons(content: GraphContent, key?: string): object {
    // content null 防御（6.0.3）：deep clone（JSON.stringify(null)="null" → parse null）
    // 后续 ruleGraph.id/nodes 访问会以裸 TypeError 崩——content 缺失属「决策不存在」
    // 语义，明确报 decision not found for key（key 由调用链穿线；裸 createDecision
    // 无键上下文时报 (unknown)），替代隐晦的 reading 'id' of null
    if (content == null) {
      throw new ZdfError(
        "DECISION_NOT_FOUND",
        `decision not found for key: ${key ?? "(unknown)"} — graph content is null（图内容为空：子决策未注册或宿主传参缺失）`,
        key,
      );
    }
    const ruleGraph = JSON.parse(JSON.stringify(content)) as GraphContent;

    if (!ruleGraph.id) {
      ruleGraph.id =
        typeof globalThis.crypto?.randomUUID === "function" ? globalThis.crypto.randomUUID() : `decision-${Date.now()}`;
    }

    const inputNodeName =
      ruleGraph.nodes
        .filter((n) => n.type === "inputNode")
        .map((n) => n.name)
        .filter(Boolean)[0] ?? "";

    const ruleId = ruleGraph.id ?? "";
    const ruleMeta = ruleGraph.metadata ?? {};
    (ruleMeta as Record<string, unknown>)["namespace"] = ruleId;
    (ruleMeta as Record<string, unknown>)["inputNode_name"] = inputNodeName;

    for (const node of ruleGraph.nodes) {
      if (node.type !== "customNode") continue;
      const config = (node.content?.config ?? {}) as Record<string, unknown>;

      const chMeta = ((config[CUSTOM_HANDLER_META] as Record<string, unknown>) ??
        (config["meta"] as Record<string, unknown>) ??
        {}) as Record<string, unknown>;
      Object.assign(chMeta, ruleMeta);
      config[CUSTOM_HANDLER_META] = chMeta;

      if (config["passThrough"] == null) {
        config["passThrough"] = true;
      }

      const customExpressions = config["expressions"] as ExprAstItem[] | undefined;
      if (customExpressions) {
        const exprAsts: ExprAstItem[] = [];
        for (const funcItem of customExpressions) {
          const item = { ...funcItem };
          item.value = DecisionRuntime.normalizeOperatorCall(funcItem.value);
          exprAsts.push(item);
        }
        config["expr_asts"] = exprAsts;
      }
    }

    return ruleGraph;
  }

  static parseOperatorExpr(expr: string | string[]): string[] {
    if (Array.isArray(expr)) {
      return expr;
    }
    const pattern = /;;(?=(?:[^"'`]*["'`][^"'`]*["'`])*[^"'`]*$)/;
    const parts = expr.split(pattern).map((s) => s.trim());
    return parts;
  }

  /**
   * 调用形态归一（JSON-RPC 式类型判别）：字符串 = legacy `;;`、数组 = 位置、
   * 对象 = 命名（`$call` 保留键 + 具名实参）。对象形态原样透传，执行期判别。
   */
  static normalizeOperatorCall(
    value: string | string[] | Record<string, unknown>,
  ): string | string[] | Record<string, unknown> {
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return value;
    }
    return DecisionRuntime.parseOperatorExpr(value as string | string[]);
  }

  /**
   * 规范化调用为 ADR-015 具名字典形态（CONTRACT §11 canonical）：
   * `{ $call: fn, kwargs: {...} }`。
   *
   * 三形态同吃（与执行语义同源——经 normalizeOperatorCall）：
   * - 具名对象：已规范（kwargs 信封）或 legacy 平面（除 $call 外键即参数），照实收编；
   * - 位置数组：按 parametersSchema.properties 键序映射为具名；
   *   **结构归一、值不造**——超出声明位的多余位置值原样收进保留键
   *   `$positional`（$ 前缀与参数键永不碰撞，供漂移带按 extra 检出）；
   * - 表达式字符串：经 parseOperatorExpr 同路径解析（与执行一致的单一事实源）；
   *   不可解析返回 null。
   *
   * 编辑面用途：保存时归一（ADR-015 §2.3）+ 漂移带按名检测的输入侧。
   */
  static normalizeNamedCall(
    value: unknown,
    parametersSchema?: JsonSchema | null,
  ): { $call: string; kwargs: Record<string, unknown> } | null {
    if (value === null || value === undefined) return null;
    let normalized: string | string[] | Record<string, unknown>;
    try {
      normalized = DecisionRuntime.normalizeOperatorCall(value as string | string[] | Record<string, unknown>);
    } catch {
      return null; // 不可解析（与执行侧 parserError 同源）
    }
    if (normalized !== null && typeof normalized === "object" && !Array.isArray(normalized)) {
      const callSpec = normalized as Record<string, unknown>;
      const fn = String(callSpec["$call"] ?? "");
      if (!fn) return null;
      const envelope = callSpec["kwargs"];
      if (envelope !== null && typeof envelope === "object" && !Array.isArray(envelope)) {
        return { $call: fn, kwargs: { ...(envelope as Record<string, unknown>) } };
      }
      const kwargs: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(callSpec)) {
        if (k !== "$call") kwargs[k] = v;
      }
      return { $call: fn, kwargs };
    }
    if (!Array.isArray(normalized)) return null;
    const fn = String(normalized[0] ?? "");
    if (!fn) return null;
    const positional = normalized.slice(1);
    const props =
      parametersSchema && typeof parametersSchema === "object"
        ? ((parametersSchema as { properties?: Record<string, unknown> }).properties ?? {})
        : {};
    const keys = Object.keys(props);
    const kwargs: Record<string, unknown> = {};
    positional.forEach((v, i) => {
      if (i < keys.length) kwargs[keys[i]!] = v;
    });
    // 未映射的位置值（超声明位或无 schema 可依）原样收进保留键——值不造、键不造
    if (positional.length > keys.length) {
      kwargs.$positional = positional.slice(Math.max(keys.length, 0));
    } else if (keys.length === 0 && positional.length > 0) {
      kwargs.$positional = positional;
    }
    return { $call: fn, kwargs };
  }

  /**
   * 平面 kwargs 歧义检测（ADR-015 双读的唯一行为变化点，编辑面漂移带消费）：
   * 调用对象带 `kwargs: Record` 键时引擎**必按信封解释**（CONTRACT §11）——
   * 若函数同时声明了字面 `kwargs` 参数，作者的平面传参意图即无法表达
   * （0.13 前可成功绑定，0.14 起变 INVALID_PARAM）。检出即提示迁移规范形：
   * `{$call, kwargs: { kwargs: {...} }}`。无 schema 可依时返回 false
   * （无声明参数即无歧义，信封是唯一读法）。
   */
  static detectKwargsEnvelopeAmbiguity(value: unknown, parametersSchema?: JsonSchema | null): boolean {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const callSpec = value as Record<string, unknown>;
    if (!callSpec["$call"]) return false;
    const envelope = callSpec["kwargs"];
    if (envelope === null || typeof envelope !== "object" || Array.isArray(envelope)) return false;
    const props =
      parametersSchema && typeof parametersSchema === "object"
        ? ((parametersSchema as { properties?: Record<string, unknown> }).properties ?? {})
        : {};
    return "kwargs" in props;
  }

  /**
   * `$.key` 根键提取（ADR-015 增补）——实现住 instances/plan.ts（1.5.0 整理重构：
   * 纯模块移动，静态方法保留为公开 API 委托）。
   */
  static extractInstanceRefs(value: unknown, into: Set<string>): void {
    extractInstanceRefs(value, into);
  }

  /**
   * 实例依赖调度（ADR-015 增补：行内顺序求值进函数节点）——实现住 instances/plan.ts
   * （1.5.0 整理重构：纯模块移动，静态方法保留为公开 API 委托）。
   *
   * 依赖边 = 自动提取（`$.key` 根引用）∪ 显式 `dependsOn`（并集，F2 裁定）；
   * 返回分层调度表或节点级结构化错误（DUPLICATE_OUTPUT / CYCLE_DETECTED）；
   * 零边 → 单层全并行（调用方借此走零开销快路径）。
   */
  static buildInstanceSchedule(
    items: ExprAstItem[],
  ):
    | { error: "DUPLICATE_OUTPUT"; keys: string[] }
    | { error: "CYCLE_DETECTED"; keys: string[] }
    | { layers: ExprAstItem[][]; hasEdges: boolean; depsByItem: Record<string, string[]> } {
    return buildInstanceSchedule(items);
  }

  /** 信封窄识别（ADR-016 单源）——实现住 instances/envelope.ts（1.5.0 整理重构：
   * engine 求值层与 register 校验层共用的叶子模块，双轨副本已消灭）。 */
  static asTypedValueEnvelope(v: unknown): TypedValueEnvelope | null {
    return asTypedValueEnvelope(v);
  }

  /**
   * `$.dep` 引用的执行前替换（ADR-015 增补）——实现住 instances/substitute.ts
   * （1.5.0 整理重构：纯模块移动，静态方法保留为公开 API 委托）。
   */
  static substituteInstanceRefs<T>(value: T, resolved: Set<string>): T {
    return substituteInstanceRefs(value, resolved);
  }

  /**
   * 内置 customNode 分发器（L7/ADR-008）：经 this.registry 解析 UDF 工具，实例绑定
   * （多运行时互不串扰）。
   *
   * 公开形态（L7 二选一之一）：宿主 customHandler 可显式委托——
   *   customHandler: async (request) => {
   *     if (isMyProtocolNode(request)) return myDispatch(request);
   *     return runtime.handleCustomNode(request);
   *   }
   * 或对未处理节点返回 undefined 走 decline 回落（构造器自动包装）。
   */
  async handleCustomNode(request: ZenEngineHandlerRequest): Promise<ZenEngineHandlerResponse> {
    const node = request.node;
    const exprAsts = (node.config?.["expr_asts"] ?? []) as ExprAstItem[];
    const inputField = (node.config?.["inputField"] as string | null) ?? null;
    const outputPath = (node.config?.["outputPath"] as string | null) ?? null;
    const passThrough = (node.config?.["passThrough"] as boolean | null) ?? null;
    const meta = (node.config?.[CUSTOM_HANDLER_META] as Record<string, unknown>) ?? {};

    // ExecContext 重建立：ALS 不跨 TSFN 边界，从原生 execution_context 通道恢复
    // （批次 166：fork CustomNodeRequest.execution_context——内核经 evaluate 第三参
    // 穿线至 TSFN；napi getter 惯例 camelCase → JS 属性名 executionContext）
    const rawInput = (request.input ?? {}) as Record<string, unknown>;
    const reqRec = request as unknown as Record<string, unknown>;
    const execCtx = (reqRec["executionContext"] ?? reqRec["execution_context"]) as ExecContext | undefined;

    const context: Record<string, unknown> = {
      node_id: node.id,
      [CUSTOM_HANDLER_META]: meta,
      passThrough,
      inputField,
      outputPath,
    };

    const execute = async (): Promise<ZenEngineHandlerResponse> => {
      // 执行规范 §6.6：UDF 函数粒度轨迹（经 traceData 下发，simulator/verdict 审计共用）
      const traces: UdfTrace[] = [];

      // ADR-015 增补：实例依赖调度——默认并行维持 + 声明依赖才串行
      // （DAG：$.key 自动提取 ∪ dependsOn 逃生门，悬空引用不建边归编辑面漂移带；
      // 输出键重声明与依赖环 = 执行前结构化错误；零边单层 = 原 Promise.all 等价）
      const schedule = DecisionRuntime.buildInstanceSchedule(exprAsts);
      if ("error" in schedule) {
        const issues =
          schedule.error === "CYCLE_DETECTED"
            ? [`dependency cycle among output keys: ${schedule.keys.join(", ")}`]
            : [`duplicate output keys: ${schedule.keys.join(", ")}`];
        return { output: { error: { code: schedule.error, issues } } };
      }

      const results: Record<string, unknown> = {};
      const completedOutputs: Record<string, unknown> = {};
      const failedKeys = new Set<string>();

      for (const [layerIndex, layer] of schedule.layers.entries()) {
        // 依赖实例的求值上下文 = nodeInput ∪ 已完成前驱输出（输出遮蔽同名输入，
        // 对齐表达式节点行内求值语义）；_node_input_ 保持纯 nodeInput
        const evalContext =
          layerIndex === 0 || completedOutputs.size === 0
            ? undefined
            : {
                ...(typeof request.input === "object" && request.input !== null ? request.input : {}),
                ...completedOutputs,
              };
        const settled = await Promise.all(
          layer.map(async (item) => {
            // 失败传播：前驱实例执行错误 → 依赖实例不执行，收 INVALID_DEPENDENCY
            // （级联：传播失败也计入 failedKeys）；失败判定 = 本实例新增轨迹带结构化错误码
            const deps = schedule.depsByItem[item.key] ?? [];
            const failedDeps = deps.filter((d) => failedKeys.has(d));
            if (failedDeps.length > 0) {
              const badOutcome = {
                error: { code: "INVALID_DEPENDENCY", issues: [`dependency failed: ${failedDeps.join(", ")}`] },
              };
              traces.push({
                key: item.key,
                name: "(dependency)",
                micros: 0,
                code: "INVALID_DEPENDENCY",
                outcome: badOutcome,
              });
              failedKeys.add(item.key);
              return { item, outcome: badOutcome as unknown };
            }
            const before = traces.length;
            const resolved = new Set(deps.filter((d) => !failedKeys.has(d)));
            const execItem =
              resolved.size > 0 && evalContext ? DecisionRuntime.substituteInstanceRefs(item, resolved) : item;
            const outcome = await this.executeExpr(execItem, request.input, context, traces, evalContext);
            const failed = traces.slice(before).some((t) => t.key === item.key && typeof t.code === "string");
            if (failed) failedKeys.add(item.key);
            return { item, outcome };
          }),
        );
        for (const { item, outcome } of settled) {
          results[item.key] = outcome;
          completedOutputs[item.key] = outcome;
        }
      }

      // 批次 166：保留键无条件传播已随保留键机制退役（上下文改走原生
      // execution_context 通道）；passThrough 的通用输入拷贝是独立合法行为，保留。
      if (passThrough && typeof request.input === "object" && request.input !== null) {
        const input = request.input as Record<string, unknown>;
        for (const key of Object.keys(input)) {
          if (key !== "$nodes") {
            results[key] = input[key];
          }
        }
      }

      if (outputPath) {
        const tmp = evaluateExpressionSafe(`${outputPath}=_`, { _: results }) as Record<string, unknown> | undefined;
        if (tmp && typeof tmp === "object") {
          Object.assign(results, tmp);
        }
      }

      if (traces.length > 0) {
        const partition = this.partitionOf(execCtx);
        for (const t of traces) {
          this.metrics?.({
            kind: "udf",
            name: t.name,
            partition,
            micros: t.micros,
            code: t.code,
          });
          // 事实流（5.1.0）：每调用一条保真记录，与 metrics 分立（契约见 traceSink 选项注）；
          // nodeId 发射点集中盖戳（覆盖全部 push 点，traceData 形状不变）
          this.traceSink?.({ ...t, nodeId: node.id });
        }
      }
      return traces.length > 0 ? { output: results, traceData: { udf: traces } } : { output: results };
    };

    return execCtx ? runWithExecContext(execCtx, execute) : execute();
  }

  private async executeExpr(
    execExpr: ExprAstItem,
    nodeInput: unknown,
    context: Record<string, unknown>,
    traces: UdfTrace[],
    evalContext?: unknown,
  ): Promise<unknown> {
    let breakerKey: string | null = null;
    try {
      const exprId = execExpr.id;
      const exprAst = execExpr.value;

      // 调用形态判别：对象 = 命名（$call 保留键 + 具名实参，值可为 zen 表达式串或字面量）；
      // 字符串/数组 = 位置（`;;` legacy / 数组默认）
      const isNamedCall = exprAst !== null && typeof exprAst === "object" && !Array.isArray(exprAst);
      let funcName: string;
      let opArgExpressions: string[] = [];
      let namedArgs: Record<string, unknown> | null = null;
      if (isNamedCall) {
        const callSpec = exprAst as Record<string, unknown>;
        funcName = String(callSpec["$call"] ?? "");
        if (!funcName) {
          const badOutcome = { error: { code: "INVALID_PARAM", issues: ['named call requires a string "$call" key'] } };
          traces.push({
            key: execExpr.key,
            name: "(unnamed)",
            micros: 0,
            code: "INVALID_PARAM",
            outcome: badOutcome,
          });
          return badOutcome;
        }
        namedArgs = {};
        // ADR-015 调用规范双读：{$call, kwargs} 嵌套信封（canonical）优先；
        // legacy 平面形态（除 $call 外键即参数）长期兼容。kwargs 键为普通
        // Record 时按信封解释——参数恰好名为 kwargs 的平面调用属歧义形态，
        // 信封胜出（迁移规范形即消除歧义，CONTRACT §11）
        const envelope = callSpec["kwargs"];
        if (envelope !== null && typeof envelope === "object" && !Array.isArray(envelope)) {
          namedArgs = { ...(envelope as Record<string, unknown>) };
        } else {
          for (const [k, v] of Object.entries(callSpec)) {
            if (k !== "$call") namedArgs[k] = v;
          }
        }
      } else {
        const ast = Array.isArray(exprAst) ? exprAst : DecisionRuntime.parseOperatorExpr(exprAst as string);
        funcName = ast[0] as string;
        opArgExpressions = ast.slice(1);
      }

      const inputField = context["inputField"] as string | null;
      const fSchema = this.registry.udfFunctionSchema(funcName);
      if (fSchema) {
        let operatorKwargs: Record<string, unknown>;
        if (namedArgs) {
          // 命名形态：字符串值 = zen 表达式（按 inputField 前缀求值），非字符串 = 字面量；
          // ADR-016 信封（{mode, value} 窄识别）= 模式显式化——literal 原样绑定
          // （绕过 inputField 拼接与求值），expression 求值，reference 按 $.value 路径求值
          const evaluated: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(namedArgs)) {
            const env = DecisionRuntime.asTypedValueEnvelope(v);
            if (env) {
              // literal：原样绑定（绕过 inputField 拼接与求值）；
              // expression/reference 首期同义（OQ1）：与裸字符串同路径求值（inputField 前缀），
              // reference 的路径形态在替换后上下文下等价——schema 校验位预留不实现
              if (env.mode === "literal") {
                evaluated[k] = env.value;
              } else {
                const expr = inputField ? `${inputField}.${env.value as string}` : String(env.value);
                evaluated[k] = evaluateExpressionSafe(expr, evalContext ?? nodeInput);
              }
            } else {
              evaluated[k] =
                typeof v === "string"
                  ? evaluateExpressionSafe(inputField ? `${inputField}.${v}` : v, evalContext ?? nodeInput)
                  : v;
            }
          }
          const bind = this.registry.bindNamedArgs(funcName, evaluated);
          if (bind.issues.length > 0) {
            const invalidParamOutcome = { error: { code: "INVALID_PARAM", issues: bind.issues } };
            traces.push({
              key: execExpr.key,
              name: funcName,
              micros: 0,
              code: "INVALID_PARAM",
              args: evaluated, // bind 失败：给已求值部分（定位坏参数）
              outcome: invalidParamOutcome,
            });
            return invalidParamOutcome;
          }
          operatorKwargs = bind.kwargs;
        } else {
          // $positional 元素信封（ADR-016，OQ5 同批）：literal 原样绑定不走 inputField 拼接
          const args = opArgExpressions.map((raw: string | Record<string, unknown>) => {
            const env = DecisionRuntime.asTypedValueEnvelope(raw);
            if (env?.mode === "literal") return env.value;
            const i = env ? String(env.value) : (raw as string);
            const expr = inputField ? `${inputField}.${i}` : i;
            return evaluateExpressionSafe(expr, evalContext ?? nodeInput);
          });

          // 执行规范 §6.1：位置参数必填项前置校验
          const paramIssues = this.registry.validatePositionalArgs(funcName, args);
          if (paramIssues.length > 0) {
            const invalidParamOutcome = { error: { code: "INVALID_PARAM", issues: paramIssues } };
            traces.push({
              key: execExpr.key,
              name: funcName,
              micros: 0,
              code: "INVALID_PARAM",
              args, // 位置形态：已求值实参数组
              issues: paramIssues,
              outcome: invalidParamOutcome,
            });
            return invalidParamOutcome;
          }

          operatorKwargs = this.registry.funcBindParams(funcName, args);
        }
        const kwargs: Record<string, unknown> = {
          ...operatorKwargs,
          ...context,
          func_id: exprId,
          expr_id: exprId,
          _node_input_: nodeInput,
        };

        // 执行规范 §6.3：per-partition 并发闸（注入 limiter 时生效）；分区经宿主
        // partitionKey 提取器派生（批次 167——引擎零应用域概念）
        const partition = this.partitionOf(getExecContext());
        // Y5：熔断检查（per partition+udfName），打开时 CIRCUIT_OPEN 快速失败
        breakerKey = partition ? `${partition}:${funcName}` : funcName;
        if (this.breaker && !this.breaker.allow(breakerKey)) {
          const openOutcome = { error: { code: "CIRCUIT_OPEN", message: `circuit open for ${breakerKey}` } };
          this.metrics?.({ kind: "circuit", key: breakerKey, allowed: false });
          traces.push({
            key: execExpr.key,
            name: funcName,
            micros: 0,
            code: "CIRCUIT_OPEN",
            args: operatorKwargs,
            outcome: openOutcome,
          });
          return openOutcome;
        }
        let release: (() => void) | null = null;
        if (this.limiter && partition) {
          const waitStart = process.hrtime.bigint();
          release = await this.limiter.acquire(partition);
          this.metrics?.({
            kind: "limiter",
            key: partition,
            waitMicros: Number(process.hrtime.bigint() - waitStart) / 1000,
          });
        }
        let result: unknown;
        const startedAt = process.hrtime.bigint();
        // 执行规范 §6.2：kwargs.timeout 约定（毫秒）——运行时级超时兜底，超时返回结构化错误；
        // 同时经 ToolContext.signal 向 fn 传播取消（重 I/O 函数应把 signal 传给底层客户端）
        const timeoutMs = typeof kwargs.timeout === "number" && kwargs.timeout > 0 ? kwargs.timeout : null;
        const execCtx = getExecContext();
        const callController = new AbortController();
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const call = this.registry.call(funcName, kwargs, {
            name: funcName,
            // 批次 167：应用域身份（tenantId/userId/requestId）住 meta 数据面，
            // ToolContext 原样透传——工具按约定键自读
            meta: execCtx?.meta,
            signal: callController.signal,
            deadlineAt: timeoutMs ? Date.now() + timeoutMs : null,
          });
          result = timeoutMs
            ? await Promise.race([
                call,
                new Promise((_resolve, reject) => {
                  timeoutTimer = setTimeout(() => {
                    callController.abort();
                    reject(new Error("udf timeout after " + timeoutMs + "ms"));
                  }, timeoutMs);
                }),
              ])
            : await call;
          this.breaker?.recordSuccess(breakerKey);
        } catch (timeoutError) {
          this.breaker?.recordFailure(breakerKey);
          const message = timeoutError instanceof Error ? timeoutError.message : String(timeoutError);
          if (message.includes("udf timeout")) {
            const timeoutOutcome = { error: { code: "UDF_TIMEOUT", message } };
            traces.push({
              key: execExpr.key,
              name: funcName,
              micros: 0,
              code: "UDF_TIMEOUT",
              args: operatorKwargs,
              outcome: timeoutOutcome,
            });
            return timeoutOutcome;
          }
          throw timeoutError;
        } finally {
          if (timeoutTimer !== undefined) {
            clearTimeout(timeoutTimer);
          }
          release?.();
        }
        const micros = Number(process.hrtime.bigint() - startedAt) / 1000;

        // 执行规范 §6.5：返回值契约（缺省 warn——只记账不改行为；enforce 换成结构化错误）
        if (this.resultValidation !== "off") {
          const resultIssues = this.registry.validateResult(funcName, result);
          if (resultIssues.length > 0) {
            traces.push({
              key: execExpr.key,
              name: funcName,
              micros,
              code: "INVALID_RESULT",
              args: operatorKwargs,
              issues: resultIssues,
              outcome: result,
            });
            if (this.resultValidation === "enforce") {
              const invalidOutcome = { error: { code: "INVALID_RESULT", issues: resultIssues } };
              return invalidOutcome;
            }
          }
        }

        traces.push({
          key: execExpr.key,
          name: funcName,
          micros,
          args: operatorKwargs,
          outcome: result,
        });
        return result;
      } else {
        if (funcName) {
          const notFoundOutcome = { error: `udf ${funcName} not found` };
          traces.push({
            key: execExpr.key,
            name: funcName,
            micros: 0,
            code: "UDF_NOT_FOUND",
            outcome: notFoundOutcome,
          });
          return notFoundOutcome;
        }
        const emptyOutcome = { error: "empty udf name not allowed" };
        traces.push({ key: execExpr.key, name: "", micros: 0, code: "UDF_NOT_FOUND", outcome: emptyOutcome });
        return emptyOutcome;
      }
    } catch (error) {
      // UDF 抛错不下发为 null(否则 simulator 无痕吞错)：以结构化错误对象出现在 trace/输出中
      if (breakerKey) this.breaker?.recordFailure(breakerKey);
      const errorOutcome = { error: this.sanitizer(error instanceof Error ? error.message : String(error)) };
      traces.push({ key: execExpr.key, name: "", micros: 0, code: "UDF_ERROR", outcome: errorOutcome });
      return errorOutcome;
    }
  }

  udfFunctionSchemaTools(): unknown[] {
    return this.registry.udfFunctionSchemaTools();
  }
}

export { DecisionRuntime };
