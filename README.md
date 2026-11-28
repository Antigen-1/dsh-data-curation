# dsh-data-curation

契约驱动的数据核对 / 清洗模式，作为 DeepSeek Harness 插件运行。

> **English TL;DR** — A contract-driven curation mode for DeepSeek Harness.
> A project is **read-only source material + one workspace SQLite**
> (`.curation/project.sqlite`, built-in `node:sqlite`, no third-party dependency).
> A project-level **pin** declares defaults plus one entry per delivery table;
> the pin, channel submissions, decisions, ledger, curated tables and registered
> exporters all live in that single file. Each extraction channel reports
> independently; a cell is accepted only when the pin's comparison strategy finds
> **two valid channels agree**; writes are keyed by record id + field, backed up
> with `VACUUM INTO`, executed in one transaction and re-read. `curation_verify`
> is the single gate that says PASS / CONDITIONAL / FAIL, per table and overall.
> A project can be packed into one zip for archival. Local files only, no
> network, no telemetry. Requires Node >= 24.

它把"从原始材料里抽字段、核对、写交付表"这件事拆成八个阶段，并用工具把
**原始数据不可变、多通道独立、逐格留痕、未决不自动改表**这四条纪律固定下来，
而不是靠模型自觉。

## 它解决什么问题

表格/文档型核对里最常见的四类事故：

1. **原始数据被顺手改掉** —— 抽取时把源材料覆盖成"清洗后"的版本，之后再无法对账。
2. **单通道冒充多通道** —— 把同一份文本喂给两个"通道"，等于只有一个证据来源。
3. **冲突被静默抹平** —— 两处说法不一致时凭印象挑一个写进表，异议消失。
4. **验收只看结果不看过程** —— 表看着对，但没有证据链，无法回答"这一格凭什么"。

本插件对应的四个强制机制：源基线校验和闸门、通道独立提交、≥2 有效通道一致才
接受、逐格 ledger + 可复算验收。

## 为什么用单一 SQLite 工作区

一个项目就是**只读源 + 一个工作区数据库**：pin、导出器、通道提交、比对结果、
逐格留痕、curated 交付表全在 `.curation/project.sqlite` 里，导出文件只是派生物。

- 单事务写入 + 回读比对，崩溃只会留下旧表或新表，不会有半张表；
- 验收用 SQL 复算（覆盖、双通道、留痕、一致性、留痕与裁定 run 对账）；
- 交付表是库里普通表，按主键逐格更新，不重写整张表；多张表互不串数据；
- 迁移/归档用 `curation_pack` 打成一个 zip：工作区快照 + pin + 导出器 + 源基线 +
  被引用的外部脚本，换个地方解开就能继续核对漂移。

用的是 Node 内置 `node:sqlite`：**不引第三方依赖**。该模块自 Node 23.4 起无需
flag，因此本包要求 **Node >= 24**（`engines` 已声明；默认只警告、不阻止安装）。包没有 OS/CPU 安装门禁；
Scheme v2 的 Wasm 引擎与 JS glue 不绑定特定平台。`SchemeV2Runtime.open` 仍会检查 Node major >=24，
不满足抛 `E-UNSUPPORTED-PLATFORM`。当前验证基线是 **Windows x64 + Node 24**；Linux x64 + Node 24
已跑通全量测试；Linux aarch64 有使用者报告可正常工作（本仓库未复跑）；macOS 尚未验证，
遇到问题请附平台信息报告。

## 两层 pin（v5）

pin 是项目的口径快照，分两层：

```jsonc
{
  "version": 5,
  "project": { "name": "esd-review", "description": "…" },   // 只允许 name / description
  "defaults": {                                               // 只允许这五项
    "channels": [{ "name": "text" }, { "name": "vision" }],
    "normalization": { "mode": "safe" },
    "evidence": { "required": true },
    "gates": { "minAcceptedRatio": 0 },
    "adjudication": { "compare": { "strategy": "exact" }, "select": { "strategy": "channel-order" } }
  },
  "tables": [{
    "table": "esd_main",                                      // 交付表名 = 库里 curated 表名
    "key": "admission_id",                                    // 主键列
    "purpose": "主结果表",
    "status": "active",                                       // active | retired
    "records": { "kind": "db", "db": "raw/source.sqlite", "table": "patients", "key": "admission_id" },
    "fields": [ { "name": "location", "type": "text" } ],
    "gates": { "minAcceptedRatio": 1 }                        // 表级覆盖，逐键合并
  }]
}
```

