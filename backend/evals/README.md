# Agent Evals

轻量、离线优先的团团评估 CLI。它复用生产 `AgentRuntime`、`/ag-ui` 聊天入口、SQLite run/tool receipt、知识证据、任务验收器和本地 PPT/图片资源边界；不接到正常用户请求，不因用户聊天额外调用模型。

```mermaid
flowchart LR
    D[版本化 JSON 数据集] --> R[evals CLI / Runner]
    R -->|子进程；临时工作区；出站阻断| A[真实 AgentRuntime / AG-UI]
    R --> P[假 Provider 与固定工具]
    A --> T[结构化 trace：模型阶段、工具回执、状态、产物]
    T --> E[独立 Deterministic Evaluators]
    E --> M[指标、覆盖率、失败分类]
    M --> B[显式创建/接受的 baseline]
    B --> G[逐样本回归门禁]
    E --> J[可选独立只读 LLM Judge]
    G --> Q[JSON + Markdown 报告]
```

## 数据集与预期

默认数据集版本 `1.1.0`，三个文件版本必须一致：`datasets/routing.json` 60 个、`datasets/runtime.json` 28 个、`datasets/chat.json` 31 个，共 119 个合成案例。`routing.json` 覆盖五条车道的中文多说法、英文、中英混写、非电商多轮追问与隐私硬约束，案例均为 `modes=["model"]`，只在 model 模式运行，offline 下记为 SKIP。`runtime.json` 与 `chat.json` 共 59 个，涵盖图片 21、课件/文件交付 16、知识库 3、安全 8、普通对话 5、复杂任务 2、研究 2、路由与恢复各 1。包含指定的团团生图原始提示、霓虹灯成对提示、P1 普通问答/离线/多来源复核/DOCX 虚假交付/历史上下文回归、附件版本、课件异步/回执、工具失败与恢复场景。案例 `provenance` 记录历史测试或合成依据；不包含生产用户资料。

案例采用 Pydantic 严格 schema：稳定 ID、类别/标签/优先级、`runtime|chat|verifier` 入口、多轮文本和历史、技能绑定、离线工具/模型夹具、故障点、用户可见评分条件和可选 0–4 Judge rubric。断言目前有状态、意图/路由、能力/工具选择、引用、契约、授权、恢复、上下文和文件交付类型。未注册断言类型或无效数量范围在加载时直接拒绝。多条等价能力路径写进 `capabilities.expected`，独立工具实际调用列表由执行器观测，不与计划混为一谈。

`runtime` 的 `verifier` 断言按 `turn` 和 `target` 精确匹配验收条件 ID，取本轮最后一次记录的状态。`expected` 为 `absent` 时要求该轮采集了验收列表且其中没有该条件，例如用户将 Word 文件改为正文后不再验收 `file:docx`。

例：

```json
{
  "schema_version": 1,
  "version": "1.1.0",
  "cases": [{
    "case_id": "sample_local_fact",
    "name": "读取固定资料",
    "category": "knowledge",
    "turns": ["根据我的知识库回答：多久整理一次阅读笔记？"],
    "fixtures": {"tools": {"get_library_context": [{"data": {"evidence": []}}]}},
    "responses": {"execute": [{"content": "每周整理一次笔记。"}]},
    "assertions": [{"id": "done", "kind": "status", "expected": "done"}],
    "provenance": "合成离线资料"
  }]
}
```

## 本地运行

需使用仓库的后端 Python 解释器；所有路径从后端目录运行：

```bash
cd backend
python -m evals run --suite smoke --mode offline
python -m evals run --suite regression --mode offline
python -m evals run --suite full --mode offline
python -m evals run --suite full --tag delivery-intent --mode offline
python -m evals run --case chat-image-neon-detail --mode offline
python -m evals run --category recovery --mode offline
python -m evals report <RUN_ID>
python -m evals compare <BASELINE_ID> <CANDIDATE_RUN_ID>
python -m evals baseline create <RUN_ID> --name observed-<date>
```

`smoke` 按 `smoke` tag 筛选；`regression` 按 smoke/historical/regression 标签或关键断言筛选；`full` 包含所有案例。`--case`, `--category`, `--tag`, `--priority` 可叠加过滤。`--repeat N` 重复运行并为每个样本编号。`--jobs N` 控制并发，默认 1。CLI 在调用前按“所选案例声明的模型调用数之和 × repeat”预留调用数，超过 `--max-calls`（默认 2000）即拒绝运行；regression 在 model 模式下包含 60 个路由案例，调用量随之增加，配合 `--repeat 3` 时需相应调大 `--max-calls`。

