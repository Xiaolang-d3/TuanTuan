---
name: tuantuan-deploy
description: 核实和维护团团的 GitHub CI/CD 与生产部署（xiaocheng.online）；适用于发布失败排查、部署状态核对与恢复，不用于普通功能开发或桌面应用打包。本文档记录的 Mac + Cloudflare 流程已失效，使用前先核实线上实际形态。
---

# 团团持续部署

> **现状与本文档不一致，2026-12-01 核实**：线上实测为腾讯云轻量应用服务器（实例 `damhh1d8`）+ Ubuntu + nginx 1.28.3 反向代理，域名 NS 为 `gym.dnspod.net` / `cracker.dnspod.net`（DNSPod），响应头无 `cf-ray`，未经 Cloudflare 代理。`/health` 的 `instance_id` 形如 `tencent-lhins-<实例>-ci-<40 位 SHA>-<时间戳>-<随机>`，而 `scripts/deployment.py:161` 注入的是纯 40 位 SHA、`:205` 的健康检查要求 `instance_id` 与该 SHA 精确相等——若生产真在跑这段逻辑，每次部署都会判定失败并回滚，可见线上切换由本仓库之外的机制执行。
>
> **线上切换是人工触发的，候选包不会自动上线**（2026-12-01 查本机发布记录核实）。运维在自己电脑上打开独立的部署工具（桌面「团团 · 部署中心」，项目不在本仓库），它通过 SSH 连生产服务器，查当前线上版本与 GitHub `main`，下载并校验该提交的候选包，经确认后提交给服务器上的发布程序，由后者执行备份、解包、切换与健康检查。合入 `main` 只是让候选包就绪，不代表已上线——必须查 `/health` 的 `instance_id`。
>
> 服务器上的发布程序 `/opt/tuantuan/admin/` 是 `scripts/deployment.py` 的独立旧副本（含 systemd 分支、`nginx` 取代隧道的适配层），**不随本仓库更新**。因此改动 `bundle` 打包的路径集合时，必须同步它的解包白名单，否则部署会失败回滚：2026-12-01 `0da5fe7` 往包里加了 `admin/dist`，服务器那份白名单不认，连续两次部署都以 `RuntimeError: Unexpected release file` 失败（线上回滚保持 `8400430`），已在服务器上补齐白名单后恢复。
>
> 下文的 Mac + launchd + Cloudflare 固定隧道流程，以及 `scripts/deployment.py` 的 `once` / `install-service` / `activate`（`:521` 处 `sys.platform != "darwin"` 直接拒绝运行）均不反映线上，不要照其操作生产；CD 使用的 `bundle` 子命令平台无关，不受此限。补齐实际部署实现的位置后再更新本文档。

以下为历史实现：GitHub main 推送通过 CI 后，由 GitHub 托管 runner 打包，Mac 每分钟拉取对应提交的发布包并切换服务。其中 Mac、launchd 和「定时自动拉取」都已停用；现在仍在运行的只有「CD 发布候选包」这一半，取包与切换改由运维用独立的桌面部署工具手动完成。

## 定位与约定

- 先定位当前团团 Git 仓库并验证远程地址；部署根目录与源码仓库分别确认，不在其他工作区提交应用代码。
- GitHub：`Xiaolang-d3/TuanTuan`，生产分支 `main`。遵循仓库 AGENTS.md 和 CONTRIBUTING.md，走 PR 与 CI，不强推或绕过失败检查。
- 公网：`https://xiaocheng.online`；沿用当前已配置的固定隧道，按实际状态核实回源地址，不重建健康隧道。
- 实现入口：`scripts/deployment.py`、`.github/workflows/cd.yml`。首次启用、恢复或迁移前读取应用仓库的 `docs/continuous-deployment.md`；项目不在当前工作区时先定位，不猜测脚本内容。
- 用户已选择用户自带模型密钥。部署不创建新模型密钥、不导入运营者 .env、GitHub 令牌或个人凭证；保持用户数据目录和凭证引用稳定。
- 用户要求网页操作在前台可见，涉及云服务商控制台、DNS 或 GitHub 网页设置时遵守此偏好。

## 首次配置

1. 检查 Git 状态、CI/CD 文件、现有应用启动方式和真实数据目录。当前在线实例可能是手动带 reload 的进程；不要按端口批量杀进程。核实数据库、附件、头像和钥匙串引用的保留要求。
2. 核实 GitHub 工作流和权限。CLI 认证失效时使用可用的 GitHub 连接器，不读取或打印令牌。变更发到功能分支与 PR；合入默认分支后 workflow_run CD 才生效。
3. 公开仓库使用 GitHub 托管 runner 打包，不在日常 Mac 注册通用 self-hosted runner。仅同仓库 main 的成功 push CI 可发布 `deploy-<完整 SHA>`。
4. 依文档先生成禁用状态的 Mac 配置和 plist。检查目录、解释器、端口、当前运行用户及迁移步骤；数据目录固定在发布目录之外，不能为部署重置它。
5. 受控停机并停止已确认归属的旧进程后，再启用服务。共享数据目录必须没有其他写入者；不满足时报告具体阻塞，不抢占端口。
6. 首个真实发布包通过预检、启动并可通过域名访问后，才宣称自动部署启用。仅创建文件或 PR 不算启用；CD 完成也不代表公众注册与凭证存储已完成上线加固。

## 日常更新与排障

- 用 `python scripts/deployment.py status --root <部署根目录>` 核实当前 SHA、最近成功和失败；再核对 GitHub CI/CD 和公网 /health 的 instance_id。检查登录、品牌图片与业务认证。
- 没有新版本时保持安静；CI 失败、发布包未生成或 Mac 离线时保留当前版本。失败 SHA 不反复重试；修复原因后用 `once --retry` 明确重试。
- 正式域名继续使用既有固定隧道，不启动临时 Quick Tunnel。
- 只管理本部署服务的准确 launchd label。不要为试修轮换隧道令牌、重置 DNS、读取钥匙串内容或删除旧发布包。
- 修改技能不等于授权推送无关未提交代码。按当前用户授权完成发布；保留工作区修改，不 reset/clean 共享仓库。

## 恢复与迁移

- 激活失败且仍在维护状态时，脚本恢复切换前快照和旧版，再解除维护。
- 新版开始接收用户写入后，不能直接恢复旧数据快照。先停写、另备份最新数据并评估 schema 兼容；涉及丢失已接受写入时明确说明取舍，不无限回滚。
- Windows 要另配运行适配；本安装器只支持 macOS launchd。钥匙串凭证不能只复制数据库迁移。

完成时简述已实现与已启用的区别、PR或运行链接、当前/目标 SHA、验证结果和剩余的一次性配置。日志和截图放被忽略的输出目录，不上传用户资料或凭证。
