# MultiManager Server

**状态：** 早期开发 / 架构与迁移阶段

**目标平台：** Linux only

**Phase 0：** 概念已验证 (`PASS / GO`)

MultiManager Server 是基于 desktop MultiManager 源代码的新独立项目。
通过 Web 界面远程管理 CloakBrowser 反检测浏览器并执行可信自动化。

## 重要说明

本仓库暂时包含继承的 desktop 代码（Electron、Multi-Control、OS hooks、
window arranger）。这些代码将通过专门任务删除，**不属于目标产品**。

Desktop 文档保存在 [docs/legacy/](docs/legacy/README.md)，仅供参考。

## 文档

- 俄语 [README.md](README.md) 和 [TS.md](TS.md) 是当前主要文档
- [docs/history/](docs/history/README.md) — 研究与 Phase 0 材料
- [docs/legacy/](docs/legacy/README.md) — 归档 desktop 文档

## 当前状态

- Server quick start 尚不可用
- 稳定 API 尚未实现
- Production deployment 尚未实现
- 目标架构参见 [TS.md](TS.md)
