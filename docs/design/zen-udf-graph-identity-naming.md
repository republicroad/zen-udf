# 设计决策：规则图身份与命名——四轴立法 + verdict 双身份对齐（毕其功于一役）

- 起草：zen 会话（2026-12-23）。状态：**decided**（宿主裁定：id/name 分离 + row UUID
  对齐 content.id；zen-udf 侧无实施项，verdict 侧任务单见 §6）。
- 输入：B5 盘点报告 + 8.0-design §10-§11（upsert 写意图/8.0.0 删除）+
  decideNode 引用键三轮裁定（身份层作用域/校验 vs 前缀/jdm id 提案）+
  zen-engine 2.1.11（内核 CachedLoader/TTL/失效/刷新协议 + 环检测三层）。
- 裁定语境：verdict **尚无真实客户**——身份体系一次性对齐的安全窗口（毕其功于
  一役），避免双身份混乱进入生产。

## 1 · 四轴正交立法（每轴一个机制，互不越权）

| 轴 | 载体 | 变更语义 | 消费者 |
| --- | --- | --- | --- |
| **id（身份轴）** | **jdm content.id**——创建时铸造，永不改变 | 不可变 | decideNode 引用键 / L1 缓存键核 / API 寻址 / 审计主键 / traceSink 归因 |
| **name（显示轴）** | 模型名——随时可改 | 可变 | 编辑器树/列表、日志与审计的人类可读显示 |
| **content-hash（版本轴）** | 7.1.0 upsert 短路通道——内容变则变 | 随内容 | 缓存失效/重编译判定 |
| **rev（发布轴）** | L1 键 `partition:id@rev` 的版本段 | 随发布流 | L1 键版本段 |

**关键性质**：重命名 = name 轴独立变更，**id/引用/缓存零影响**（引用恒用 id，
重命名不产生引用修复或缓存失效）——id 引用相对 name 引用的核心优势（name 作
引用 = 重命名破坏引用，业界反模式）。

**业界对位最精确 = K8s UID/name 立法**："UID = identity across time and
space; name = identity within a namespace at a time"——且本框架比 K8s 更纯：
name **完全不参与寻址**（K8s name 还在 namespace 内寻址）。

## 2 · 身份裁定：jdm content.id = 唯一标志（row UUID 对齐）

**双身份问题陈述**：verdict 现状一个模型两个候选身份——DB row UUID（L1/
decideNode 引用现用）与 jdm content.id（图 JSON 自带，graphAddons 缺位时
randomUUID 兜底铸造）——通常不同值。引用键 = row UUID 而图自带 content.id →
"图自带身份"与"宿主映射层"并存，混乱源。

**裁定（宿主 2026-12-23）**：**row UUID := content.id 对齐**——趁无真实客户
一次性对齐（含存量 backfill），此后单身份：

- **创建流**：编辑器铸造 content.id → verdict row 落库 **row 主键 = content.id**
  （DB 内部自增键可另设，对外身份统一 content.id——row id 退化为 DB 实现细节）
- **存量 backfill**：每模型 `row.id := content.id`；跨模型 decideNode 引用
  同步重写（old row id → content.id，按工作空间逐域）；API/URL/存量测试引用
  同步（无真实客户窗口内一次完成）
- **碰撞防御**：backfill 中发现 content.id 重复（历史复制未重铸）→ 重铸新 id
  并同步引用（复制纪律追溯执行）

对齐后的单身份收益：decideNode 引用键 = 图自带身份（**自描述**——被引用方内容
自己声明我是谁，引用方指名即可，无需宿主映射层）；L1/API/审计/缓存键全链路
同一 id，无映射层。

## 3 · 铸造纪律

| 场景 | 规则 |
| --- | --- |
| 创建 | 编辑器铸造 UUID content.id（创建时刻宿主职责）；verdict row 对齐 |
| **复制/模板分发/导入** | **重铸新 id，重铸时点 = 导入侧**（细化立法见 §3.1）；模板引用语义 = 引用原 id（显式声明） |
| API 直调无 id | graphAddons randomUUID 兜底保留（既有机制） |
| id 编辑口 | 封死（id 系统管理，不可人工编辑） |

