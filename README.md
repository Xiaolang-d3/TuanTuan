<div align="center">
  <img src="frontend/public/tuantuan-logo.png" alt="团团 Logo" width="88" height="88" />

# 团团 · 智能工作伙伴

**理解你的想法，帮你把事情做好。**

[![CI](https://github.com/Xiaolang-d3/TuanTuan/actions/workflows/ci.yml/badge.svg)](https://github.com/Xiaolang-d3/TuanTuan/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/Xiaolang-d3/TuanTuan?color=blue)](LICENSE)
[![Community Standards](https://img.shields.io/badge/Community-Standards-blue)](https://github.com/Xiaolang-d3/TuanTuan/community)

</div>

## 项目架构

![团团项目架构：用户通过对话提出任务，团团理解需求并按需使用资料、模型和工具，最后交付回答、文档、演示文稿或图片。](assets/project-architecture.svg)

从对话开始，团团理解你的需求，按需查阅资料、使用工具，再把回答和成果带回给你。

## 技术栈

- **前端**：React 19、TypeScript、Vite、assistant-ui
- **后端**：Python 3.11+、FastAPI、Uvicorn、Pydantic、LiteLLM、OpenAI SDK
- **桌面端**：Tauri 2、Rust
- **数据与存储**：SQLite、sqlite-vec，附件默认存本地磁盘，可选 MinIO 或腾讯云 COS
- **测试**：pytest、Vitest、Playwright

## 项目结构

```text
TuanTuan/
├── .github/             # GitHub 协作与自动化
│   ├── workflows/       # CI、CD 和版本发布
│   └── skills/          # 部署核实与维护手册
├── backend/             # FastAPI 与业务逻辑
│   ├── app/
│   ├── tests/
│   │   └── eval_cases/  # Agent 离线评测用例，随 pytest 运行
│   └── scripts/         # 后端依赖安装、检查和构建工具
├── frontend/            # React 前端
│   ├── src/
│   ├── public/
│   └── e2e/             # Playwright 浏览器验收
└── scripts/             # 本地启动、停止入口与 CI/CD 辅助脚本
```

## 快速开始

```bash
./scripts/dev.sh
```

本地启动前后端；配置示例见 [`backend/.env.example`](backend/.env.example)，停止服务使用 `./scripts/stop-dev.sh`。本地启动不需要 Docker；使用可选 MinIO 时，按配置示例启动 [Compose 配置](backend/docker-compose.minio.yml)。生产发布和恢复参见[部署维护手册](.github/skills/tuantuan-deploy/SKILL.md)，其中记录了线上形态与仓库脚本的差异，操作前先看手册顶部的核实说明。

## Agent Evals

默认离线，使用独立 Python 子进程、临时 SQLite 工作区和固定 Provider、工具回执。JSON 与 Markdown 报告、模型评估配置、基线审阅和新增案例方法见 [Agent Evals 使用文档](backend/evals/README.md)。

```bash
cd backend
python -m evals run --suite smoke --mode offline
python -m evals run --suite regression --mode offline
python -m evals run --suite full --mode offline
python -m evals run --case chat-image-neon-detail --mode offline
python -m evals report <RUN_ID>
python -m evals compare <BASELINE_ID> <CANDIDATE_ID>
python -m evals baseline create <RUN_ID> --name observed-2026-12-08
```

报告和基线保存在 `output/evals/`（被 Git 忽略）。新建基线默认未认可；用 `--accept` 时必须完成当前关键断言门禁，并且创建文件名不可覆盖。用 `--baseline <已接受基线 ID>` 执行同套件逐样本回归比较，缺失样本、关键断言失败和不可比输入会阻断门禁。先独立审阅结果后再认可基线，不能自动覆盖旧数据。

如需 `model` 模式，先准备明确设置 `authorized: true`、`test_only: true`、`max_call_cost_usd` 和每阶段模型/单价上限的兼容接口 JSON；将凭据放在本机环境变量，使用 `python -m evals run --mode model --provider-config <本地配置.json> --authorize-external --budget-limit <USD> --max-calls <N>` 显式授权。工具回执仍使用固定夹具；LLM Judge 需另设只读模型配置并用 `--judge-config <本地Judge配置.json>` 启用。报告记录 model 与 Judge 独立成本。模型版本不能固定时、定价缺失、预算不足或外部端点不符合要求都会显式拒绝。没有可信专用服务端费用预留适配器时，`live` 模式会拒绝执行；本项目没有可安全授权生产业务账户的 live 执行桥。请勿在评估资料中填生产用户内容或凭据。

新增用例：在 `backend/evals/datasets/*.json` 追加具有唯一 `case_id`、`provenance`、至少一项确定性 `assertions` 的版本化数据。模型响应使用 `responses` 固定生产 Runtime 阶段；工具回执用 `fixtures.tools.<工具名>`，仅按部分参数匹配，因此不约束合法步骤的全部顺序。文件、图片、PPTX 应用 `entry: "chat"` 执行正式 `/ag-ui` 路由；Completion Verifier 对照用 `entry: "verifier"`。用 `tags: ["smoke"]` 标记快速核心集；历史缺陷标注来源或提交。数据 schema/断言类型不支持即拒绝，不静默跳过。`modes: ["offline", "model"]` 仅表示可在对应夹具模式运行，不代表离线成功率可推断真实模型能力。

## 参与贡献

- [贡献指南](CONTRIBUTING.md) · [变更记录](CHANGELOG.md) · [安全政策](SECURITY.md)
- [问题反馈与功能建议](https://github.com/Xiaolang-d3/TuanTuan/issues/new/choose)

## 许可证

[MIT License](LICENSE)
