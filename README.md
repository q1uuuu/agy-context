# Antigravity Context & Token Inspector (`agy-context`)

<p align="center">
  <img src="assets/logo.svg" alt="agy-context Logo" width="96" height="96" style="vertical-align: middle;">
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache 2.0"></a>
  <a href="https://github.com/q1uuuu/agy-context/releases"><img src="https://img.shields.io/github/v/release/q1uuuu/agy-context?color=blue&logo=github" alt="Release"></a>
  <a href="https://github.com/q1uuuu/agy-context"><img src="https://img.shields.io/badge/Platform-Google_Antigravity-000000.svg?logo=google" alt="Platform"></a>
  <a href="https://github.com/q1uuuu/agy-context"><img src="https://img.shields.io/badge/Architecture-Sidecar%20%2B%20MCP%20App-6366f1.svg" alt="Architecture"></a>
  <a href="https://github.com/q1uuuu/agy-context"><img src="https://img.shields.io/badge/Node.js-%3E%3D18.0-339933.svg?logo=node.js" alt="Node.js"></a>
</p>

专为 **Google Antigravity** 打造的高性能上下文深度诊断、多任务进度实时追踪、Token 账单大盘与上下文窗口解锁插件。

双核驱动设计：
1. **左侧边栏全屏大看板（MCP App）**：365 天活跃热力图、多任务多会话实时追踪与未读进度通知、全局 Token 与模型费用多维穿透、多账号额度矩阵与快照切换、桌面/CLI 上下文窗口一键解锁。
2. **右侧辅助栏（Auxiliary Pane Sidecar）**：常驻运行，零提示词开销，精准诊断当前会话的上下文占用、三维/四维构成分布、轮次演进增长曲线与压缩裁剪标记。

---

> ### English Overview
> **Antigravity Context & Token Inspector** (`agy-context`) is a zero-prompt-overhead diagnostic and management suite engineered for Google Antigravity. It features a dual-surface architecture:
> - **Full-Page MCP App Dashboard (Left Sidebar)**: 365-day activity commit-style heatmap, real-time multi-task and subagent Kanban monitor with unread progress tracking, global multi-interval token & cost analytics aligned with OpenRouter rates, multi-account snapshot & quota matrix, and cross-platform context window unlocker.
> - **Auxiliary Pane Sidecar (Right Sidebar)**: Single-session context inspector with official Language Server telemetry, streaming performance stats (TTFT / throughput), step-by-step context velocity curve with peak/compaction events, and one-click in-place OTA updates.

---

## 📸 界面实机演示 (Screenshots Showcase)

### 1. 全屏主看板（左侧边栏 MCP App Dashboard）

````carousel
![汇总大看板（明亮模式）](assets/screenshots/dash-overview.png)
<!-- slide -->
![汇总大看板（暗色模式）](assets/screenshots/dash-overview-dark.png)
<!-- slide -->
![多任务实时监控看板](assets/screenshots/dash-tasks.png)
<!-- slide -->
![多任务实时监控看板（暗色模式）](assets/screenshots/dash-tasks-dark.png)
<!-- slide -->
![全局 Token 与费用分析大盘](assets/screenshots/dash-analytics.png)
<!-- slide -->
![模型费用占比分布视图](assets/screenshots/dash-analytics-cost.png)
<!-- slide -->
![会话诊断与历史演进回溯](assets/screenshots/dash-sessions.png)
<!-- slide -->
![多账号额度与快照管理](assets/screenshots/dash-accounts.png)
<!-- slide -->
![上下文门禁解锁与系统升级](assets/screenshots/dash-system.png)
````

<p align="center">
  <img src="assets/screenshots/dash-overview.png" alt="汇总大看板" width="100%">
</p>
<p align="center">
  <em>图 1：左侧边栏 MCP App 汇总大看板 —— 365 天活跃热力图、实时任务动态、月度消耗趋势与年度 Top 5 模型分布</em>
</p>

