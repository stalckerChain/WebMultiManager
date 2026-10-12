# API MultiManager Server

**状态：** 不稳定 / 尚未实现

Server API 尚未稳定/实现。目标前缀 `/api/v1` 取自 [TS.md](../TS.md)。Endpoints 只有在代码和测试同时出现时才会出现在本文档中。

俄语 [API.md](API.md) 是主要文档。旧 desktop API 归档在 [legacy API](legacy/desktop/docs/API.zh.md)，不是受支持的 server contract。

目标架构参见 [TS.md](../TS.md)。

## Profile data KV（WMM-20261013-01）

每个 profile 的不透明键值存储，用于 automation state。runtime 以规范 JSON
（parse + `JSON.stringify`）逐字节存储该值，从不解释它。唯一消费者是
automation-v1 执行器：通过注入任务 `context.json`（字段 `profileData`，
已解析的 JSON，从未写入时为 `null`）读取该值；写入仅通过下面的 Bearer API。
仅限 `/api/internal/*`；control-plane `/api/v1` 不扩展；无 GUI；无列表接口。
无 localhost guard（与 MM 的有意偏差：wmm 所有 internal 路由仅依赖全局
Bearer 认证）。

| 方法/路径 | 成功 | 错误 |
|---|---|---|
| `GET /api/internal/profile-data/:profileId` | 200 `{profile_id, value, updated_at}` | 401 无 Bearer/错误 Bearer；404 `NOT_FOUND`（无 profile）；404 `NO_DATA`（无行） |
| `PUT /api/internal/profile-data/:profileId` `{value}` | 200 `{profile_id, updated_at}` | 401；404 `NOT_FOUND`；400 `BAD_REQUEST`（缺少 `value` 键 / 非对象 body）；400 `VALUE_TOO_LARGE` |
| `DELETE /api/internal/profile-data/:profileId` | 204 空 | 401；404 `NOT_FOUND`；404 `NO_DATA` |

- `value` 可为任意 JSON 类型（对象/数组/字符串/数字/布尔/显式 `null`）；
  缺少自身 `value` 键 → 400。限制为规范 JSON 的 262144 UTF-8 字节，
  否则 `400 VALUE_TOO_LARGE`（按字节精确检查）。
- PUT 响应从不包含该值；PUT 日志仅包含 `{profileId, size}`。
- 删除 profile 会级联删除该行（`ON DELETE CASCADE`）。
- 严禁在值中存放 automation 密钥（钱包/令牌）（文档化禁令，TS §10.5/§12）。
  子 Python 进程从不获得 Bearer 令牌 —— 读取仅通过 `context.json` 注入完成。