- `defaults` 是默认值，表可以按块覆盖；`mergeTable` 的规则：channels 整组替换、
  synonyms 同名合并、evidence/gates 叶子合并、adjudication.compare/select 整对象
  替换 + fields 按字段合并。effective 配置只物化一次，落在 `table_pin` 里。
- pin 一次冻结整个项目：`pin_hash = sha256(canonical-json)`，同时写
  `.curation/pin.sha256` 封印与 `pin.json` 人读镜像；库里的 `pin` 行是权威。
- 改口径 = 重新签署（`force: true`），所有表 revision+1，旧 `table_pin` 保留为历史；
  旧结论与新 pin 不再混用（decision 绑 `pin_id` / `table_pin_id`）。
- 表登记：`curation_init({ tables })` 可预告；签署 pin 时自动登记；已登记的表
  不得从 pin 里省略；不再交付的表改 `status: "retired"`（只读、导出默认跳过、
  pack 仍含）。
- 可选 `rules` 块：用 0.13.0 的 JSON 规则 DSL 写 `validate`（签署前校验）、`merge`
  （defaults/table 合并）、`decision`（逐格裁定）与 `verify`（验收追加检查）；规则源码
  和哈希进入 pin 封印。规则不能改变 delivery/fields/records 等宿主结构，未声明规则的
  pin 行为不变。见 [docs/RULES.md](docs/RULES.md#pin-规则0100-自举)。

### Scheme 规则前端

除 JSON AST 外，规则现在也可用 R6RS 风格的 Scheme 子集编写。源码 lowering 到同一套
v1 AST，pin 仍持久化 AST 与内容哈希；标准库提供严格 boolean 谓词、`conjoin`/`disjoin`、
`object/c`、`validate-with`、`decision-with` 等组合子，并保留显式 FFI。

```js
import { loadSchemeRules } from 'dsh-data-curation/rules'

const loaded = await loadSchemeRules(`
  (define (two-votes? input) (>= (length (object-get input "votes")) 2))
  (define (first-vote input)
    (let ((vote (car (object-get input "votes"))))
      (object "value" (object-get vote "raw")
              "adopted" (list (object-get vote "channel")))))
  (register-rule! "scheme.two-channel" "1"
    (decision-with two-votes? first-vote)
    (object "role" "decision"
            "signature" (object "args" (list "object") "result" "object")))
`)
// 将 loaded.pinRules 放进 pin.rules；注册失败不会留下部分规则。
```

Scheme `(register-rule! id version procedure [options])` 返回规则 id；JS
`registerRule(...)` 返回同一个 registry，支持链式脚本。完整 R6RS 子集边界、组合子、FFI、注册原子性和 worker 隔离见
[docs/RULES.md](docs/RULES.md#scheme-前端r6rs-子集)，可运行模板见
[templates/scheme-decision.scm](templates/scheme-decision.scm)，多表/FFI/builder 示例见
[templates/scheme-v2](templates/scheme-v2)。

### Scheme v2 显式 opt-in

`SchemeV2Runtime` 是独立的 v2 显式 opt-in 接缝：它读取含 `sourceBase64` 的 v2 pin，
对包内 Chez Wasm engine 校验 tree/bundle/plugin/FFI/rule hash，然后在长期
C-ABI VM 中执行已验证的规则。v1 仍是默认，v2 不会自动启用。

```js
import { readFileSync } from 'node:fs'
import { SchemeV2Runtime } from 'dsh-data-curation/rules'

const pin = JSON.parse(readFileSync('my-v2-pin.json', 'utf8'))
const runtime = await SchemeV2Runtime.open(pin, {
  timeoutMs: 5000,
  // 只有 pin 声明了 FFI 时才需要；key 是 target 命名空间。
  ffiModules: { math: new URL('./ffi/math.mjs', import.meta.url) },
  // 仅在没有项目配置文件时使用；有 config 时传非空 mounts 会 E-CONFIG-CONFLICT。
  // 默认 r-x；sync 只在显式配置时可用。
  mounts: [{ hostPath: 'data/incoming', guestPath: '/mnt/incoming', mode: 'rwx', sync: 'on-close' }],
})
try {
  const value = await runtime.call('rule.example', { args: [1, 2] })
  // 规则也可以 import (dsh ffi (6)) 并调用 ffi-call；不保留宿主 ffi.call 闭包。
} finally {
  await runtime.close()
}
```

v2 支持项目级 library/program 插件。固定搜索路径是
`<project>/rules/scheme/lib` 与 `<project>/rules/scheme/programs`；pin 只列出允许
挂载的文件，运行时校验每个文件的 `treeHash` 后才放进 MEMFS。library 用
`(library (dsh plugin <id> (<version>...)) ...)`，program 是 R6RS top-level
program，在 open 时按 pin 顺序执行一次，可 import library 并通过
`(dsh rules (6))` 注册动态规则。`callPlugin` 调用 library 导出，
`callRule` 调用 program 注册的规则，`programResult` 取 program 最后表达式的值。

v2 当前边界：FFI 走 fd-backed stream + 二进制 TLV，**不再依赖 stdin/stdout**；Wasm
线性内存上限 512MiB。非 supervised 模式没有 OS 级 RSS 上限；`supervised: true` 默认每 5s
采样子进程 RSS，超过可配置的软阈值发 `resource-warning`，超过硬阈值以 `E-RESOURCE-RSS`
终止 incarnation；`scheme v2` 会在 `resource-kill` 后按 100/500/2000/5000ms 退避重启，
默认 10 分钟最多 5 次，超过发 `resource-restart-limit`。父进程保持存活。`supervised: true` 也支持 `ffiModules`，
provider 在子进程内执行，超时会终止该 incarnation。`signature` 是纳入
`ruleHash` 的完整性元数据，
运行时不会据此强制 arity 或返回类型；需要类型契约的调用方必须自行校验。pin
格式与安全边界见 [docs/PIN-V2.md](docs/PIN-V2.md)，版本/平台矩阵见
[docs/VERSION-MATRIX.md](docs/VERSION-MATRIX.md)，发布包与可复现结论见
[docs/SCHEME-V2-PACKAGING.md](docs/SCHEME-V2-PACKAGING.md)，性能基线见
[docs/SCHEME-V2-PERF.md](docs/SCHEME-V2-PERF.md)，多租户 runtime（默认 OS 子进程，
Worker 兼容）见
[docs/TENANT-RUNTIME.md](docs/TENANT-RUNTIME.md)。生产默认、迁移和发布仍未批准。

## 八阶段

```
0 立项    curation_init        源文件逐个 sha256 → .curation/manifest.json + project.sqlite
                               （可用 tables 预告表名）
0b 导入   curation_records_import  CSV/JSONL → 记录键 + 字段样本（不写库）
0c 归一   curation_identity     改号 / 排除 / 文件映射 → 归一 JSONL + 审计
0d 草稿   curation_pin_draft    从样本生成 pin 草稿 → .curation/pin.draft.json（不签署）
1 签署    curation_pin         项目默认 + 每表口径 → 哈希封印（dryRun 只校验）
2 采集    curation_submit      每张表、每个通道独立提交（禁止先合并再提交）
3 比对    curation_compare     逐格比对（策略由 pin 决定）→ 接受 / 待裁定
4 落表    curation_apply       VACUUM INTO 备份 → 单事务 upsert + 逐格回读（只留真实变化）
5 验收    curation_verify      项目级 5 项 + 每表 13 项门禁，FAIL > CONDITIONAL > PASS
6 导出    curation_export      内置 csv/jsonl/markdown/sqlite，或多表 sqlite 快照
7 打包    curation_pack        工作区快照 + pin + 导出器 + 基线 + 被引用脚本 → zip
8 汇报    curation_status      只读汇总；细查用 curation_query，备注用 curation_note
```

可选项：长任务用 `curation_progress` 在输入框上方挂进度条（纯数据，见下文）。

## 工具（19 个）

| 工具 | 作用 | 主要参数 |
| --- | --- | --- |
| `curation_init` | 建立项目、记录源基线、预告表 | `sources`、`tables`、`force` |
| `curation_pin` | 签署/校验项目 pin | `pin` 或 `draftPath`、`dryRun`、`force`、`reason`、`ffi`、`rulesSource` |
| `curation_scheme_v2_validate` | 独立校验 `dsh-pin/v2`（不执行 library/program） | `pin`、`projectRoot` |
| `curation_records_import` | 从 CSV/JSONL 导入记录键与字段样本 | `path`、`key`、`table`、`preview` |
| `curation_identity` | 改号 / 排除 / 文件映射并写审计 | `path`、`key`、`rename`、`exclude`、`fileMap` |
| `curation_pin_draft` | 从样本生成 pin 草稿（不签署） | `recordsPath`、`key`、`table`、`project`、`channels`、`fields` |
| `curation_submit` | 提交一个通道对一批记录的抽取 | `table`、`channel`、`batch`、`records` 或 `from`、`key` |
| `curation_job` | 分块、可续跑的批量提交作业 | `action`、`jobId`、`from`、`channel`、`batch`、`chunkSize` |
| `curation_compare` | 逐格比对，写入结论 | `table`、`records`、`fields`、`scope`、`full` |
| `curation_apply` | 把接受值写进 curated 表 | `table`、`dryRun`、`keepBackups` |
| `curation_verify` | 项目级 + 表级验收门禁 | `table`、`includeRetired` |
| `curation_status` | 只读汇总（项目 / pin / 表 / 最近落表 / 锁） | — |
| `curation_query` | 只读查询：counts / pending / cells / votes / submissions / runs / meta / events / schema | `what`、`table`、`record`、`field`、`status`、`channel`、`reason`、`limit`、`format`（`what` 含 `coverage`） |
| `curation_note` | 追加项目级 / 表级备注（只追加事件） | `text`、`table` |
| `curation_export` | 导出 curated 表 | `format`、`out`、`table`、`includeRetired` |
| `curation_exporter` | 注册 / 移除项目导出器 | `action`、`name`、`command`、`args` |
| `curation_pack` | 打包整个项目（含被引用脚本） | `out`、`label` |
| `curation_progress` | 输入框上方进度条（纯数据） | `upsert`、`remove`、`clear` |

流程里所有 `cwd` 都是项目根绝对路径；`stateDir` 默认 `.curation`。

### 规模化提交（0.16.0）

完整格式与作业状态见 [docs/SCALE.md](docs/SCALE.md)。

提交不再只能内联 JSON：

```text
curation_submit({ channel: "text", batch: "B001", from: "input/text.jsonl" })
curation_job({ action: "start", channel: "text", batch: "B001",
               from: "input/text/", chunkSize: 200 })
curation_job({ action: "status", jobId: "job-..." })
curation_query({ what: "coverage", table: "summary" })
```

- `from` 支持 CSV/JSONL 文件或目录；CSV 用 `record_id` + 字段列，JSONL 用
  `{record_id,status,values,evidence}`，也接受扁平对象。
- `curation_job` 每块写检查点，`resume` 从断点继续；单块失败会记录并继续，累计失败
  超过上限才停。它是前台作业，不是后台守护进程。
- `curation_query({what:"coverage"})` 按字段给出 submitted/accepted/pending，
  让未覆盖字段有明确归宿。

### 完整交付（0.17.0）

```text
curation_delivery_plan({ action: "write", plan: { tables: ["summary"] } })
curation_delivery_plan({ action: "build" })
curation_verify_delivery({ path: ".curation/deliveries/..." })
```

交付包包含：每张表的 curated JSONL/CSV、`pending.csv`、`review.md` 和
`delivery.json`（当前 pin 封印、各表行数、待裁定行数）。`curation_verify_delivery`
检查这些文件与当前 pin 是否一致；它不是 `curation_verify` 的替代，业务门禁仍以
`curation_verify` 为准。

字段可标记 `"protected": true`：`curation_apply` 会跳过该字段（不写表、不写 ledger），
`curation_verify` 的 `delivery_matches`/`ledger_complete` 也跳过它，用于人工复核列。

### 低门槛起步（0.15.0）

完整示例与边界见 [docs/INTAKE.md](docs/INTAKE.md)。

如果字段还没稳定，不必一次写完整 pin：

```text
curation_records_import({ path: "input/records.csv", key: "record_id" })
  → .curation/records/main.jsonl + 推断字段
curation_identity({ path: "input/records.csv", rename: {...}, exclude: [...], fileMap: {...} })
  → 归一 JSONL + .curation/identity/main.json 审计
curation_pin_draft({ recordsPath: ".curation/records/main.jsonl", table: "summary" })
  → .curation/pin.draft.json（可手改）
curation_pin({ draftPath: ".curation/pin.draft.json" })
  → 复核后正式签署
```

`curation_records_import` 当前支持 CSV/JSONL；Excel 请先导出为 CSV。记录键可以是任意
列（默认 `record_id`），重复键保留首次出现、缺键行跳过并计数。草稿里的 `records` 是
`kind:"list"`，因此 pin 自包含，不依赖导入文件继续存在。

## 多表

- 一张表一个 `tables[]` 条目；`table` 同时是交付表名，必须是合法 SQL 标识符且不能
  占用状态表名（`meta`、`submission`、`pin`、`ledger`…）。
- 记录键只在表内唯一：同一个 `record_id` 可以同时出现在两张表里，提交、结论、
  留痕、验收都按 `(table_id, …)` 隔离，互不串数据。
- 多表项目调用 `curation_submit/compare/apply/verify/export` 必须给 `table`；
  单表项目可省略。
- `curation_verify` 不传 `table` 时验全部 active 表，项目状态是"项目级检查 +
  每张表状态"的合取：任何一张表 FAIL 就是 FAIL；只有待裁定才是 CONDITIONAL。
- 导出：`format: "sqlite"` 可一次导出全部 active 表（快照是一个新库，逐表建表）；
  csv/jsonl/markdown 是单表格式，多表必须指定 `table`。

## 判定策略（adjudication）

"一致"由 pin 的 `adjudication` 决定，不是写死的：

- `compare` 决定"哪些票算同一个事实"：`exact`（默认）/ `numeric`（容差）/ `ordered-groups`；
- `select` 决定"写哪个通道的原始写法"：`channel-order`（默认）/ `longest` / `lowest` / `highest` / `first`；
- 单字段可覆盖：`{ "strategy": "numeric", "fields": { "size_mm": { "tolerance": 0.5 } } }`；
- 外部命令：`{ "command": "node", "args": ["tools/policy.mjs"] }`，stdin 收
  `{kind:"compare"|"select", table, field, record, values, options}`，stdout 返回
  `{groups}` 或 `{index}` / `{value}`；非零退出或输出不合法 → 该格进待裁定
  （`adjudicator_error`），**不回落默认策略**；
- 批量：compare 与 select 策略都支持 `"batch": true`：一次命令判一批格（stdin
  `{kind:"compare-batch", cells:[…]}` / `{kind:"select-batch", cells:[…]}`，stdout
  `{results:[…]}`），用于避免逐格 spawn；单格结果缺失或非法只影响那一格；
- 合成值（如 `ordered-groups`）会标 `synthesized`，验收会单独计数。

## 规则语言（0.14.0：FFI 接入 pin 规则）

0.14.0 把可独立导入的 JSON 规则 DSL 接到 pin 的 validate/merge/decision/verify：`import { compileRule, runRuleIsolated } from
"dsh-data-curation/rules"`。在 `datum`/`var`/`primitive`/`if`/`begin`/`set!`/`lambda`/
`apply` 八种核心形式之上，新增 `let`/`letrec`/named let/`cond` 宏展开、`ffi` 显式绑定、
`RuleRegistry` 不可变规则注册表、输入/输出签名与内容哈希，以及 capability / staged
effects 沙箱桥；保留闭包、异步 primitive、尾调用优化与燃料/时间/深度/输出限制。

- 规则与运行时值都必须是 JSON；拒绝函数、循环引用和原型污染键；
- 默认无文件、网络、环境变量、进程或数据库能力；`data.get`/`effects.stage` 必须由
  宿主显式授予 capability，FFI 必须列入 manifest；
- **0.14.0 新增**：pin 规则可以通过 `curation_pin` 的 `ffi` 参数加载本地 Node.js 模块，
  模块定义合并到 `pin.rules.ffi` 使 pin 自包含，compare/verify 自动重新加载；
- `compileRule` 要求 primitive registry 已封存，返回冻结的编译结果与 `hash`；
- **0.13.0 冻结规则语言 v1；validate/merge/decision/verify 均已接入，落表仍由宿主执行**；未声明规则行为不变；
  `runRuleIsolated` 提供可终止的 worker 隔离执行（opt-in）。

完整语法、示例、错误码与安全边界见 [docs/RULES.md](docs/RULES.md)；规则路径性能基线见
[docs/PERF.md](docs/PERF.md)。

## 真实项目里的用法

1. 建项目：`curation_init({ cwd, sources: ["raw/"], tables: ["esd_main"] })`；
2. 写 pin（先 `dryRun: true` 看 hash / 字段 / 记录数；dryRun 的 `hash` 与正式签署后的封印一致），确认后正式签；
3. 每个通道跑自己的抽取（**不要**把文本通道的结果喂给视觉通道），
   `curation_submit({ table: "esd_main", channel: "text", batch: "B001", records: [...] })`；
4. `curation_compare({ table: "esd_main" })`；`curation_query({ what: "pending" })`
   看未决原因，逐条补证或由人裁定；
5. `curation_apply({ table: "esd_main" })`（先 `dryRun` 看会写哪几格；重复落表是
   no-op，不备份也不新增 ledger 行；`keepBackups` 控制备份保留数，默认 5）；
6. `curation_verify()` 看项目级 + 各表状态；PASS 前不要宣称"核对完成"；
7. `curation_export({ format: "sqlite" })` 或指定表导出 csv；
8. `curation_pack()` 归档；换机器后先 `curation_init` 的记录仍在 manifest 里，
   可复算漂移。

## 验收门禁

项目级：

| 检查 | 含义 |
| --- | --- |
| `state_present` | 工作区存在、版本可读 |
| `pin_intact` | pin 内容与封印、库内哈希一致 |
| `manifest_intact` | 源基线未漂移（路径集合与 sha256） |
| `migration_pending` | 迁移占位 pin 是否已重签（未重签 → CONDITIONAL） |
| `schema_snapshot` | `.curation/schema.sql` 是否与 `user_version` 一致（派生物不一致 → CONDITIONAL） |

表级（每张 active 表各跑一遍）：

`records_resolvable`、`coverage`（每格都有结论）、`accepted_by_rule`（自定义 decision 规则看 proof；旧原生结果仍要求双通道）、
`evidence_present`、`delivery_matches`（curated 表与结论一致）、
`decision_runs_recorded`、`ledger_complete`、`accept_ratio`、`pending_cells`、
`verify_cmd`。`ledger_complete` 只要求"真实变化"的格有 ledger 行（no-op 不写行）。

结论：`FAIL > CONDITIONAL > PASS`；`pending_cells` 只把结果降为 CONDITIONAL。

## 查询与备注

- `curation_query` 是只读面（不加锁、不要求封印）：`counts` 看总览、
  `pending` 看待裁定原因与通道原值、`votes` 看某格逐票、`cells` 看最新结论、
  `submissions` / `runs` / `schema` 看过程，`meta` 看项目与 pin、`events` 看事件流。
  `limit` 默认 50、不设上限；`format: "json"` 便于脚本消费。
- `curation_note` 往项目或表追加备注（append-only），不改任何数据与 pin。

## 进度条（可选）

`curation_progress` 只维护一份纯数据：`{ bars: [...] }`，补丁语义
`{ upsert, remove, clear }`，插件不规定何时创建 / 更新 / 删除。渲染在 Web UI
输入框上方（`conversation.input.dock`）。它不是验收证据，不参与任何门禁。

## 工作区布局

```
.curation/
├── project.sqlite        权威：project / table_registry / pin / table_pin / submission /
│                         decision / ledger / run / applied / exporter / events /
│                         curated 交付表（每张表一张）
├── project.sqlite-wal    运行期 WAL（-shm 同理）
├── manifest.json         源基线（只读材料的 sha256 清单）
├── pin.json              pin 人读镜像（权威在库里）
├── pin.sha256            封印（手改会被验收发现）
├── pending.json          待裁定清单（人读镜像，可重建）
├── lock                  写操作期间的项目锁（协作锁，不是安全边界）
├── backups/              VACUUM INTO 备份（每次落表 / 迁移前）
├── packs/                curation_pack 产物
└── exports/              curation_export 产物
```

## 迁移

- **schema**：`user_version` 现在是 `6`；从 v3/v4/v5 打开时先要求备份，再按版本逐级
  迁移（v3 的旧 `contract` 转为 revision 1 的 `table_pin`，`legacy_contract_hash` 保留
  原哈希，同时写封印 / `meta.pin_id` / `migration-report.json` 并置
  `migration_pending`；v4→v5 补 `ledger.changed`，v5→v6 补 `decision.rule_id/rule_hash/proof`）。
- **迁移中间态**：占位 pin 需要重签（`force` + `reason`）才退出中间态；记录口径
  漂移会在 `curation_status` 里列出多/少的记录号，不会静默改 `records`。
- **0.6.0 旧库**：打开时一次性回填 decision/ledger 的 provenance（`provenance-repair.json`）。
- **pin 格式**：v4 契约已停用；按 [`docs/MIGRATION.md`](docs/MIGRATION.md) 转成
  v5 的 `{ project, defaults, tables[] }`。错误消息会指向这份文档。
- 数据库结构细节见 [`docs/DATABASE.md`](docs/DATABASE.md)。

## 安全与隐私

- 只读写本地文件；无网络、无遥测。
- pin 里的 `gates.verifyCmd`、`adjudication.*.command`、项目导出器都会以当前用户
  身份执行项目里的脚本 —— 只放你信任的项目。
- `curation_pack` 只收项目内的相对路径；符号链接跳过；单文件超过 10 MB 会警告。
- 工作区是否加密由你自己决定；本插件不做加密。

## 限制

- 一次写操作期间持有 `.curation/lock`（同一项目建议单写者）。
- 交付表必须是 SQLite 表；需要表格软件请用 `curation_export`。
- 一次 pin 覆盖整个项目；不存在"只改一张表而不重签"的路径。
- 多表导出成 csv 需要逐表调用，或直接用 `format: "sqlite"`。
- 通道同源检测、OCR 自动触发、target 级锚定、字段间交叉一致性仍未内建。

## 开发

```bash
node --test          # 完整测试套件
npm run selfcheck    # 发布前泄漏 / 结构检查
npm pack --dry-run   # 打包检查（本机需 npm_config_cache=$PWD/.npm-cache）
```

版本与变更见 [`CHANGELOG.md`](CHANGELOG.md)；安全报告见 [`SECURITY.md`](SECURITY.md)。

## 仓库与发布

- 源码：<https://github.com/Antigen-1/dsh-data-curation>
- 当前版本 0.28.0（2026-11-29 发布；新增配置化 mount、read-once 校验与
  runtime/跨进程 sync 锁，以及默认关闭的固定 argv shell 工具）。最近一个
  annotated tag 是 `v0.26.0`；shell 边界见
  [`docs/SHELL-TOOLS.md`](docs/SHELL-TOOLS.md)。
- 正式发布 = annotated `vX.Y.Z` tag；未打 tag 的 commit/package 都是候选。
- `gcStats()` 需要显式 `debugGcStats: true`；默认关闭，只用于诊断，不改变生产路径。
