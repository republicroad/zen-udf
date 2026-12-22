# 设计方案：decideNode 框架原生算子——嵌套规则实例寻址加载（模式 B 落地）

- 日期：2026-12-22
- 状态：**planned**（设计稿，未实施——排期待用户明示）
- 关联：`verdict/docs/drafts/upstream-zen-udf-8.0-design.md` §10（评审记录：业界
  模式谱系 + 修法①裁定）；`docs/design/zen-udf-exec-context-meta.md`（内核
  executionContext 通道）；D3 实证链（2026-12-22 四探针：函数形态无键级缓存/
  无编译缓存——子图每请求全量 parse+compile）；`engine-cache-semantics.test.ts`
  （引擎缓存语义哨兵）
- 版本建议：**7.2.0**（additive minor：1 新方法 + 2 新 ZdfError 码 + ExecContext
  内部字段；无签名变更）——与 8.0-design 的 7.1.0 批（B1-B4+B6）独立排期

## 1 · 背景与问题

**D3 实证链**（2026-12-22 四探针钉死）：内核原生 decideNode 解析子决策 = 内核
TSFN 回调桥（函数形态）→ 宿主 loader → graphAddons → Buffer → **每请求全量
parse + compile**（引擎函数形态无键级缓存/无编译缓存，cold≈warm 实证；static
对象形态的原生缓存不适用于函数形态）。业界对照（8.0-design §10.7）：模式 B
（部署快照 + 版本钉扎，Zeebe/DMN/OPA 主流）是嵌套规则的正解——寻址 = 编译产物
注册表的 O(1) 查找，parse/compile 永不出现在请求路径。

**架构事实**：模式 B 的注册表 zen-udf 已经有了——L1 决策缓存
（partition:key@rev → 编译实例，含 rev 版本轴/LRU/分区隔离/content-hash 短路
通道）。缺口唯一：内核 decideNode 绕过 L1。

**本设计**：框架原生**嵌套求值算子**——把模式 B 从 L1 现有能力直接接出来：
子决策引用注册为普通 customNode 工具，run 内查 L1 → 嵌套 `evaluateAsync`。
零 fork；子图求值全额继承框架治理面（L1 分区/traceSink/ZdfError/幂等键）。

## 2 · API 设计

```ts
// DecisionRuntime 实例方法（实例绑定——多实例安全，闭包捕获 this，
// 规避 pack 定义先于 runtime 构建的循环依赖）
export interface SubDecisionRegistration {
  /** 图表达式调用名（宿主命名，过 namespace 治理——host 自选 namespace） */
  name: string;
  namespace?: string;
  /** 子决策注册键（L1 寻址） */
  key: string;
  /** 版本钉扎：缺省 = 浮动 latest。**审计上下文 MUST 显式钉扎**（Zeebe/DMN
   *  惯例——浮动引用 = 决策不可复现）；浮动为显式选择非缺省 */
  rev?: string;
}

declare function registerSubDecision(reg: SubDecisionRegistration): void;

// 图侧调用（表达式形态）：
// { "$call": "<name>", "kwargs": { "input": { ...父图数据映射... } } }
// 返回 = 子决策 EvaluateResponse.result 对象，落在表达式 key 上供下游读取
```

设计要点：

| # | 决策 | 理由 |
| --- | --- | --- |
| 1 | **实例绑定工厂**（runtime 方法，非独立 tool() 工厂） | 工具 run 需调 `this.evaluateAsync`；pack 定义先于 runtime 构建存在循环依赖——实例方法后注册进自有 registry，闭包捕获 this，天然多实例安全 |
| 2 | **寻址 = 部署期静态**（key/rev 注册期钉死，kwargs 不给 key） | 模式 B 立法：嵌套引用是部署期关系；动态寻址 = 图数据可寻址任意决策（执行面扩张），不做 |
| 3 | **input 映射由图表达式承担**（kwargs.input 直传子求值） | 不做映射 DSL——内核 decideNode 的 inputMapping 能力由表达式等价表达；zen-rule 意图三已裁定图属性承载归表达式/上下文 |
| 4 | **返回 `r.result`（子结论对象）** | 下游表达式按 key 取字段；父 result 形态由图作者组织 |

## 3 · 运行时语义

### 3.1 求值路径（双路径，均入 L1）

```
operator run → this.evaluateAsync(subKey, input, undefined, rev)
  ├─ L1 命中（子决策已 createDecisionWithCacheKey 注册）→ 零 parse/compile   ← 主路径
  └─ L1 未命中 → loader(subKey) → createDecision → **L1.set**              ← 回退路径
       → 后续嵌套调用命中 L1（未注册子决策也只 parse/compile 一次）
```

回退路径的存在使算子对"子决策未显式注册"也安全——首次嵌套调用即完成编译缓存，
不需要宿主预注册所有子决策。

### 3.2 租户/幂等键透传（自动，零接线）

