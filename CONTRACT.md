# zen-udf Tool Contract Specification（工具契约规范）

- 版本：**1.0.0**（随 zen-udf 1.0.0 冻结；本规范的变更遵循 §8 演进规则；契约版本号独立于 zen-udf 包版本）
- 状态：基石规范——zen-udf 各语言实现（当前 TypeScript 参考实现 + 未来移植版）的
  统一约束；多语言移植的验收 = 通过 §7 conformance 全量 fixtures
- 语言：本规范语言中立；规范性（normative）部分以 MUST/SHOULD/MAY 表述（RFC 2119 语义）
- 出处：ADR-009（生态分层/namespace 立法；语义三元 6.0.0 移除）、ADR-011（参数声明统一/defineTool）、
  执行规范 §6（U7）、861 例回归语料与 A3 端点实测教训

## 1. 定位与范围

**zen-udf 定位（批次 168 三包架构立法）**：zen-udf 是**与语义无关的自定义节点执行时
上下文参数传递机制**——效果同词法作用域 / Python `globals()`/`locals()`：宿主在调用
边界构造 ExecContext，节点内工具随处可读，图表达式不可见（CONTRACT §5.5）。
工具集分层：zen-udf-contrib（开源无状态参考域）/ zen-udf-ee（企业级有状态节点：
haproxy/数据状态/数据库类）——本契约约束 zen-udf 核心与其上的工具声明面。

本规范约束 zen-udf 生态中**自定义函数工具**的：声明契约（§3）、组织与注册（§4）、
执行语义（§5）。不约束：表达式语言语义（见 zen-expression 及其回归语料）、执行策略
的**实现**（超时/并发/出网控制属端口注入，见 §6）、宿主的租户与权限模型。

一个语言实现（reference implementation 或移植版）要自称「zen-udf 兼容」，MUST 通过
§7 的 conformance fixtures 全集。

## 2. 术语

- **Tool（工具）**：最小可注册单元 = 声明契约（§3）+ 处理器（handler）；
- **Pack（包）**：工具的命名集合 + 包元数据，可序列化为语言中立 JSON；
- **Registry（注册表）**：运行时持有已注册工具的容器，提供 §5 三动作；
- **规范表示（canonical representation）**：注册后运行时内部持有的唯一表示——
  JSON Schema 形态的 input/output 契约 + 弃用标记与元数据字段。任何声明形态
  （§3.3 的便利形态）MUST 在注册期归一化为规范表示；运行时读点 MUST 只消费规范表示。

## 3. 工具声明契约

### 3.1 身份

| 字段          | 类型    | 约束                                                                                                                                                  |
| ------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `namespace`   | string  | 非空；MUST NOT 使用保留前缀（`zen`/`core`/`reference`/`builtin` 的精确名或点分前缀，ADR-009 立法）；行业/宿主包 MUST 带 `{pack-id}.{domain}` 形态前缀 |
| `name`        | string  | namespace 内唯一；跨 namespace 重复 → 注册失败，除非该工具显式 `overwrite`                                                                            |
| `title`       | string? | 目录显示名（缺省用 name）                                                                                                                             |
| `description` | string  | 第一行为摘要（目录卡/补全悬浮用）                                                                                                                     |

### 3.2 治理字段

> **6.0.0 移除（2026-12-05，宿主裁定）**：`semantics`（query/observe/act）与 `idempotent` 声明字段
> 整体移除。该三元自 1.0 起没有确定的语义动作——引擎不据它分支（回放按名钉值、影子评估 4.0.0 已
> 退役），只在 trace/目录里盖戳；宿主认定它让规则图的语义变得混乱复杂。6.0.0 注册时忽略 pack 里
> 残留的这两个字段（不报错）。「是否有状态（不可回溯）」这一属性未来另行设计，不沿用本三元。

