# @republicroad/zen-udf

zen-engine 的 customNode UDF 核心运行时：**多函数实例执行规范 + UdfPack 注册表 + L1 决策缓存 + 分区端口 + 纯数据面上下文**。

**立法一（决策缓存核心增值）**：决策缓存是 zen-udf 的核心增值——zen-engine 函数形态 loader 无引擎级决策缓存（缓存责任在宿主），编译一次·高频求值复用编译实例正是本框架的存在理由之一。双列取面：`getDecisionEntry(key, rev)` 一行同返 decision 编译实例 + content 原料 JSON（宿主 loader 重建/审计/下发场景；`getDecisionCache` 只给编译实例无 `.content` 列，`getContentCache` 只给原料）。

**定位（三包架构，批次 168）**：zen-udf 是**与语义无关的自定义节点执行时上下文参数传递机制**——ExecContext 经原生 execution_context 通道送达每个自定义节点 handler，效果同词法作用域：宿主在调用边界构造上下文，节点内工具随处可读，图表达式不可见。应用域概念（多租户身份等）住 meta 数据面由宿主自维护；引擎机制隔离键经 partitionKey 提取器端口由宿主声明。工具集分层：[@republicroad/zen-udf-contrib](https://www.npmjs.com/package/@republicroad/zen-udf-contrib)（开源无状态参考域）+ zen-udf-ee（企业级有状态节点：haproxy/数据状态/数据库类）。

2.0.0 起参考域迁至 [@republicroad/zen-udf-contrib](https://www.npmjs.com/package/@republicroad/zen-udf-contrib)，本包为纯核心（机制与端口）。

基于 [@republicroad/zen-engine](https://www.npmjs.com/package/@republicroad/zen-engine)（zen 引擎分支，带 **execution context**——请求级上下文送达每个自定义节点 handler，对图表达式不可见），补齐其在服务端执行自定义节点的完整能力。

## 配套与路线

- 引擎：[@republicroad/zen-engine](https://www.npmjs.com/package/@republicroad/zen-engine)——zen 引擎分支（MIT），**execution context**：`evaluate` 的第三可选参把请求级上下文送达每个 customNode handler，对图表达式、结果与 trace 完全不可见（capability 边界），与本包的 `ExecContext` 穿线配套
- **Python 版 zen-udf 规划中**（同语义、PyO3 绑定形态）

## 快速上手

```ts
import { DecisionRuntime, createUdfRuntime, runWithExecContext } from '@republicroad/zen-udf';
import type { UdfPack } from '@republicroad/zen-udf';

const fraudPack: UdfPack = {
  namespace: 'fraud',
  tools: [
    {
      name: 'device_fingerprint_query',
      parametersSchema: { properties: { deviceId: { type: 'string' } }, required: ['deviceId'], type: 'object' },
      returnsSchema: { type: 'object', properties: {} },
      fn: async (kwargs) => queryBackend(kwargs.deviceId as string),
    },
  ],
};

// 应用域身份住 meta 数据面；分区隔离键经 partitionKey 提取器（宿主映射）
const runtime = new DecisionRuntime({
  registry: createUdfRuntime({ packs: [fraudPack] }),
  partitionKey: (ctx) => (typeof ctx.meta?.tenantId === 'string' ? ctx.meta.tenantId : undefined),
  resultValidation: 'warn', // 返回值契约：off | warn(缺省) | enforce
  metricsSink: (snapshot) => stats.gauge('zen_udf_cache_size', snapshot.size),
});

await runWithExecContext({ meta: { tenantId: 't-1', userId: 'u-1' } }, async () => {
  runtime.upsertDecisionWithCacheKey('fraud-model', graphJson, 'v3'); // 幂等注册（7.1.0 主形态）
  const result = await runtime.evaluateAsync('fraud-model', { deviceId: 'dev-9' }, undefined, 'v3');
});
```

## 决策缓存写意图（7.1.0）

注册主形态 = **upsert**（缺省 create-or-replace，幂等）：

- `upsertDecisionWithCacheKey(key, content, rev?, opts?)`——`opts.ifNotExists`（create-only，防覆盖）/
  `opts.ifExists`（update-only，防孤儿）为 Redis SET NX/XX 同款意图旗标（互斥）；**旗标优先于短路**
- **content-hash 短路**：同 (key, rev) 且 content 未变（键序归一化比对）→ 返回缓存编译实例零重建
  （"仅规则修改时才重新反序列化"——实例级缓存的核心纪律；短路可在 metricsSink 的 builds 零增长上观测）
- `createDecisionWithCacheKey` / `updateDecisionWithCacheKey` **已于 8.0.0 删除**——迁移 = 旗标形态（`{ ifNotExists: true }` / `{ ifExists: true }`）
- 错误全量 `ZdfError`（8 码目录：SUB_DECISION_NOT_REGISTERED / DECISION_NOT_FOUND / ALREADY_EXISTS /
  NOT_EXISTS / INVALID_PARAM / NAME_CONFLICT / NOT_REGISTERED / MISSING_PARTITION——instanceof 分支处置）
- loader 契约类型 `SubDecisionLoader`（函数形态显式化；返 null/undefined = 子决策未注册）

## 理想态 API（tool()/pack()/createUdfRuntime）

> ADR-011 理想态：TypeBox schema-as-type（一份构造 = JSON Schema 契约 + 编译期类型）
> + 组合根 + examples 即 conformance。

```ts
import { createUdfRuntime, pack, tool } from '@republicroad/zen-udf';
import { Type } from '@sinclair/typebox';

const scoreTool = tool({
  namespace: 'credit',
  name: 'score',
  description: '信用评分',
  input: Type.Object({ income: Type.Number({ description: '月收入' }) }),
  output: Type.Object({ score: Type.Number() }),
  examples: [{ input: { income: 8000 }, output: { score: 640 } }], // conformance 即声明
  run: (input) => ({ score: input.income / 10 }),  // input 类型自动推导
});

const runtime = createUdfRuntime({
  packs: [pack({ id: 'credit', meta: { origin: 'industry', version: '1.0.0' }, tools: [scoreTool] })],
});

const result = await runtime.call('credit.score', { income: 8000 });
```

## 端口（机制在本仓，策略在宿主）

| 端口                 | 用途                      | 参考实现 / 生产实现                                            |
| -------------------- | ------------------------- | -------------------------------------------------------------- |
| `ConcurrencyLimiter` | per-tenant 并发闸         | `InMemoryConcurrencyLimiter`（FIFO）/ `NoopConcurrencyLimiter` |
| `CircuitBreaker`     | 熔断（连败打开→半开探测） | `InMemoryCircuitBreaker` / `NoopCircuitBreaker`                |

## 多租户要点

- `ExecContext { meta }`：纯数据面——租户身份等约定键住 meta（宿主自维护）；分区隔离经 runtime 的 partitionKey 提取器（宿主从 meta 派生，可选 requirePartition 门）
- 注册是 deploy-time 静态行为；租户差异经 meta + 端口解析
- 编译产物租户无关（同分区同模型共享缓存），数据面分区相关
- **依赖收敛**：zen-udf 必须单实例——依赖树多副本会导致 `globalUdfRegistry` 注册面分裂（加载期哨兵 warn 带**双版本对**直指根因；`ZDF_STRICT_SINGLETON=1` 时 CI 硬失败 throw；宿主 overrides/lock 收敛）

## 宿主集成实例

生产宿主（verdict）的分区决策缓存 / loader 闭包 / ExecContext 传递实景——外链由宿主方提供（获客面，待补）。

## 设计文档

- [ExecContext 宿主元数据通道（meta bag）](../../docs/design/zen-udf-exec-context-meta.md)
- [批次 166 · passThrough 衰减排查方案](../../docs/design/zen-udf-batch166-passthrough-attenuation.md)
- [decideNode 框架原生算子设计稿（planned）](../../docs/design/zen-udf-decidenode-operator.md)
- [`$` 解析机制与作用域边界](../../docs/dollar-scope-decision.md)
- [宿主函数指南](../../docs/host-functions-guide.md)
- [包内命名规范](../../docs/naming.md)

## License

MIT

## 测试

```bash
bun run test   # 1000+ tests（vitest），Bun 工具链（zen-engine 原生绑定）
```