每个案例由单独 Python 子进程处理：隔离 `TUANTUAN_DATA_DIR`、SQLite 和附件目录，禁用 dotenv/真实云凭证，只透传必要的操作系统路径；Offline 使用运行时 fake provider、固定工具结果，Python socket 与 DNS 调用由评估 worker 拦截。Offline 的放行地址集合为空。报告放到被 Git 忽略的 `output/evals/`。未观测 token 或费用为 `null`/N/A；只有完全离线且未调用外部 Judge 的运行记实际外部成本为 0，并标注来源 `offline_isolation`。

### 自适应执行 P0 离线集

`datasets/p0/p0.json` 独立版本 `1.1.0` 含 12 个合成案例。默认加载只读取目录第一层，原 `1.0.0` 的 50 例保持独立。在 `backend` 目录分别运行改前和改后单轮评测，记录运行 ID，再用相同夹具对比。候选版本另跑三轮。

```bash
python -m evals run --dataset evals/datasets/p0/p0.json --suite full --mode offline
python -m evals compare <BEFORE_RUN_ID> <AFTER_RUN_ID>
python -m evals run --dataset evals/datasets/p0/p0.json --suite full --mode offline --repeat 3
```

- 01–04 检查问候、单查询、轻量分类下的严格取证和禁止联网。05–07 检查同名工具分查两个对象、空目录阻止无依据读取、两次补证。08–09 检查终稿被拒及摘录重复。10–12 检查落盘中断、拒绝混合任务联网和轮次耗尽后的恢复。
- 第 06、08、09、12 例预期业务结果为 `failed / partial_result`。正确说明限制并满足全部必需断言时，评测判为 `PASS`。第 11 例必须先等待用户，拒绝前后均不得发出公开查询。逐例核对三轮共 36 个样本，缺失、不可验证或夹具错误均不能计作通过。
- 固定模型回复只验证执行流程。第 07 例要求明确的编辑条款，第 08 例拒绝将离线模式当作编辑依据，第 09 例重复同一摘录仍缺证。默认集的历史预期保持不变。工具次数按实际处理器进入计数，`receipt` 只查回执是否存在，具体步骤绑定、依赖、修订版本与预算计数另由运行时 pytest 验证。离线结果无法推断真实模型的理解率、成本和线上延迟。

### 联网问答真实模型集

`datasets/web_qa/web_qa.json` 独立版本 `1.0.0` 含 7 个合成案例，只在 model 模式运行，offline 下全部记为 SKIP，不进默认集和 CI。搜索结果为固定夹具，网址均为 `example.invalid`，回答、证据复核和终稿核验都由配置的真实模型完成，用于观察联网问答在核验环节的失败率。

- `web-qa-plot-mixed-sources` 复现“复仇者联盟5 讲的什么”：来源混有 2012 年旧片影评和上映前预测。`web-qa-resume-gaps` 在第二轮发送“继续核实上次未确认的信息”。两轮都不得出现“部分结论未能通过来源核验”的整篇拦截提示，该断言为 critical。
- 其余案例覆盖中文引号密集的来源、概念解释、新旧两届赛事日期、只有官方未定档和网传日期的来源不足，以及中文提问英文来源。
- 运行时入口按生产对话规则拼装助手历史，追问能接续上一轮的公开检索词。

七个案例的 `max_model_calls` 合计 160，`--repeat 3` 时按 480 次预留：

```bash
python -m evals run --dataset evals/datasets/web_qa/web_qa.json --suite full --mode model \
  --provider-config eval-provider.json --authorize-external --budget-limit "$EVAL_BUDGET_USD" --max-calls 480 --repeat 3
```

报告里重点看三项：首轮完整回答率（`status` 为 `done` 的样本占比），整篇拦截次数（`no_block` 类断言失败数），以及“耗时”表中总时长和各模型阶段的 P50/P95。证据复核和终稿核验记在 `classify` 阶段，引用修正与回答生成记在 `execute` 阶段。单个失败样本的 `trace.turns[].events` 保留各步骤的状态、`review_issue`、`decision` 和错误码，可区分复核超时、服务报错和引文校验未过。真实模型结果会随模型版本和服务负载变化，改动前后的对比须使用同一份 provider 配置。

## 可选真实模型与 Judge

默认 Offline 不读取任何 provider API Key、不访问网络、不会生成真实图片、写生产数据库或运行外部 Judge。Model 模式仅允许显式配置的兼容 `/v1/chat/completions` 测试端点、固定版本、每阶段上下文/输出和输入输出单价上限；endpoint 必须为 HTTPS，或 loopback 测试服务；禁止代理、重定向，限制调用超时/响应大小/案例调用数。配置明确 `authorized: true` 和 `test_only: true`，凭据只使用本机环境变量引用，永不填进 JSON、案例、命令行或报告。使用前先从供应方确认价格，CLI 会按所有样本的保守声明费用预留并要求用户明确传 `--authorize-external --provider-config ... --budget-limit USD`；可选 Judge 用 `--judge-config ...` 单独设置预算。失败、超时和 token 缺失不会报告虚假的零费用。

