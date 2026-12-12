# 演进记录

> 一次性记录不再单独存档。这里只保留**时间线**与**关键决策**，细节已被 `design/`、`subsystems/`、`operations/` 吸收；原始轮次评审已删除（历史价值 = 结论，结论已进现行文档）。

## 时间线（2026-12）

| 日期  | 里程碑                                                                                             |
| ----- | -------------------------------------------------------------------------------------------------- |
| 12-03 | 定下 TypeScript 单仓、SQLite 单库、接口层（capability/tier/降级）三件事；首批 A 股数据接口联网实测 |
| 12-03 | 数据包 `.epochpack` v1（symbol-major）→ v2（day-major 列式）；端侧安装与 prune                     |
| 12-04 | 真实 A 股清单与 2026 日线回填，合成数据逐步替换；分时/分钟 K 线接入                                |
| 12-04 | 个股详情页（分时 + 日 K + 档案 + 公告）；市场观察台与控制台页面                                    |
| 12-04 | PIT/as-of 快照、可复现登记、审计日志、策略生命周期表                                               |
| 12-04 | 6 角色 Agent 团队（含 factChecker / portfolioManager 与少数派记录）                                |
| 12-05 | GATE 02/03 落库与晋级、KILL SWITCH 运行时、归因接线、角色权限分级                                  |
| 12-05 | 沙箱收紧、告警通道、构建版本与 dataQuality 冻结；HK/US 真实行情与真实 1h                           |
| 12-05 | 文档重组：四层结构 + 机器可执行的文档检查；删除全部轮次记录                                        |

## 关键决策（为什么是现在这样）

| 决策                               | 理由                                                   | 现行文档                                                       |
| ---------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------- |
| 全端 SQLite 单库                   | PGlite 多进程会损坏；单库让脚本/API/端侧共享同一份数据 | [design/database.md](./design/database.md)                     |
| 业务只依赖 capability              | 付费源替换时不动业务代码                               | [design/vendor-abstraction.md](./design/vendor-abstraction.md) |
| tier 只降不升 + 人工 pin           | 自动升级会在 WAF 恢复瞬间引发请求风暴                  | [operations/tier-policy.md](./operations/tier-policy.md)       |
| 主机级限速/熔断                    | 东财在 130–150 次突发请求后整域封禁本机出口            | [operations/crawl-policy.md](./operations/crawl-policy.md)     |
| PIT 用 `ingested_at` + 快照        | 没有到达时间就无法证明「当时可知」                     | [subsystems/pit-snapshot.md](./subsystems/pit-snapshot.md)     |
| 闸门只升不降                       | 降级需要人工判断，不能由通过率自动触发                 | [subsystems/gates.md](./subsystems/gates.md)                   |
| KILL SWITCH 用 423、需具名人工解冻 | 冻结是运维事件，不能自动恢复                           | [subsystems/risk.md](./subsystems/risk.md)                     |
| 归因标注「近似 Brinson」           | 没有行业分类与成分权重，不假装标准方法                 | [subsystems/attribution.md](./subsystems/attribution.md)       |
| 模型路由默认 off                   | 先保证行为不变，再灰度开启                             | [subsystems/model-routing.md](./subsystems/model-routing.md)   |

## 已废弃的做法（不要再引入）

- 每轮写一份 `mN-review.md`：结论进现行文档，过程进 commit/对话即可。
- 把探针报告、基准 JSON 放进散文目录：机器产物统一放 `data/`。
- 为单个任务新建文档：更新对应 `subsystems/*.md`。
- 手抄源码里的常量到文档：文档写口径与阈值来源，数值以代码/`data/` 为准。
