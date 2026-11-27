# 代币认购的密封出价、清算与解锁领取

本项目资料用于本地代币认购的密封出价、清算与解锁领取业务演练。所有客户、账户、市场和交易都是合成内容，金额口径与业务日历见 [数据契约](docs/wire.md)。

运行环境为 Node.js 22.23.4，无第三方运行时依赖。准备依赖使用 `npm ci --ignore-scripts`。

## 命令

```bash
npm test                 # 资料检查 + 认购业务连续操作检查
npm run check            # 语法检查 + 全部测试
npm run sale             # 重放两个 fixtures 并输出业务结果摘要
npm run build            # 仅检查 src/tools/test 中 ESM 语法
npm start                # 启动本机查询/办理 API，默认 127.0.0.1:3210
PORT=4100 npm start      # 指定端口
FIXTURE=alternative.json npm start
FIXTURE=none npm start   # 启动空系统，通过 POST /api/rounds 建轮次
```

原有资料服务仍可使用：

```bash
npm run inspect          # 查看原始资料
npm run feed             # 启动本机只读资料服务
```

演练不访问真实代币发行服务。代币余额、托管和划转由 `SaleSystem` 内的本地代币账本记录。

## 已实现的连续业务

核心实现位于 `src/sale-system.mjs`，纯算法位于：

- `src/canonical.mjs`：递归排序键、无空白规范 JSON 与 SHA-256 承诺哈希；
- `src/allocation.mjs`：统一清算价、同价比例分配、哈希升序尾差和受益人上限；
- `src/vesting.mjs`：累计 bps 解锁与最终期全部解锁；
- `src/replay.mjs`：会话重放和参与者/项目方查询汇总；
- `src/server.mjs`：零依赖本机 HTTP API。

### 1. 冻结轮次

`createRound` 在开始前冻结：

- `chainId`、轮次 `id`；
- 固定 `supply`、`reservePrice`；
- `commitStart?`、`commitEnd`、`revealEnd`；
- `paymentCurrency`（资料未提供时标记为 `SYNTH`，新轮次应显式提供）；
- `maxPerBeneficiary`；
- `penaltyBps`；
- 分期 `unlocks`；
- 本地销售代币 ID 与项目收款方。

冻结配置使用 `Object.freeze`，系统也不提供修改已建轮次业务参数的接口。

### 2. 承诺、保证金与公开

- 承诺必须在 `commitEnd`（含）前提交。
- 保证金按事件业务时间判断是否按时到账；`final:true` 才表示已确认。
- 按时到账但尚未最终确认的金额记为 pending，不视为失败；最终确认前可因链分支重算。
- 晚于 `commitEnd` 到账的已确认款项记为 `LATE_DEPOSIT_REFUNDABLE_NOT_ELIGIBLE`：可退回原付款人，但不取得认购资格，也不计入罚款基数。
- 公开窗口为 `(commitEnd, revealEnd]`。
- 公开明文严格提取 `chainId,round,bidder,beneficiary,price,quantity,salt` 七个字段，生成规范 JSON 后计算 SHA-256，并与承诺哈希做恒定时间比较。
- 链域、轮次、出价人、受益人、哈希任一项不符都会拒绝；错误链/轮次的公开不能混入本轮。
- 保证金可以大于公开出价所需最大金额；系统记录 `maxBidCost` 与 `depositCapacityAtBidPrice`，清算后退还余额。
- 已在窗口内有效公开但报价低于底价或保证金不足的出价不进入分配，但不等同于“未公开”，不收取未公开罚款。
- 没有在窗口内完成可验证公开的承诺，对已确认按时保证金按 `penaltyBps` 向下取整扣罚，剩余金额可退。

### 3. 清算、同受益人上限与尾差

合格出价按价格从高到低处理：

1. 高价承诺先成交；
2. 到达边界价格后，对同价需求按数量比例分配；
3. 整数单位先向下取整；
4. 剩余单位按承诺哈希升序，每个承诺依次补一个最小代币单位；
5. 受益人全部承诺合并受 `maxPerBeneficiary` 限制，多个付款地址不能绕开；
6. 若比例结果使某受益人超过上限，则将该受益人限制到剩余额度，并把释放出的单位重新按比例分配给其他同价需求；
7. 所有成交承诺按同一个清算价计算花费；
8. 若全部有效需求可满足，清算价取 `reservePrice`；否则取最后耗尽真实供给的价格。

每个承诺都有：分配量、清算价、花费、罚款、应退金额、已退金额和原付款人。项目报告汇总未售出代币、销售收入、退款、罚款、托管余额和守恒校验。

### 4. 退款与销售收入提取