嵌套 `evaluateAsync` 发生在父 customNode 的 handleCustomNode ALS 上下文内：
`getExecContext()` 看到父 ctx（ALS 在 JS 异步链内存活）→ `meta.tenantId`/
`meta.requestId` 原样继承；内核第三参穿线使**子图 customNode 的 UDF** 经
`request.executionContext` 同样可达（批次 166 通道，loader-modes.test 已钉）。
对比内核 decideNode：上下文可达性依赖内核 NodeContextBase 穿线且无 L1——算子
形态在治理面上是严格超集。

### 3.3 环检测与深度帽（evalToken 内部通道）

**问题**：A→B→A 无限递归；ALS 不跨 TSFN，纯 ALS 载体不可行。**载体** =
ExecContext 引擎内部 opaque 通道（2.x journalId 先例同判：引擎管线字段非应用
语义，6.x 纯数据面立法移除的是应用语义字段）：

```
顶层 evaluateAsync 入口：ctx 无 evalToken → 铸造 token=randomUUID()
  → ALS 重建 { ...execCtx, evalToken }（内核第三参同步穿线——TSFN 克隆保真，
    字符串值同 journalId/memoId 先例）
  → module-level evalStacks: Map<token, string[]> 建 $\emptyset$
operator run → 嵌套 evaluateAsync：
  ctx.evalToken 存在 → stack = evalStacks.get(token)
    ├─ cacheKey 已在栈内 → ZdfError("SUB_DECISION_CYCLE", 链路 join("→"), key)
    ├─ stack.length ≥ 上限（runtime 选项 subDecisionMaxDepth，缺省 8）
    │   → ZdfError("SUB_DECISION_DEPTH_EXCEEDED")
    └─ push(cacheKey) → 求值 → finally pop
顶层 evaluateAsync finally → evalStacks.delete(token)
```

业界对齐：DMN/OPA 对环是**构建期拒绝**（DRG 必须无环/Rego 禁递归）——本设计
运行时检测为主，**发布期静态环校验归宿主**（verdict graph-validate 走 $call
引用边——框架不解析图表达式，诚实分层）。深度帽为 belt-and-braces。

### 3.4 并发闸/熔断（准入单元裁定）

嵌套求值 = **同一逻辑请求**（Zeebe 子流程同款：子流程不重新准入）：

- **并发闸**：evalToken 存在 → 跳过 limiter 准入（父已准入——容量 1 的闸在
  嵌套下必然自锁死，必须绕行）；breaker **保持**（故障隔离语义不变）
- 结果：嵌套求值的 UDF 调用照常过 executeExpr 的 breaker 记账

### 3.5 观测与幂等继承

- **traceSink**（5.1.0）：子求值的 UDF 调用走自己的 handleCustomNode → 事件
  直达宿主 sink ✓（runtime 级 sink 与嵌套无关）；父 result.trace 不并子图
  trace（traceData 并集是 D4 议题，不阻塞本批）
- **幂等**：子图 act 类工具读 `meta.requestId`——父请求同键 ✓（ALS+通道继承）
- **L1 指标**：嵌套命中/构建计入既有 metricsSink 快照，无新增面

## 4 · 与内核 decideNode 的关系

**共存，不替代**。选择指引（写入 README/CONTRACT）：

| 场景 | 用哪个 |
| --- | --- |
| 子图含 customNode（UDF/状态节点）——风控常态 | **算子**（治理面超集：L1 缓存/分区/traceSink/环检测/钉扎） |
| 子图纯 native 节点（DT/expression）且无治理诉求 | 内核 decideNode 可用（每请求重编译代价自担） |

B5 盘点若裁定内核 decideNode 下沉注册表（修法③），本算子的 L1 直取路径与其
合并——本设计是其前置而非竞争。

## 5 · 测试设计（转正 `sub-decision.test.ts`）

| # | 钉 | 断言要点 |
| --- | --- | --- |
| 1 | 端到端 | 父图 customNode 调算子 → 子图 customNode probe 输出可达父 result |
| 2 | L1 零重编译 | 注册路径：loader 调用数 = 0（getDecisionEntry 可查子条目）；loader 路径：首次 1 次、二次 0 次 |
| 3 | ALS 透传 | 子图 UDF 内 `meta.tenantId` = 父值；`meta.requestId` 同键 |
| 4 | 环检测 | A→B→A → rejects SUB_DECISION_CYCLE 且消息含链路 |
| 5 | 深度帽 | 链长 > cap → SUB_DECISION_DEPTH_EXCEEDED |
| 6 | rev 钉扎 | rev:"v2" 求值命中 v2 条目；浮动 latest 行为不回归 |
| 7 | limiter 绕行 | capacity=1 + 嵌套 → 不自锁（超时守护断言完成） |
| 8 | traceSink | 子求值 UDF 事件到达宿主 sink |
| 9 | 回归 | 无子引用图零影响（既有 1027+ 全绿） |

## 6 · 非目标