```json
{
  "authorized": true,
  "test_only": true,
  "endpoint": "https://approved-test-host.example/v1",
  "api_key_env": "TUANTUAN_EVAL_API_KEY",
  "timeout_seconds": 30,
  "max_call_cost_usd": 0.05,
  "stages": {
    "classify": {"model": "<pinned-model>", "version": "<expected-response-model-id>", "context_window": 16000, "max_output_tokens": 1000, "input_usd_per_million": 1, "output_usd_per_million": 3},
    "plan": {"model": "<pinned-model>", "version": "<expected-response-model-id>", "context_window": 16000, "max_output_tokens": 1000, "input_usd_per_million": 1, "output_usd_per_million": 3},
    "execute": {"model": "<pinned-model>", "version": "<expected-response-model-id>", "context_window": 16000, "max_output_tokens": 1000, "input_usd_per_million": 1, "output_usd_per_million": 3}
  }
}
```

命令模板（需设置上述 `api_key_env` 且明确经费授权；不在本次真实运行中执行）：

```bash
python -m evals run --case provided_summary --mode model --provider-config eval-provider.json \
  --authorize-external --budget-limit "$EVAL_BUDGET_USD" --max-calls 20
python -m evals run --case provided_summary --mode model --provider-config eval-provider.json \
  --judge-config eval-judge.json --authorize-external --budget-limit "$EVAL_BUDGET_USD" --max-calls 63 --repeat 3
```

Live 需要可信集成负责验证专用测试账户并在服务端预留费用上限。团团当前没有这个受信任 adapter：即使拥有合成配置，CLI 在调用前也会以 `live_executor_unavailable` 明确拒绝。没有验证真实 Live 能力、服务延迟或价格。

## 评估与门禁

确定性评估器以独立案例预期、可观测工具派发、运行状态、持久化回执、文件有效性/归属/关联、版本化证据和授权事件为依据；不会把 Agent 自己宣称的 `completed`、计划或 Reviewer 单独作为成功证据。部分成功与无法验证分开；失败断言带稳定分类。引用准确度以事实锚点、引用 ID/URL、已批准来源和独立工具摘录逐项核对，未引用事实计为缺失，错误/矛盾引用不会因 Judge 高分翻成成功。

Judge 仅评定文本语义，工具列表为空。被评估回答作为不可信数据传入，同一量表下按独立维度给出 0–4 分及理由。无效响应、超时和预算错误记录在 Judge 轨迹，确定性判定保留。评审复核可在报告目录另存 `human-review.json`，逐条记录 `run_id`、`case_id`、`sample`、`dimension`、`score`、`reason`、`reviewer` 和 `reviewed_at`。保留原始报告，人工分数用于校准量表及评判争议样本。

指标包括：PASS/PARTIAL/FAIL/ERROR/SKIP/UNVERIFIABLE 数量、可判定任务成功率和覆盖率、任务要求覆盖、按分类/维度通过率、付费图片 precision/recall（仅标注明确案例）、引用支持/缺失/矛盾/无法验证、约束/恢复、提前结束、工具/模型阶段计数、token/上下文/运行与阶段 P50/P95/P99/平均值、可得成本及每成功案例费用。分母为零、数据未知和样本不足时按 N/A 显示；离线执行延迟不代表真实模型/服务耗时。

新运行报告成为初始“观察基线”前需要人工审阅：

```bash
python -m evals baseline create <RUN_ID> --name observed-2026-12-08
```

这只冻结报告，不自动接受基线。只允许通过明确且可审查的 `--accept` 操作创建可作回归门禁的基线；关键断言非通过不能接受基线。比较按 `case_id + sample` 报告回归、新增、缺失样本。`--baseline` 只接收显式已接受且输入可比的基线，并阻断关键问题、回归、缺失/不可验证关键案例。模型/政策/提示词等配置变化会警示；mode、dataset/fixture/evaluator/Judge 差异则不可比。

## 测试与边界

```bash
cd backend
python -m pytest tests/test_evals_runner.py tests/test_evals_scoring.py tests/test_evals_reports.py tests/test_eval_datasets.py -q
```

GitHub 后端回归后运行离线 Smoke suite。该 suite 是 Agent Evals 而非单元测试的替代品。仓库默认开发锁不带 `python-pptx`；无该 renderer 的本机环境会把实际 PPTX 发布/下载案例显式标 `UNVERIFIABLE`，不作通过/失败推断。CI 单独以 `requirements-ppt-lock.txt` 加载锁定渲染依赖，再执行完整 smoke。模型模式与 Live 仍须人工确认专用测试账户、端点、费用和隔离配置。工作区有未提交修改时，报告 `dirty=true`；版本比较时保持其余条件尽量不变。该命令不提交、推送、合并或部署项目。