<table width="100%">
  <tr>
    <td width="50%" align="center"><b>多任务实时监控看板</b></td>
    <td width="50%" align="center"><b>全局用量与费用分析大盘</b></td>
  </tr>
  <tr>
    <td><img src="assets/screenshots/dash-tasks.png" alt="多任务实时监控看板"></td>
    <td><img src="assets/screenshots/dash-analytics.png" alt="全局用量与费用分析大盘"></td>
  </tr>
  <tr>
    <td align="center"><em>实时捕捉后台运行中任务、子代理进度、未读会话与一键跨会话跳转</em></td>
    <td align="center"><em>支持多周期切换、分时/分天柱状图交互、Prompt 缓存命中率与单模型消耗核算</em></td>
  </tr>
  <tr>
    <td width="50%" align="center"><b>多账号额度与快照切换</b></td>
    <td width="50%" align="center"><b>上下文门禁解锁与系统管理</b></td>
  </tr>
  <tr>
    <td><img src="assets/screenshots/dash-accounts.png" alt="多账号额度与快照切换"></td>
    <td><img src="assets/screenshots/dash-system.png" alt="上下文门禁解锁与系统管理"></td>
  </tr>
  <tr>
    <td align="center"><em>直观展示 5 小时 / 每周重置倒计时、各账号额度快照矩阵与一键无感切换</em></td>
    <td align="center"><em>突破 256K 隐式上限、多档位上下文预设 (`256K`/`512K`/`900K`) 与在线 OTA 热升级</em></td>
  </tr>
</table>

---

### 2. 右侧常驻侧边栏（Auxiliary Pane Sidecar）

<table width="100%">
  <tr>
    <td width="33%" align="center"><b>会话演进轨迹与压缩标记</b></td>
    <td width="33%" align="center"><b>三维/四维构成与工具分布</b></td>
    <td width="33%" align="center"><b>快捷账号额度与一键 OTA 升级</b></td>
  </tr>
  <tr>
    <td valign="top"><img src="assets/screenshots/side-session.png" alt="会话演进轨迹"></td>
    <td valign="top"><img src="assets/screenshots/side-breakdown.png" alt="构成明细与工具分布"></td>
    <td valign="top"><img src="assets/screenshots/side-update.png" alt="版本更新与热升级"></td>
  </tr>
  <tr>
    <td align="center"><em>环形窗口水位指示、演进曲线与压缩点定位</em></td>
    <td align="center"><em>System Prompt、Tools、Chat 细分与工具频次统计</em></td>
    <td align="center"><em>在线拉取 Release Notes，一键跨平台无感热重载</em></td>
  </tr>
</table>

---

## ⚡ 核心能力 (Key Features)

### 1. 左侧边栏全屏大看板 (MCP App Dashboard)
* **365 天活跃热力图 (Activity Heatmap)**：
  - 自动扫描本机全部会话归档库，绘制 GitHub 风格的 365 天单色热力格，实时统计连续活跃天数、最长连续天数、活跃日均消耗与年度总 Token。
  - 鼠标悬停任意格子可查看当日生成次数、输入/输出 Token、Prompt 缓存命中率与核算费用。
* **多任务监控看板 (Multi-Task Monitor Kanban)**：
  - 实时抓取所有正在运行的任务会话、当前执行步骤（`steps`）、当前聚焦目标（`focus`）、子代理并发（`subagents`）及单会话预估费用。
  - 独立「已完成·待查收」列，直观呈现已执行完毕但尚未审阅的会话，支持一键「跳转会话」或「标为已读」。
* **多时间维度全局用量分析 (Analytics)**：
  - 支持 **今天 / 昨天 / 近 3 天 / 近 7 天 / 近 30 天 / 自定义区间** 归档查询。
  - 8 项核心指标看板：总 Token、输入、输出、Prompt 缓存命中率、预估费用、首字延迟 (TTFT)、正文速度 (tok/s) 与平均输入规模。
  - 分时/分日交互柱状图、双视图（Token 用量占比 / Donut 费用环形占比）及全模型消耗明细表。
* **多账号额度矩阵与快照管理 (Accounts & Quota)**：
  - 自动提取当前账号的 **5 小时** 与 **每周 (Weekly)** 额度百分比、剩余比例及重置时间倒计时。
  - 本地快照安全存储已登录账号，支持自定义别名备注、额度状态一键刷新与平滑热切换。
* **上下文门禁解锁与预设管理 (System & Unlock)**：
  - 动态检测桌面端 Language Server 与 CLI 运行状态。
  - 支持 **`256K` (官方默认)**、**`512K` (均衡扩展)**、**`900K` (长上下文)** 档位切换，执行前自动 SHA-256 备份，随时一键完整还原。
  - 内置 OTA 检查，发现新版本可在看板内直接查看 Release Notes 并一键完成跨平台覆盖与热重载。

