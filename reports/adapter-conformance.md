# 取数形态一致性核对报告

> 证据来源：`node --test tests/adapters.test.ts` 实跑输出（36 tests / 36 pass / 0 fail）。
> 本报告只记录测试结果，不替代测试本身；复跑命令 `npm run verify` 或直接跑上面的测试。

## 结论

四种取数形态统一产出同一个内部结构 `NormalizedRow`，三形态一致性断言差异数为 0。全部 36 条 adapter 测试通过，0 失败。

| 形态 | 说明 | 相关测试 | 结果 |
|------|------|----------|------|
| S1 报表查询接口 | POST `/api/v1/reports/query`，Basic 认证，按 total 分页，千分位解析 | 正常路径 1 + 失败路径 11 | 12 通过 |
| S2 只读视图 | `V_OPS_DEPT_INCOME` 参数化绑定，源码只有 SELECT 无写操作 | 正常路径 1 + 失败路径 8 + 只读纪律 1 | 10 通过 |
| S3 文件投递 | 双表头 / 合并单元格 / GB18030 / 脏数据逐条留定位点（竖切回归覆盖） | `tests/vertical-slice.test.ts` 等 | 全通过 |
| S4 页面快照（可选） | 表格重建、元素歧义 / 零匹配拒绝、DOM 改版失效探测、不可用降级 | 正常 1 + 明示 1 + 失败 6 + 握手降级 1 | 9 通过 |
| 三形态一致性 | S1 / S2 / S3 同一份样例逐字段相等，忽略键序与运行期字段 | 1 | 差异数 0 |

合计 adapter 测试 36 条，全部通过。

## 失败路径逐项

S1 失败 11 条：超时 `ERR_HTTP_TIMEOUT`、401 / 403 / 404 / 500 / 503、响应不可解析、金额不可解析拒收、分页中途失败、缺科室编码拒收、凭据缺失只列键名。

S2 失败 8 条：连接失败 `ERR_DB_CONNECT`、认证失败 `ERR_DB_AUTH`、无权限 `ERR_NO_PERMISSION`、视图字段改名 `ERR_VIEW_COLUMN_RENAMED`、非 UTF-8 乱码 `ERR_ENCODING_NOT_UTF8`、查询超时 `ERR_DB_TIMEOUT`、视图不存在 `ERR_VIEW_NOT_FOUND`、无 SELECT 权限 `ERR_DB_PERMISSION`。

S4 失败 6 条：会话失效 `ERR_CDP_SESSION_EXPIRED`、元素歧义 `ERR_AMBIGUOUS_COLUMN`、元素零匹配 `ERR_ELEMENT_NOT_FOUND`、报表 id 变更 / 分页按钮改名 / 报表列消失均 `ERR_SNAPSHOT_STALE`（带定位点）。握手失败显式降级进待取清单，底表不写 0。

## 一致性判定口径

`src/adapters/conformance.ts` 的 `sameNormalizedRows` 逐字段比对业务字段，忽略键序，运行期字段（如 `fetched_at`）不参与一致性比对。任一业务字段不同即报差异，差异数必须为 0 才通过。

## 复跑

```bash
npm run verify                       # 一条命令全验
node --test tests/adapters.test.ts   # 仅跑本报告的 adapter 集合
```