| 字段         | 类型                                                                                    | 约束                                                                                                                                                 |
| ------------ | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deprecated` | `{since?, note}?`                                                                       | 弃用标记：目录/补全/校验告警 MUST 透传                                                                                                               |
| `meta`       | `{origin: reference\|extension\|industry, version: string, license?: oss\|proprietary}` | pack 级元数据（ADR-009 最小集纪律：字段一旦发布即兼容面，只减不增需重大版本）                                                                        |

### 3.3 参数与返回值契约

- `input`：**JSON Schema 对象**（`type: 'object'` + `properties` + `required`）——
  唯一契约来源；位置参数序 = `properties` 键序（实现 MUST 保持键序稳定）；
- `output`：JSON Schema 对象，返回值契约（校验语义见 §5.4）；
- **required 语义**：`required` 数组中的属性为必填；`required` 数组是必填性的
  **唯一权威**（无 default 不隐含必填——对齐 JSON Schema 标准语义；有损派生是历史
  缺陷，见 ADR-011 评审注记）；实现 MUST NOT 丢失 required 信息；
- **便利声明形态**（MAY 提供，语言本地）：扁平 `parameters: {名: {type, description,
default}}` 等。任何便利形态 MUST 在注册期归一化为 input JSON Schema：
  扁平无 default = 必填（进 `required`）；键序保留；`required` 数组显式给出时以
  schema 为准。**声明形态可自由并存，内部规范表示唯一**。

### 3.4 处理器与执行上下文

- 处理器签名（语义形态）：`run(input, ctx) -> output | Promise<output>`；
  `input` 为 §3.3 input schema 校验后的值；`ctx` 为执行上下文（tenant 标识、超时
  信号、日志等），由运行时注入——**执行策略不进处理器签名、不进声明契约**（§6）；
- 处理器 MUST 纯依赖 `input` 与 `ctx`；带副作用的处理器（写状态/外部效果）的幂等与重试
  纪律由宿主自行约定，不在声明契约内（6.0.0：原按 `semantics`/`idempotent` 表述的条款移除）。

### 3.5 examples（conformance 即声明）

工具声明 MAY 携带 `examples: [{input, output}]`（合法 JSON 值，非 JSON5）。每个
example 生成三条 conformance 断言（§7）：input 经 §5.2 校验通过、§5.3 绑定逐字段
等于 input、§5.4 调用结果等于 output。**examples 是跨语言 conformance 的首选来源**；
无 examples 的工具不参与自动 conformance（仍受 §5 语义约束）。

## 4. Pack 组织与注册

- Pack = `{ id, namespace 根, meta, tools[] }`，MUST 可序列化为语言中立 JSON
  （多语言移植的交换形态；处理器以引用/注册函数形式随语言落地）；
- 注册语义（deploy 期，fail fast）：
  - 形状校验失败 → 整体失败；
  - namespace 保留前缀违例 → 失败；
  - pack namespace 重复 → 失败；
  - 跨 pack 工具名重复 → 失败并**列出已注册来源 namespace**，除非工具显式
    `overwrite`（后注册者覆盖）；
- 注册入口唯一（语言实现 MAY 保留旧入口为兼容桥，MUST 打弃用告警）。

## 5. 执行语义

运行时对每个工具 MUST 提供三动作，语义如下（错误码为 normative）：

### 5.1 位置参数序

`parametersOrder(schema)` = input schema `properties` 的键序。位置调用约定按此序。

### 5.2 validate(input | positional args) → 错误清单

- 缺必填属性（对象式调用）或缺必填位置参数（位置式调用）→ `INVALID_PARAM` 错误，
  **MUST 列出参数名与位置**；
- 显式 `overwrite` 的 schema 子树（复杂类型：嵌套/anyOf/$ref/联合 type）不参与
  位置绑定与类型矫正，MUST 在校验结果中标注「无位置绑定」；
- 任何缺失/类型错误 MUST 结构化返回——**禁止静默填充**（空串/零值/undefined 回退
  均为规范违例）。

### 5.3 bind(input | positional args) → kwargs

- 必填缺失且无 default → 错误（与 validate 同源）；
- 有 default → 回退 default；
- 类型矫正按属性声明的简单 `type`（string/number/boolean）；复杂类型原样透传；
- **MUST NOT 用空值/空串补位必填**。

### 5.4 call(input, ctx) → output | 结构化错误

- 流程：validate → bind → 处理器 → （可选）output 契约校验；
- 错误码（normative）：

| 错误码               | 语义                                                                   |
| -------------------- | ---------------------------------------------------------------------- |
| `INVALID_PARAM`      | 参数缺失/类型违例（§5.2，列参数名与位置）                              |
| `UDF_TIMEOUT`        | 超时端口触发                                                           |
| `INVALID_RESULT`     | 返回值契约违例（output schema 断言；运行时档位可配 warn/enforce）      |
| `UDF_LIMITED`        | 并发闸拒绝                                                             |
| `UDF_ERROR`          | 处理器自身错误（原始错误经脱敏）                                       |
| `CYCLE_DETECTED`     | 实例依赖环（§11.5，执行前结构化错误，列环上输出键）                    |
| `DUPLICATE_OUTPUT`   | 输出键重声明（§11.5，行内变量重声明）                                  |
| `INVALID_DEPENDENCY` | 依赖前驱实例失败，本实例不执行（级联传播）                             |

- **脱敏**：错误信息 MUST 经脱敏管道（路径/凭证类值替换为占位）后暴露。

### 5.5 执行上下文通道（ExecContext，4.0.0 纯数据面立法）

zen-udf 是**与语义无关的自定义节点执行时上下文参数传递机制**——效果同词法作用域 /
Python `globals()`/`locals()`：宿主在调用边界构造，节点内工具随处可读，图表达式不可见。

**ExecContext = 纯数据面**（4.0.0）：唯一字段 `meta`（宿主元数据开放通道，OTel
baggage 同款）——引擎自身零语义字段、零解读。约定键示例（宿主自定义，非引擎契约）：

| 约定键 | 语义 |
| --- | --- |
| `tenantId` | 多租户命名空间隔离（分区隔离键经 partitionKey 提取器由宿主从 meta 派生） |
| `userId` / `requestId` | 执行身份 / 幂等键单源（宿主约定） |
| `eventTime` | 事件时间锚（velocity/trailing 类算子消费；缺省 = 处理时间） |

**通道分层**：进程内 `getExecContext()`/`runWithExecContext`（ALS）；跨内核边界
经原生 `execution_context` 通道（evaluate 第三参 → 内核 `CustomNodeRequest.executionContext`
→ handler 重建 ALS）。裸 `createDecision().evaluate()` = 无上下文（匿名求值形态）。

**机制退役记录（4.0.0）**：决策审计/确定性回放（Y2/Y3）/影子评估（AA1）/Trust Chain
哈希链随宿主裁定整体退役——宿主将重新设计规则回放（配专门的 UDF 日志文件）；未来
按 additive 回归（CONTRACT 升格规则，需 ADR）。历史保留键已于 2.3.0 退役
（`docs/design/zen-udf-batch166-passthrough-attenuation.md` §7）。

**升格/降格规则**：键被引擎语义依赖时 MUST 升格 typed（需 ADR）；引擎消费消失时降格
meta（需 ADR——3.0.0 tenantId/userId/requestId/tenantExempt、4.0.0 eventTime/replay/
decisionId/journalId/shadow 降格记录）。宿主不得在 meta 塞对抗键篡改引擎行为——引擎
控制面读取只认 typed 字段，meta 永不参与引擎判定（当前 typed 面为空，该性质平凡成立）。

### 5.6 观测面：metrics 与 traceSink 分立（5.1.0 additive）

两条输出面分立，**不得混装**（OTel 三信号分离同构）：

| 面 | 选项 | 契约 | 消费纪律 |
| --- | --- | --- | --- |
| metrics | `metrics`（BB5） | 聚合信号：`udf`（name/partition/micros/code）/ `circuit` / `limiter` 事件，每调用一条但**内容可省略** | 宿主可采样、可丢弃、按 kind 聚合——metrics 的合法优化不得影响事实流 |
| 事实流 | `traceSink`（5.1.0） | 每调用一条**保真记录**：UdfTrace 全字段（含 `args` 入参求值快照、`nodeId`、`outcome` 返回值） | 宿主落盘为回放/排障材料；发射序 = 拓扑序（§11.5 调度器单源）；不受 evaluate trace 开关卡控 |

- `traceSink` 缺省 undefined = 零开销零行为；`nodeId` 由发射点集中盖戳（traceData 形状不变）；
- 关联键（request_id/model_id 等）由宿主 sink 实现内经 ALS（ExecContext.meta）自取——机制层只给事实不管关联；
- 立法动机：metrics 混入 payload 会让聚合优化静默丢失日志材料；事实流混入 metrics 会让 stdout/告警面收到大 payload。

## 6. 执行策略边界（机制/策略分界）

超时、并发闸、熔断、secret 解析、重试**不属于本契约**——它们是宿主经构造项注入的
执行策略（ConcurrencyLimiter/CircuitBreaker/SecretResolver 等）。契约只约束：策略
触发时错误码语义（§5.4）与 ctx 的字段约定。

**端口三判据（5.0.0 立法）**：接口进入 zen-udf 的唯一尺——
1. **存应用数据 → 宿主去**（业务状态后端不进引擎；RateStore 5.0.0 退役即本判据的执行：
   频次计数是风控业务语义，且精确/概率计数共用一接口属 1.0 过度设计——未来精确计数 =
   全新基于 redis 的自定义节点，与概率计数永不共用接口）；
2. **只是门（I/O 边界最小检查点，不持应用数据）→ 端口随域走**（EgressGuard/SecretResolver
   5.0.0 迁企业包 ee——消费者 http/notify 在 ee，接口定义随消费者；宿主实现经 ALS 自取
   meta.tenantId，接口形状零应用概念）；
3. **脚本执行面 → 保存白名单拒**（functionNode 等内核脚本节点不进租户图——rquickjs
   沙箱零原生 I/O 且 http_handler 不接线 = 天然防御；白名单于保存入口 422 拒绝）。

**声明式出口清单（1.6.0，pack 元数据契约保留）**：`meta.egress.allow`（域名模式：
`example.com` 精确 / `*.cdn.example.com` 子域通配，无 scheme/路径/`*` 全通）是 pack
对其网络出口的**声明**——registry 存储 + 形状校验属 zen-udf（本契约）；enforcement
（匹配器 + 每请求检查）归域包/宿主实现。deny-by-default 缺省。

**egress 三层治理（宿主生产形态，批次 173）**：层 1 自定义节点出站 = runtime 闸
（EgressGuard 端口，ee 定义/宿主实现）；层 2 function 节点 = 保存白名单拒绝（内核脚本
不进租户图——JS 静态分析不可靠，白名单是唯一可靠方案）；层 3 内核兜底 = function v2
http_handler 不接线（脚本零出站原语）。业界对照：Chrome host_permissions / Figma
networkAccess / Deno allow-net（声明式 allowlist + deny-by-default 同族）；OWASP SSRF
加固三件（deny-all ✓ / 解析后 IP 复检与禁重定向 = 层 1 后续加固项）。

**决策缓存写意图（7.1.0）**：注册主形态 = `upsertDecisionWithCacheKey(key,
content, rev?, opts?)`——缺省 create-or-replace；`opts.ifNotExists`
（create-only）/ `opts.ifExists`（update-only）为 Redis SET NX/XX 同款意图旗标
（互斥，双旗标 INVALID_PARAM；**旗标优先于短路**）；content-hash 短路 = 同
(key, rev) 键序归一化比对未变 → 复用编译实例零重建（"仅规则修改时重新反序列化"
——OTel Baggage/`kubectl apply` 同族）。create/update 已于 **8.0.0 删除**——迁移 = 旗标
形态（`{ ifNotExists: true }` / `{ ifExists: true }`，message 由逐字 delegate 语义收敛为 code 结构化）。

**ZdfError 码目录（7.1.0，8 码）**：SUB_DECISION_NOT_REGISTERED /
DECISION_NOT_FOUND / ALREADY_EXISTS / NOT_EXISTS / INVALID_PARAM /
NAME_CONFLICT / NOT_REGISTERED / MISSING_PARTITION——决策缓存与注册路径全量
结构化错误（extends Error，message 兼容；宿主 instanceof 分支处置）。

**SubDecisionLoader（loader 函数形态契约类型，7.1.0 显式化）**：给 key 返回
object | Buffer | ZenDecisionContent（引擎归一化为图对象）；返 null/undefined
= 子决策未注册（SUB_DECISION_NOT_REGISTERED）。语义纪律：loader 闭包自持上下文
（宿主实例查询面勿混入——取面用 getDecisionEntry）。

**多实例哨兵（7.1.0 版本戳升级）**：globalThis 旗标 = 版本戳，第二副本加载期
warn 带双版本对；`ZDF_STRICT_SINGLETON=1`（env，加载期唯一生效通道）时
throw——测试/CI 硬失败通道，生产缺省 warn 不变。

## 7. Conformance 协议

- **fixtures 格式**（语言中立 JSON）：

```json
{
  "contract": "0.1.0",
  "cases": [
    {
      "tool": { "/* 声明契约 §3 */": "..." },
      "actions": [
        { "action": "validate", "args": [], "expect": { "errors": ["income is required (position 1)"] } },
        { "action": "bind", "args": [600, 8000], "expect": { "kwargs": { "base": 600, "income": 8000 } } },
        { "action": "call", "input": { "base": 600, "income": 8000 }, "expect": { "output": { "score": 640 } } }
      ]
    }
  ]
}
```

- **移植验收**：全量 fixtures 通过 = 兼容实现；工具声明携带的 `examples`（§3.5）
  自动编译为 fixtures；
- **fixtures 即规范的遗嘱**：规范文档修订 MUST 同步 fixtures；冲突以 fixtures
  为准（可执行）。

## 8. 版本与演进

- 契约版本独立语义化：**破坏性变更升 major， additive 升 minor**；
- **5.1.0（additive，2026-11-17）**：`traceSink` 事实流选项（§5.6）+ UdfTrace 增 `args`/`nodeId` 可选字段（FORWARD 义务：消费方容忍未知键）——metrics 面零改动；回放 v2 材料（宿主 ADR：verdict-016）承接「按 additive 回归（需 ADR）」条款；
- **6.0.0（breaking，2026-12-05）**：移除算子声明语义轴全家族——`semantics`/`idempotent`（§3.2）与
  `temporal`/`stateful`/`fidelity`（原 §13.1）。随之一并移除：`UdfSemantics`/`UdfTemporal`/`UdfFidelity` 类型、
  `UdfTool`/`UdfToolDef`/`UdfSchema`/`CustomFunctionTool`/`ContribToolDef`/`UdfPackMeta` 对应字段、
  `packWarnings`、`toMcpTool`/`McpToolView`（MCP annotations 的唯一来源是语义三元）、UdfTrace 与 metrics
  `udf` 事件的 `semantics`/`idempotent`/`fidelity` 字段、ToolContext 的 `temporal`/`stateful`/`fidelity`
  透传、目录下发的 `semantics`/`idempotent` 键；conformance fixtures 的 tool 声明不再携带这两个字段。
  迁移：① pack 声明删掉这些字段（留着也被忽略，不报错）；② 读 UdfTrace/目录/metrics 里这些键的代码删除；
  ③ 需要 MCP annotations 的宿主改为自己按工具性质标注；
- zen-udf 1.0 冻结条件：本契约 major=1 + 端口面（§6）冻结——此后声明字段与错误码
  只进不退；
- 语料与 fixtures 随上游（gorules/zen）基线滚动更新；实现升级 MUST 先过全量
  conformance 与回归语料；
- **兼容级（1.6.0 立法，Confluent BACKWARD/FORWARD 同族）**：
  - **BACKWARD（minor）**：additive 可选字段（meta/ctx 新可选键）、新
    错误码、新子路径导出、新语义分支（旧图/旧审计行为零变化）——消费方自由升级；
  - **FORWARD（消费方义务）**：消费方 MUST 容忍未知字段（meta/
    fixtures 报告的未知键不报错）——本章各结构体的新增字段依赖此义务才构成 minor；
  - **BREAKING（major）**：导出移除/改名、字段类型收窄、已文档语义的行为变更、
    fixtures/错误码形状变更——MUST 升 major 并在变更记录中给出迁移路径；
  - **门禁**：CI 公共面 diff（`scripts/contract-compat.mjs`）对上一已发版逐名
    比对导出面，检测到移除/改名而版本号未升 major 即 fail。

## 9. 参考实现状态

| 语言       | 状态                                                                                | 位置      |
| ---------- | ----------------------------------------------------------------------------------- | --------- |
| TypeScript | 参考实现（0.11.0 起对齐本规范：tool()/pack() + R1 直读规范表示 + conformance 导出） | 本包 src/ |
| 其他语言   | 未开始；触发 = 真实部署后端语言出现                                                 | —         |

## 10. 测试契约（决策夹具与执行器）

决策级测试夹具（fixtures）是跨仓交换物（verdict 存库、编辑器消费、CI 验证），
形状与执行器契约立于此节。与 §7 的区别：§7 是**工具级**三动作 conformance
（validate/bind/call），本节是**决策级**端到端执行（整图求值 + 断言）。

### 10.1 夹具（DecisionFixture）

```json
{
  "name": "正常 GOLD 用户",
  "input": { "customer": { "tier": "GOLD" } },
  "asOf": "2026-10-01T00:00:00Z",
  "expect": { "mode": "deep", "value": { "tier": "GOLD" } }
}
```

- `expect` **可选**——缺省即 **smoke 语义**：`passed = 执行无异常`（示例天然是
  smoke 用例，可逐个「毕业」为断言用例）；
- `expect.mode`：`deep`（结果深比较）/ `path`（结果路径取值比较）/
  `expression`（zen-expression 对结果求值，可序列化）。**求值契约（OQ3 ①
  定稿，1.4.0）：context 平铺**——对象结果的顶层键即变量（`score.value == 5`
  裸键直引）；非对象结果绑定为 `result` 单键（`result == 42`）。**禁用 `$` 根
  与 `$.path` 导航**——独立求值环境不绑定 `$`，路径 miss 恒 null 静默
  （ADR-014 OQ3 修订增补；1.3.x 的 `result.xxx` 包装形态废弃，存量条件改裸键）；
- `mode: "predicate"`（函数体断言）是**进程内便利糖，不在本契约内**（不可跨端
  序列化）；
- `asOf`：meta.eventTime 约定键供给（事件时间锚，velocity/trailing 类算子消费）；
- - runner（`runDecisionTests`）只依赖本契约，零引擎依赖——执行/租户/回放/追踪
  全部在 executor 实现（服务端 runtime 适配器 / 浏览器 simulateHandler 适配器 /
  mock，同语义）；
- `traceHits` = 命中节点 id 数组（executor 自行对齐来源语义）。

### 10.3 报告（FixtureReport）

- 聚合：`{ passed, failed, results[] }`；单条 `FixtureResult` 含
  `outcome: "passed" | "assertion-failed" | "execution-error"`（断言失败与
  执行错误分家）+ `durationMs` + `traceHits`；
- 并发缺省 1——工具可能有副作用，并发是显式选择。

### 10.4 版本纪律

- 夹具文档**存库/跨端交换时携带 `contractVersion`**（信封层，同 §8 纪律）；
  运行时返回值（FixtureReport）不携带（形状随包版本走）；
- 破坏性变更（删字段/改语义）升 major 并附迁移注记；additive 升 minor。

## 11. 调用形态（自定义函数节点的调用规范）

函数节点在图内的调用表达式形态立法（ADR-015）。**记法定案：`$` 前缀信封保留字**
——`$call`/`$positional` 与参数键永不碰撞（对齐 json-logic/json-e/MongoDB 的
`$` 标签对象行业约定）。

### 11.1 规范形（canonical，编辑器写路径目标态）

```json
{ "$call": "pack.function", "kwargs": { "base": 600, "income": 8000 } }
```

- 具名、顺序无关、schema 可校验——位置数组「中插参数静默错位」类失败根除；
- `kwargs` 键 = `parameters.properties` 键（§3 契约）。

### 11.2 兼容形（读取/解析层长期接受，无截止）

| 形态                          | 例                             | 归一                            |
| ----------------------------- | ------------------------------ | ------------------------------- |
| 具名平面（legacy）            | `{"$call": "fn", "base": 600}` | 除 `$call` 外键即参数           |
| 位置数组                      | `["fn", 600, 8000]`            | 按 properties 键序映射为具名    |
| 表达式字符串（`;;`/调用语法） | `"fn;;600;;8000"`              | 经 parseOperatorExpr 同执行路径 |

归一规则（`normalizeNamedCall`，与执行语义同源）：**结构归一、值不造**——
映射不上的位置值原样收进保留键 `$positional`（供编辑面漂移带按 extra 检出）；
不可解析返回 null。`kwargs` 键为普通 Record 时按信封解释（歧义形态信封胜出，
迁移规范形即消除）。

- **行为变化警示（双读的唯一已知破坏点）**：平面调用向名为 `kwargs` 的参数传
  Record 值——0.13 前绑定成功，0.14 起按信封解释（对声明的 kwargs 参数是
  未声明键 → INVALID_PARAM）。检出器：
  `DecisionRuntime.detectKwargsEnvelopeAmbiguity(value, parametersSchema)`，
  编辑面漂移带 MUST 消费之并提示迁移规范形
  （`{$call, kwargs: { kwargs: {...} }}`）。

> **kwargs 值中 `$.` 前缀路径非属性访问**：kwargs 求值域不接通 dollar 作用域
> （standalone 绑定无 insert/set_reference 注入）——值以 `$.` 开头的表达式串
> 求值恒 null。字段引用用**裸键/点路径**（`fieldx` / `a.b`）或 **reference 信封** > `{mode:'reference', value:'path'}`。表达式节点与 dt 单元格的 `$` 可用
> （isolate 已接通）——三面边界表见
> `packages/zen-udf/docs/dollar-scope-decision.md`（多语言移植 MUST 复现）。

### 11.3 弃用表

| 形态                     | 写入                                           | 读取                 |
| ------------------------ | ---------------------------------------------- | -------------------- |
| 规范形 `{$call, kwargs}` | **目标态**（编辑器 0.14+ 切换）                | 永久                 |
| 具名平面                 | 弃用（随 0.14）                                | 永久（旧图存续义务） |
| 位置数组                 | 弃用（随 0.14；简写便利由编辑器 parse 层继承） | 永久（旧图存续义务） |
| 表达式字符串             | 弃用沿 ADR-011 路径                            | 永久                 |

**写路径切换前置（编辑器切规范形的硬时序）**：全部图消费 kernel（verdict
引擎面/旧版 seal 包）MUST ≥ 0.14 方可切换——规范形信封在 0.13 引擎会被当作
名为 kwargs 的平面参数错绑（反向不兼容：新读旧可以、旧读新不行）。

### 11.4 按名校验

`validateNamedArgs(name, kwargs)` → `{ missing, extra, typeMismatch }` 三类
结构化清单——位置校验（§5.2）的具名对应物，与编辑面参数漂移带同构（编辑时
孪生）。执行面语义不变：`required` 缺参 = 执行错误（§5.3）；编辑面漂移带的
默认填充是**创作辅助**，两层不互代。

### 11.6 参数值信封（TypedValue，模式显式化）

kwargs 值 / `$positional` 元素可为信封对象——**模式显式化的 opt-in 通道**
（裸字符串恒按表达式求值的默认不变，引号惯例长期共存）：

```jsonc
{ "mode": "literal",    "value": "($.customer)" }   // 字面量：原样绑定，不求值
{ "mode": "expression", "value": "$.vip ? 'a' : 'b'" } // 表达式：求值
{ "mode": "reference",  "value": "customer.tier" }  // 引用：按路径求值（首期 ≡ expression）
```

- **窄识别（normative）**：自有键**恰为** `mode`+`value` 二键、`mode` ∈ 上三枚、
  `value` 为原始类型（literal 允许 string/number/boolean；expression/reference
  要求字符串）——否则非信封，按现状处理（对象字面量透传，§5.2 报类型不符）；
- **嵌套禁止**：信封 `value` 不再嵌信封；`literal` 的 object/array value =
  非信封透传（校验面报类型不符，OQ2）；
- **保留字**：对象值的 `mode`/`value` 二键自此保留（手写图注意）；
- **依赖提取**：literal 信封不含引用（替换器与提取器均跳过）；expression 提取
  `$.refs`；reference 取路径根段；
- `validateNamedArgs` mode 感知：literal 按声明类型直校；
  expression 静态校验不做（执行错误语义覆盖，OQ4）。

### 11.5 实例依赖调度（行内顺序求值）

函数节点实例（`expressions[]`）默认并行（零行为变化）；声明依赖才串行——
**DAG 调度：声明边才有序，无边即并行**，混合形态合法。

- **依赖声明双通道（并集）**：①自动建图（规范路径，UI 零操作）——从实例
  实参字符串提取 `$.key` 根引用（嵌套访问 `$.a.b` 归根实例 a；解析器与执行
  同源）；②显式 `dependsOn: [key]` 逃生门（解析器覆盖不到的场景）；
- **静默引用不作依赖**：引用未连边的输出键 = 悬空引用（编辑面漂移带检出），
  引擎不自动补边——防「看似并行实则串行」的不可见退化，执行图可审计；
- **执行前结构化错误**：输出键重声明（`DUPLICATE_OUTPUT`）与依赖环
  （`CYCLE_DETECTED`，含自引用）报错非死锁；
- **失败传播**：前驱实例失败 → 依赖实例不执行，收 `INVALID_DEPENDENCY`
  （级联）；**执行语义单源**——依赖实例的求值上下文 = nodeInput ∪ 已完成
  前驱输出（输出遮蔽同名输入，对齐表达式节点行内求值），`$.dep` 引用在
  执行前替换为裸键（仅对已完成依赖键、词边界精确）；
- **零边快路径**：无依赖边 = 单层全并行（原 `Promise.all` 直通，零开销）；
- **调度器单源**：执行与未来回放重设计共用同一调度序（拓扑序防垫回错位）——traceSink 事实流发射点位于该汇总处，回放 cursor 依赖此稳定序（5.1.0）。

## 12. 一致性档位（Conformance Profiles，1.0 验收基准）

zen-udf 实现按三档验收；档位递增累积（B 含 A，C 含 B）：

| 档位                       | 覆盖面                                                                                            | 验收                      |
| -------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------- |
| **Profile A · 核心执行**   | §3 声明契约 + §5 执行三动作（validate/bind/call）+ §11 调用形态双读 + §10 夹具契约                | §7 全量 fixtures 通过     |
| **Profile B · 服务端全量** | A + 分区端口 + meta 约定键（§5.5）+ 端口面（§6）+ 实例依赖调度（§11.5）+ breaker/limiter | 全量 1000 用例            |

多语言移植版按目标部署面选档认证；档位明示于实现的兼容性声明中。

## 13. 状态算子契约（Stateful Operators，ADR-021 · 4.0.0/5.0.0/6.0.0 收敛）

> **ADR-021 状态：废弃（5.0.0，宿主裁定）→ 声明字段移除（6.0.0，宿主裁定）**——RateStore 端口
> 退役（频次计数是风控业务语义，非引擎机制；**精确计数与概率计数永不共用同一接口**，未来
> 精确计数 = 全新基于 redis 的自定义节点，verdict velocity 即现役先例）；replay 强制已随 Y3
> 退役（4.0.0）；§13.1 的 temporal/stateful/fidelity 自 5.0.0 起是零消费的惰性元数据，6.0.0 整体
> 移除——「是否有状态（不可回溯）」这一属性未来另行设计，不沿用这三个字段。本节保留：
> §13.2 退役记录与 §13.4 命名通式（未来 redis 节点复用）。

有状态工具的命名立法。历史：ADR-021（已废弃）；消费面立法：verdict-005；参考实现
contrib/rate-window.ts 已随 RateStore 退役。

### 13.2 回放路径强制（4.0.0 退役）

> 本节随 Y3 回放机制退役（4.0.0，宿主重设计中）——历史记录保留作回放重设计的
> 立法参考：processing 时间档工具在回放路径的时间档位强制（strict=RATE_NO_EVENT_TIME
> fail visible / degraded=处理时间回退 + TEMPORAL_FALLBACK 标注）。

### 13.4 命名通式与禁用词

- 通式：**`trailing_<agg>_<window>`**——`trailing` = 右缘锚定当前请求时刻、向回
  看 window（逐请求重算，事件老化）。曾注册：`trailing_count_1h`、
  `trailing_distinct_1h`（namespace `trailing-window`，随 RateStore 5.0.0 退役）；
- **`rolling` 禁用**：Flink 语境 = tumbling（固定网格互不重叠、与请求时刻无关），
  pandas/图表语境 = 移动平均——两圈子语义相反，禁用消除歧义；
- **双名过渡**：改名 = 新名注册 + 旧名 alias 同 run 函数 + `deprecated` 元数据
  （since 1.7.0）——存量图按名解析永久可读（ADR-015 双读先例）；退役按 ADR-009
  治理，过渡期长度按存量图旧名引用盘点定档；
- 结果侧 ε 载体：`VelocityProvenance.relErrorBound`（宿主 velocity 契约）——精度披露只在
  结果侧自证（6.0.0 起目录侧不再有静态声明）。