---

### 2. 右侧辅助侧边栏 (Auxiliary Pane Sidecar)
* **精确会话级上下文水线**：
  - 优先接入 Language Server 原生 RPC 遥测数据，不可用时自动无缝回退至本地 Transcript 计算。
  - 环形占用率仪表盘（`>60%` 警告 / `>80%` 危险），提供上下文健康度诊断。
* **流式性能指标条**：
  - 单行紧凑呈现当前会话的首字延迟（TTFT）、正文生成速度、总吞吐延迟与累计交互耗时。
* **上下文轮次演进曲线 (Token Velocity)**：
  - SVG 平滑折线图展示轮次增长斜率，自动识别并标出 **历史峰值**、**模型切换点** 与 **上下文自动压缩/裁剪节点**（附带缩减差值明细）。
* **构成明细与工具占比**：
  - 精确拆解系统提示词、工具定义、对话历史占比，并列出各内置 Tool（`read_file`、`run_command`、`edit_file` 等）的调用频次与体积估算。

---

## 🛠️ 运行环境要求 (Requirements)

* **宿主应用**：Google Antigravity
* **Node.js**：`>= 18.0`（插件运行时优先使用 Antigravity 内置 `node:sqlite`；独立终端运行时可选系统 `sqlite3`）
* **Python 3**：仅在使用「上下文窗口解锁」修改本地 Go 二进制时需要系统具备 `python3` / `python`

---

## 🚀 快速安装 (Quick Start)

克隆或下载解压本仓库后，在项目根目录下根据操作系统执行对应脚本：

### Windows (PowerShell)
```powershell
.\install.ps1
```

### macOS / Linux (Terminal)
```bash
chmod +x install.sh && ./install.sh
```

> **安装程序会自动完成**：
> 1. 本地存储路径、数据库与环境预检。
> 2. 将轻量运行时文件安装至全局插件目录（`~/.gemini/config/plugins/agy-context`）。
> 3. 自动在 `config.json` 中注册启用插件，并通知 Language Server 立即热拉起 Sidecar 与 MCP App 服务。

---

## 💡 如何唤出与使用

安装完成后，无需重启即可在 Antigravity 中通过以下方式打开：

1. **全屏主看板 (MCP App)**：
   - 在左侧侧边栏点击 **Context Inspector** 图标；
   - 或在任意会话输入或触发内置工具调用：`/mcp open_context_dashboard`。
2. **右侧辅助诊断栏 (Auxiliary Pane)**：
   - 点击 Antigravity 界面右上角 `...` 菜单 -> **`Extensions >`** -> 选择 **`Context Usage`**；
   - 或在会话内直接点击专属协议链接：`[⚡ 打开上下文监控看板](sidecar://agy-context/context-panel/)`。

---

## 💰 自定义模型计费单价 (可选)

插件内置了对齐 OpenRouter 的最新主流模型费率（覆盖 Gemini 4 Neon / Carbon / Argon / Hydrogen、Claude Sonnet/Opus 5.5 / 4.6、GPT-OSS 等）。如需覆盖单价或添加自定义私有模型，可创建或编辑 `~/.gemini/antigravity/pricing_config.json`（单位：USD / 1M tokens）：

```json
{
  "rates": {
    "gemini-4-neon": { "input": 3.00, "output": 15.00, "cached": 0.15 },
    "claude-sonnet-5-5-high": { "input": 3.00, "output": 15.00, "cached": 0.30 },
    "my-custom-model": { "input": 1.00, "output": 5.00, "cached": 0.10 }
  }
}
```

---

## 🗑️ 一键干净卸载

如果需要完整移除插件，可在本仓库或插件安装目录下运行卸载脚本：

* **Windows**：`.\uninstall.ps1`
* **macOS / Linux**：`./uninstall.sh`

> [!TIP]
> 若曾执行过「上下文窗口解锁」，建议在卸载前先在面板的系统页点击 **「还原备份」** 恢复官方原始二进制文件。

---

## 📄 License & 致谢

* **作者**: [q1u](https://github.com/q1uuuu)
* **代码仓库**: [https://github.com/q1uuuu/agy-context](https://github.com/q1uuuu/agy-context)
* **开源协议**: [Apache License 2.0](LICENSE)
* **交流与致谢**: 感谢 [Linuxdo](https://linux.do) 社区伙伴们的反馈与支持。