### 3.1 · 重铸时点裁定：导入时（2026-12-23 宿主问答立法）

**候选时点与裁定**：重生成 id 发生在**导入侧**，导出保持原 id。

**三条论据**：

1. **导出必须守住快照语义（确定性）**——导出 = 只读序列化，同模型两次导出
   必须字节一致（去时间戳）。导出重铸破坏：可 diff 性（模型没改文件却不同，
   版本审计/迁移核对失效）、可识别性（两份导出无法判定是否同一份）、备份语义
   （备份应忠实还原当时状态）。只读操作产生新身份 = 身份无中生有，读操作带
   副作用语义。
2. **决定性论据：嵌套闭包信息完备性**——单图导出时，父图 decideNode 引用着
   **导出边界之外的子模型**：重铸需要连带信息（子模型是否同批导出？新 id？），
   单图导出没有此视野——重铸父图引用 = 必须连带导出整个引用闭包（导出边界
   从"用户选的模型"膨胀为"闭包计算"，模糊不可控）；不连带 = 断链。**导入时
   天然具备完整信息**：导入操作持有整个 bundle——可构建完整 old→new 映射表，
   原子完成"全 bundle 重铸 + 内部引用重写"。
3. **业界对位：接收系统在接管边界铸造身份**——K8s 导出 YAML 剥离 uid（uid 为
   per-cluster 身份不跨集群）、接收集群 admission 铸造新 uid；DB dump/restore
   跨系统重映射。（docker save/load 为 content-addressed 特例——传输天然保
   身份，与本 minted-id 模型不同。）

**导入原子协议（五步）**：

```
导入(bundle)：
  1. 解析 → 收集 bundle 内全部模型 + 全部 decideNode 引用边
  2. 铸映射表：old_id → new_id（每个 bundle 内模型 mint 新 content.id）
  3. 引用分类：
     ├─ 引用 ∈ bundle 内 → 按映射表重写（parent.decideNode.key = new_id）
     ├─ 引用 ∉ bundle 但目标工作空间已存在 → 模板引用语义，保留原键
     └─ 引用 ∉ bundle 且目标不存在 → 拒绝导入（先注册后引用立法）
  4. 拓扑序建行（子先父后）→ row.id = new_id → L1 注册
  5. 返回映射表报告（导入报告：每个模型的身份变换记录）
```

**立法点 · 导出确定性**：同 content 导出字节一致——**可写成测试钉**
（同模型两次导出 `expect(export2).toBe(export1)`，时间戳等非确定字段剥离或
归一）——导出实现质量的守卫。

**未来复用注记**：old→new 映射表 + 原子引用重写 = 未来「父图子图 bundle 共
编辑/整体导出」（宿主标注未实现、以后设计要注意）要复用的同一原语——导入侧
做对，bundle 功能直接复用。

**verdict 实施联动**：导入流实现（§6 任务单扩展——原子协议 §3.1 归属 verdict
导入功能设计）。

## 4 · name 显示轴边界

- **name 工作空间内唯一**（UX 约束——列表去重；重命名冲突校验）——**UX 约束
  非身份约束**（冲突 ≠ 身份变化）
- **审计冻结名字快照**：审计主键 = id，name 记审计时刻快照（name 可变——审计
  要能读到"当时叫什么"）
- **引用面板显示**：decideNode 引用存 id，编辑器显示时 id→name 解析（存 id
  显示名标准模式）
- **name 永不参与寻址**：不进内核缓存键、不进 decideNode 引用、不进 L1 键

## 5 · 引用键立法（decideNode 引用边——安全边界条款）

**decideNode 引用键 MUST 为部署期租户作用域身份（全局唯一或租户作用域化）**。