- 清算价生成后可提交 `refund_request`。
- 退款路由到该承诺登记/付款事件中的原 `payer`，不会退给受益人或请求中指定的其他地址。
- 退款可在最终锁定前支付；链分支在最终锁定前变更事实时，通过会话事件重建未最终结果。
- 销售收入提取不得超过累计销售收入。
- 提取后，系统剩余现金必须足以覆盖全部未退退款和锁后异常资金；本地代币托管必须足以覆盖 `已分配总量 - 已领取总量`。
- 未满足代币保障时返回 `CLAIM_OBLIGATIONS_NOT_TOKEN_SECURED`；未满足退款资金保障时返回 `REFUNDS_NOT_FULLY_FUNDED`。
- 系统默认在轮次创建时把固定供给放入本地托管，用于演练足额代币保障；也可用 `new SaleSystem({ autoEscrowSupply: false })` 模拟项目方尚未存入代币，再调用 `depositSaleTokens` 验证提款闸门。

### 5. 解锁、领取与代理付款

- `unlock_clock.date` 推进业务日历。
- 已解锁量为 `floor(获配总量 × 已到达期数 bps 累计值 / 10000)`；到达最后一期时全部解锁。
- 当前可领量为 `已解锁量 - 已领取量`。
- 领取数量超过当前可领量会被拒绝，不会部分扣减。
- 同一事件 ID 重放由事件存储幂等处理，不会重复领取。
- 代币只转入 `beneficiary` 对应本地账户。
- 调用时若提供 `caller`，非受益人会被拒绝；登记为 `payer` 的代理付款人返回 `UNAUTHORIZED_CLAIM`，不能凭付款记录领币。

### 6. 链分支与最终锁定

- `clearRound` 产生临时清算结果；首次解锁时钟或领取会完成最终锁定，也可显式调用 `finalizeRound`。
- 最终锁定前，用 `system.reviseEvent(eventId, revisedEnvelope)` 修改支付/公开/承诺事实，会替换事件并从事件日志重建、重算未最终结果。
- 最终锁定后，相关事实变更不会改写已锁定分配或已领取余额，而是写入 `anomalies`，并暂停本轮领取、收入提取和退款等受影响动作；查询和审计仍可用。
- 锁后新到的按时已确认保证金会进入隔离/异常现金并触发同样的暂停。

## 查询入口

程序化使用：

```js
import { SaleSystem, commitmentHash, replaySession } from './src/index.mjs';

const system = new SaleSystem();
system.createRound({ /* 冻结轮次 */ });
system.registerBidder('R', { id: 'B1', beneficiary: 'U1', payer: 'P1' });
// system.ingest(sessionEvent) 或直接调用 submitCommitment/recordDeposit/...
system.getCommit('C1');
system.getBeneficiaryPosition('U1', 'R');
system.getPayerPosition('P1', 'R');
system.getProjectReport('R');
```

HTTP 示例：

```bash
curl http://127.0.0.1:3210/health
curl http://127.0.0.1:3210/api/rounds/ROUND1
curl http://127.0.0.1:3210/api/commits/C1
curl http://127.0.0.1:3210/api/beneficiaries/U1
curl http://127.0.0.1:3210/api/payers/P1
curl http://127.0.0.1:3210/api/rounds/ROUND1/report
```

通用事件入口接受资料中的事件信封：

```bash
curl -X POST http://127.0.0.1:3210/api/events \
  -H 'content-type: application/json' \
  -d '{"type":"unlock_clock","payload":{"date":"2026-12-01"}}'
```

## 自带本地检查覆盖

`test/sale-system.test.mjs` 额外覆盖：

1. **截止到账**：截止后已确认保证金可退原付款人，但承诺不合格、不参与清算、不罚款。
2. **同受益人多个承诺/多个付款地址**：重放 `session.json`，断言 U1 合并上限 600，C1/C2 分别对应 P1/P2，代理付款人不能领币。
3. **部分解锁领取**：U1 获配 600，首期解锁 150；事件领取 100 后仍可领 50，重复/超额领取被拒，最后一期解锁剩余 450。
4. **尾差**：直接验证 400:700 分配 1000 单位时的 floor 与哈希升序补余。
5. **未公开罚款**：截止点到账有效、未公开时扣 10%，其余 90 退还原付款人。
6. **链/轮次/哈希隔离**。
7. **收入提取保障**：无代币托管时阻止提款，存入固定供给后允许提走销售收入并保留足额退款资金。
8. **链分支**：锁前保证金最终性变化会重算为 100 个代币；锁后变化保留异常、不改已锁定分配并暂停后续动作。

## 两个合成会话的关键结果

`session.json` 中 C1 保证金为 `final:true`：

| 承诺 | 受益人/付款人 | 分配 | 清算价 | 花费 | 应退 |
|---|---|---:|---:|---:|---:|
| C1 | U1/P1 | 500 | 12 | 6000 | 1500 |
| C2 | U1/P2 | 100 | 12 | 1200 | 3600 |
| C3 | U2/P3 | 400 | 12 | 4800 | 3600 |

U1 总配额恰为上限 600；首期 25% 解锁 150，资料事件领取 100 后当前可领 50。

`alternative.json` 唯一事实变化是 C1 保证金为 `final:false`：C1 不合格；同价初次比例结果为 C2=364、C3=636。U2 超过 600 上限，因此 C3 被限制为 600，腾出的 36 个单位重新分配后 C2=400、C3=600。U1 获配 400，首期恰好解锁 100。

上述命令只验证与演练本地资料和内存账本，不调用真实代币发行服务。