- **内核 decideNode 不动**（共存，§4 指引；退役归 B5）
- **动态寻址不做**（kwargs key/rev）——部署期关系立法（§2 要点 2）
- **跨 registry/跨实例引用不做**——实例绑定（§2 要点 1）
- **input 映射 DSL 不做**——图表达式承担（§2 要点 3）
- **父 trace 并集不做**——D4 议题
- **发布期静态环校验不做**——宿主 graph-validate 职责（§3.3 分层）

## 7 · 版本与排期

- **7.2.0** additive minor：`registerSubDecision` 新方法 + ZdfError 目录 5→7 码
  （SUB_DECISION_CYCLE / SUB_DECISION_DEPTH_EXCEEDED）+ ExecContext `evalToken?`
  内部字段（journalId 先例体例）+ README/CONTRACT 嵌套求值节
- 前置：无（7.0.1 已上产；与 7.1.0 批 B1-B4 无耦合，可并行或随后）
- 估算：1 天内（runtime 方法 + evalToken 通道 + limiter 绕行点 + 九钉）
- 关联后续：B5 盘点（修法③下沉评估）独立排期；本算子为其前置

## 8 · 实施规划（零内核改动论证 + 风险门，2026-12-22）

### 8.1 零 zen-engine 源码改动论证（问答立法）

**修法① 不需要改 zen-engine 源码**——逐组件落点核验：

| 组件 | 落点 | 内核参与 |
| --- | --- | --- |
| 嵌套求值算子 | zen-udf `registerSubDecision` → 普通 customNode 工具 | 无——不用内核 decideNode 机制 |
| L1 复用 | zen-udf L1（既有） | 无 |
| evalToken 通道 | ALS 铸造/重建 + 内核第三参 `executionContext` 穿线 | **2.1.10 已实装能力**（批次 166），非新增 fork 需求 |
| limiter 绕行 / breaker 保持 | zen-udf JS 侧 | 无 |
| 环/深度判定 | zen-udf module-level `evalStacks` | 无 |

内核角色 = 求值基座：嵌套 `evaluateAsync` 对内核而言就是一次**普通并发求值**
（单实例并发求值为内核常态用法——evaluateBatch/并发 evaluateAsync 同源）。
需要 fork 的场景只有：修法③（内核 decideNode 接注册表）、static 形态缓存
增强（分区/rev 感知）、内核原生函数 loader 编译缓存——均不在本批，归 B5。

### 8.2 唯一实证风险门（S0 spike 先行——先钉后改）

**R-TSFN 重入**：算子 run 在 handleCustomNode（TSFN 回调）内 `await
runtime.evaluateAsync(...)` → 内核二次求值 → 子图 customNode **再入 TSFN**。
预期安全（异步内核，嵌套 = 并发求值的特例），但**本仓未实证过嵌套重入**——
死锁/异常风险不可静态排除。

**裁定：S0 spike 前置为实施第一动作**（临时探针：handler 内嵌套求值含
customNode 的子图）——绿 = 门过，进入 S1-S5；红（死锁/InvalidArg）= 降级
修法②（桥内 content-hash 缓存止血）+ 立项 fork 评估。风险门成本 = 一条测试。

### 8.3 实施步骤（S0 风险门前置版）

| 步 | 内容 | 量级 | 出口 |
| --- | --- | --- | --- |
| S0 | 重入 spike（临时探针，结论入本节） | 30min | 绿 = 门过；红 = 降级决策 |
| S1 | errors.ts 两码 | 5min | typecheck |
| S2 | evalToken 通道（exec-context.ts 字段 + evaluateAsync 三态包装 + evalStacks；ALS 重建 spread 保留宿主字段） | 1h | 嵌套 ctx.evalToken 可达断言 |
| S3 | limiter 绕行（先写钉 7 红测试：limit 1 + 嵌套超时守护） | 30min | 红转绿 |
| S4 | registerSubDecision + subDecisionMaxDepth 选项 | 30min | schema/治理校验过 |
| S5 | 九钉转正 sub-decision.test.ts + README/CONTRACT 嵌套节 | 2h | 全量绿 |
| S6 | 7.2.0 发版（commit→tag→npm 确认，**待用户明示**） | — | npm 实证 |

### 8.4 风险登记册

| # | 风险 | 处置 |
| --- | --- | --- |
| R1 | TSFN 重入死锁/异常 | S0 spike 风险门（8.2） |
| R2 | evalToken ALS 重建丢宿主字段（分区丢失） | S2 坑位：`{...ctx, evalToken}` spread 保留 + 嵌套内 partition 断言 |
| R3 | limiter 准入点定位偏差 | S3 先 grep `this.limiter` 全点位再改 |
| R4 | 嵌套 OTel 根 span 噪声（span 上下文不跨 TSFN） | S5 附带：evalToken 存在跳过 withOtelSpan（traceSink 不受影响） |
| R5 | 子求值独立超时（父 deadline 不继承） | v1 文档化；宿主如需继承走 operator 传剩余时间，二期 |
| R6 | 桥路径与算子路径并存（宿主混用内核 decideNode） | 文档指引（§4）；不做强制 |