- **安全定性**：内核缓存持有编译后的规则逻辑——引用键裸名跨租户碰撞 = 内核
  load-once 供首载内容 = **为租户 A 执行租户 B 的规则逻辑（逻辑越权，P0）**——
  键纪律是安全边界条款，非卫生习惯
- **三重屏障（verdict 形态，UUID 身份下全部在位）**：①保存时归属校验（引用
  边 ∈ 同工作空间已注册模型，跨域/缺失拒绝落库）②结构唯一性（UUID 跨工作
  空间无碰撞）③运行时 fail-closed（loader 只解析已注册键，跨域引用 =
  DECISION_NOT_FOUND 不执行外来逻辑）
- **失效协议（zen-engine 2.1.11 配套）**：子模型重发布 → 发布流 DB 提交后
  `runtime.invalidateDecisionCache(subKey)` → 下次 decideNode 解析回源新内容
  （内核 load-once 缺省永久——失效是发布流的必要接线）

**实现手段宿主自选**（UUID 全局唯一 / 保存时租户前缀）——立法只规定"要求"；
verdict 选 UUID 形态（前缀冗余：UUID 已全局唯一）。人类可读名引用若未来开放 →
保存时前缀升级（立法不变，实现升级）。

## 6 · verdict 实施清单（宿主侧任务单——毕其功于一役）

| # | 任务 | 说明 |
| --- | --- | --- |
| 1 | **创建流对齐** | 模型创建：content.id 铸造 → row 主键 = content.id（对外单身份） |
| 2 | **存量 backfill** | 每模型 row.id := content.id + **decideNode 引用重写**（old row id → content.id，按工作空间逐域走图 JSON）+ API/URL/存量测试引用同步（无真实客户窗口内完成）；content.id 碰撞（历史复制）→ 重铸追溯 |
| 3 | **graph-validate 延伸 decideNode 引用边** | 保存时校验：被引用键 ∈ 同工作空间已注册模型，跨域/缺失拒绝落库（$call 引用边校验的自然延伸） |
| 4 | **删除反向检查** | 被引用模型删除 → 拒删或强制警告（引用清点） |
| 5 | **审计 name 快照** | 审计记录加 name 时刻快照字段 |
| 6 | **编辑器铸造纪律** | jdm-editor：创建 mint UUID / 复制重铸 / id 编辑口封死（三项确认） |
| 7 | **发布失效接线** | 子模型重发布 DB 提交后 `runtime.invalidateDecisionCache(subKey)`（zen-udf 7.1.2+ API 已备） |
| 8 | **遥测观察延续** | 7.1.2 后 deprecation 遥测零触发维持；升级 8.0.0/8.1.0 复跑 B36 |
| 9 | **导入流实现（原子协议 §3.1）** | bundle 导入：映射表铸造/引用分类三分支/拓扑序建行/导入报告——未来「父图子图 bundle 共编辑」复用同一原语；导出确定性测试钉（同 content 两次导出字节一致）随批 |

前置依赖：zen-udf **8.1.0**（失效穿透 API）已实现待发布——任务 7 依赖其上产。

## 7 · zen-udf 侧（本仓）

**无实施项**——机制已备（graphAddons randomUUID 兜底 + 引用键透传 + upsert
content-hash 短路 + 2.1.11 内核失效/TTL 协议）。可选随下批：CONTRACT §6 补
「decideNode 引用键身份条款」（§5 立法文本上移 CONTRACT）。

## 8 · 保留/触发条件

- **人类可读名引用**：若未来开放工作空间内人类名子规则引用 → 保存时租户前缀
  升级（立法不变，宿主实现升级）+ 存量键迁移
- **内核分区轴**：引用键立法覆盖不足的场景出现（共享模板 + 租户变量子内容）
  → E3 触发条件（Zeebe broker tenancy 同款），随内核扩展计划存档
- **jdm graph json 元信息扩展**：图元信息对自定义节点的进一步暴露归 jdm graph
  json 未来设计（既有裁定）
