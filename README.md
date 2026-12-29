<div align="center">
  <img src="frontend/public/tuantuan-mark.svg" alt="团团 TuanTuan Logo" width="72" height="72" />

# 团团 (TuanTuan)

### 把对话直接变成可编辑的 PPT、质检过的图片和有据可查的文档

开源、本地优先的智能工作台 —— 从想法出发，在可控的推理与隐私边界内，直接交付拿来就能用的成果。

[![CI](https://github.com/Xiaolang-d3/TuanTuan/actions/workflows/ci.yml/badge.svg)](https://github.com/Xiaolang-d3/TuanTuan/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/github/license/Xiaolang-d3/TuanTuan?color=blue)](LICENSE)
![Python](https://img.shields.io/badge/Python-3.11+-3776AB?logo=python&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
[![Community Standards](https://img.shields.io/badge/Community-Standards-2ea44f?logo=github)](https://github.com/Xiaolang-d3/TuanTuan/community)

<p>
  <a href="#为什么做团团">产品定位</a> ·
  <a href="#核心能力">核心能力</a> ·
  <a href="#系统架构">系统架构</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#agent-evals">Agent Evals</a> ·
  <a href="#参与贡献与交流">参与贡献</a>
</p>

</div>

---

## 为什么做团团？

开源 AI 对话工具已经很多，但大部分停留在「流式吐出一段 Markdown」——真要交付汇报 PPT、精修配图或有依据的调研文档，依然要反复复制粘贴到其他软件，且联网查证与本地私密资料混用时往往缺乏清晰边界。

团团围绕 **「交付可用成品」** 与 **「过程可控可信」** 设计，不做重型流程画布，也不做单纯的套壳聊天框：

| 维度 | 通用开源 Chat UI | 重型 AI 编排平台 | **团团 (TuanTuan)** |
| :--- | :--- | :--- | :--- |
| **交付形态** | Markdown 文本为主，需二次排版 | 偏工作流节点或 API 输出 | **校验可编辑的 `.pptx`、质检图片、多版本文档（DOCX/PDF）与图表** |
| **过程透明度** | 常见单轮黑盒等待 | 依赖开发者预先编排日志 | **5 阶段执行进度 + 检索证据核对 + 信息缺口明示** |
| **资料与隐私** | 联网与本地资料混发较常见 | 需自行搭建网关与隔离节点 | **混用本地资料联网前出站授权确认 + 原文引用定位 + 可编辑自动记忆** |
| **模型与成本** | 单对话通常绑定单一模型 | 需逐节点配置模型参数 | **按用途路由**（主对话 / 看图 / 生图 / 阶段 / 备用）+ **重任务防重复计费** |
| **部署门槛** | 轻量，部分需外接向量库 | 通常需多容器集群运维 | **单机内置 SQLite-vec 开箱即用，同时支持多用户托管后台与 SSRF 防护** |

---

## 核心能力

### 1. 面向交付的创作与作品空间
- **PPT Master（可编辑演示文稿）**：支持「需求与风格确认 → 后台生成 → 逐页预览 → 下载 PPTX」完整链路，并提供普通对话快捷制作入口；下载前自动校验文件可解析性、页数及计划文字的可编辑性。
- **对话生图与图片工作台**：支持在对话内直接文生图、参考图生图及“更明亮 / 局部修改 / 再来一张”等自然语言多轮精修，也可进入独立图片工作台按次指定模型与画幅；成图自动质检主体、构图与画面文字，支持断线恢复并避免任务状态不明时重复扣费。
- **文档 Artifacts 与数据可视化**：生成结果可保存为带版本管理的可编辑文档，支持离线导出 **DOCX / PDF**，代码块与 **ECharts / Mermaid / 思维导图** 可单独阅读与导出。
- **我的作品（`#/works`）**：集中聚合已生成图片（原比例紧凑拼贴画廊）、PPTX 制作记录与独立存档定稿，支持下载原图或回溯原对话。

### 2. 过程透明、可核对的智能体对话
- **5 阶段执行流与主动核对**：基于 **AG-UI** 协议实时呈现 **分析 → 规划 → 执行 → 核对 → 交付** 进度与当前等待状态；只读研究与联网简报任务会先规划待查问题，交付前核对用户要求与证据，发现缺口自动补查或**如实说明待核实项**。
- **出站隐私确认门禁**：本地资料库与附件默认留存本机；当任务需要**混用本地资料与联网搜索**（Tavily / AgentSearch），或跨服务改图发送原图前，系统会先征求明确授权后再放行。
- **后端离线语音与项目归组**：前端采集流式音频，由后端 **FunASR ONNX** 实时转写回传预览；对话历史支持按项目归组、消息编辑重发与断线恢复。

### 3. 低负担的本地文件库与自动记忆
- **上传即用的本地文件库**：支持 DOCX / PDF 正文与表格解析及可选 OCR，经 **FastEmbed 中文 BGE**（`BAAI/bge-small-zh-v1.5`）写入 `sqlite-vec`；支持文件夹管理、收藏、回收站与文档级隐私标记，回答直接附带原文引用定位。
- **低打扰的自动对话记忆**：对话完成后按设置异步提取并语义去重合并记忆；无需繁琐的事前逐条审批，可在「设置 → 记忆」随时查看、修改、新增规则或一键清空。

### 4. 工作台、技能中心与生态扩展
- **工作台首页**：聚合快捷任务发起与 AI 行业资讯、开源仓库及模型榜单（支持 Artificial Analysis Data API），可直接一键转为对话分析或存入文件库。
- **技能中心与 MCP 扩展**：内置 **PPT Master** 与 **生图与改图** 技能，支持导入自定义 `SKILL.md` / 压缩包技能与配置 **MCP** 工具服务；可选接入微信 Bot 频道，并配套独立仓库维护的 **Tauri 2 + Rust** 桌面端。

### 5. 多模型编排与托管级安全边界
- **按用途精细路由**：兼容 OpenAI 接口、Anthropic / Gemini / Ollama 适配器与 **LiteLLM**，可分别配置主对话、图像理解、图片生成、推理阶段与备用模型，并记录用量与成本；本地版支持通过 OpenAI 官方授权连接 **ChatGPT 订阅**。
- **单机与托管双形态**：单机默认仅监听 `127.0.0.1`、本地账户哈希存储；托管模式（`TUANTUAN_DEPLOYMENT_MODE=hosted`）启用挂载于 `/console` 的独立管理后台（`admin/`），提供 Fernet 主密钥加密、公网模型端点 DNS 校验与 IP 固定（防内网 SSRF 与重定向绕过），附件支持切换私有 **MinIO** 或 **腾讯云 COS**。

---

## 系统架构

[智能体架构基线与演进计划](backend/AGENT_ARCHITECTURE.md)记录当前执行路径、模块职责、四项 P0 目标及验收依据。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/project-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/project-architecture-light.svg">
  <img alt="团团 (TuanTuan) 系统架构" src="assets/project-architecture-light.svg">
</picture>

---

## 快速开始

> 单机开发与使用内置 SQLite + `sqlite-vec`、本地文件存储与 FunASR 语音引擎，无需额外启动外部数据库或向量中间件；准备 **Python 3.11+** 与 **Node.js 20+** 即可运行。

### 1. 克隆仓库

```bash
git clone https://github.com/Xiaolang-d3/TuanTuan.git
cd TuanTuan
```

可选：复制 [`backend/.env.example`](backend/.env.example) 为 `backend/.env` 配置环境变量（也可以启动后直接在页面「模型设置」中填写接口与 API Key）。

### 2. 启动本地前后端

**macOS / Linux：**

```bash
./scripts/dev.sh
# 停止服务：./scripts/stop-dev.sh
```

**Windows（PowerShell 分开启动后端与前端）：**

```powershell
# 终端 1：启动后端 (http://127.0.0.1:8000)
cd backend
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements-dev-lock.txt
python -m app.server app.main:app --host 127.0.0.1 --port 8000

# 终端 2：启动前端 (http://127.0.0.1:5173)
cd frontend
npm install
npm run dev
```

### 3. 初始化与使用

1. 打开浏览器访问 `http://127.0.0.1:5173`，首次进入按引导创建本地管理员账户。
2. 进入 **设置 → 模型** 配置至少一个文本模型（OpenAI 兼容接口或本机授权 ChatGPT 订阅）。
3. 返回工作台或对话页即可开始检索资料、生成图表/长文、生图改图或制作可编辑 PPT。

<details>
<summary>⚙️ 可选配置与生产部署（联网搜索、对象存储、部署手册）</summary>

- **联网搜索**：在 `backend/.env` 中开启 `WEB_RESEARCH_ENABLED=true`，配置 `TAVILY_API_KEY` 或本地 `AGENT_SEARCH_BASE_URL` 后重启后端。
- **对象存储**：默认保存本地磁盘；可选启用私有 MinIO（见 [`backend/docker-compose.minio.yml`](backend/docker-compose.minio.yml)）或腾讯云 COS。
- **管理后台**：构建 `admin/` 后由后端挂载在 `/console`（需开启托管或配置对应管理权限）。
- **生产发布与恢复**：详见 [部署维护手册](.github/skills/tuantuan-deploy/SKILL.md)，操作前请先阅读手册顶部的核实说明。

</details>

---

## 技术栈与项目结构

| 模块 | 技术选型 |
| :--- | :--- |
| **前端工作台** | React 19、TypeScript、Vite、assistant-ui、AG-UI Client、ECharts、Mermaid、PDF.js |
| **后端与智能体** | Python 3.11+、FastAPI、Uvicorn、Pydantic、LiteLLM、OpenAI SDK、FunASR ONNX |
| **存储与检索** | SQLite、`sqlite-vec`、FastEmbed（中文 BGE），附件支持本地磁盘 / MinIO / 腾讯云 COS |
| **管理端 & 桌面端** | 独立管理后台（`admin/`），以及独立仓库维护的 Tauri 2 + Rust 桌面客户端 |
| **质量与验收** | `pytest`（含离线评测用例）、Vitest、Playwright E2E |

<details>
<summary>📁 查看仓库目录结构</summary>

```text
TuanTuan/
├── .github/             # GitHub Actions CI/CD、Release 与运维手册
├── admin/               # 平台模型与用量管理后台 (/console)
├── assets/              # 文档与系统架构视觉资源
├── backend/             # FastAPI 后端、Agent 内核、PPT/文档引擎与语音服务
│   ├── app/             # 核心业务、模型路由、文件库、记忆与扩展
│   ├── evals/           # Agent 离线与模型级回归评测框架
│   ├── scripts/         # 依赖安装、检查与构建脚本
│   └── tests/           # pytest 单元测试与 eval_cases
├── frontend/            # React 19 工作台前端
│   ├── src/             # 工作台、对话、作品集、文件库、技能中心与设置
│   ├── public/          # 品牌标志与静态资源
│   └── e2e/             # Playwright 浏览器端到端验收
└── scripts/             # dev.sh / stop-dev.sh 与发布辅助脚本
```

</details>

---

## Agent Evals

团团内置独立的 Agent 评测框架，支持在**完全离线（子进程隔离 + 临时 SQLite + 固定夹具）**或显式授权与预算受控的 **`model` 模式**下回归验证任务路由、工具调用及 PPTX/图片交付质量：

```bash
cd backend
python -m evals run --suite smoke --mode offline        # 运行核心冒烟集
python -m evals compare <BASELINE_ID> <CANDIDATE_ID>    # 对比两次运行差异
```

> `regression` / `full` 套件、基线管理（`baseline create` / `--accept`）、`model` 模式预算控制与新增测试用例规范详见 [Agent Evals 使用文档](backend/evals/README.md)。

---

## 参与贡献与交流

欢迎提交 Issue、建议新场景或直接发起 Pull Request：

- 📖 [贡献指南](CONTRIBUTING.md) · 📝 [更新日志](CHANGELOG.md) · 🔒 [安全政策](SECURITY.md)
- 🐛 [问题反馈与功能建议](https://github.com/Xiaolang-d3/TuanTuan/issues/new/choose)
- 💬 [加入团团官方 QQ 交流群](https://qm.qq.com/q/s8FpW2CnHa)

## 许可证

本项目基于 [MIT License](LICENSE) 开源。如果团团对你的日常工作有帮助，欢迎点亮一颗 **Star** ⭐！
