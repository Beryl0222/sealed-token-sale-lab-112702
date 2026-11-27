# 数据契约

出价密封承诺采用SHA-256(UTF-8规范JSON)，规范字段为chainId,round,bidder,beneficiary,price,quantity,salt，密钥按字典序排列且无空白。公开交易只能在commitEnd以后、revealEnd以前含末点生效；承诺截止含末点。有效出价price不少于reservePrice，最高价先成交，受益人总量不超上限，统一清算价取最后成交价格，无超额认购取底价。同价按有效需求比例取整，剩余单位按承诺哈希升序分配。supply不含任何已售出量；解锁按获配总量累计比例向下取整，最终期全部解锁。退款归原付款人，代币领取归受益人。

session.json 的 entities 为初始登记资料，events 为按 sequence 送达的事实或用户请求。observedAt 是导入观察时间；业务生效时点取载荷中的 date、at、effective、block 等字段，不因数组位置改变这些时点。type 标识记录类别，payload 保留原始业务字段；请求不是已经发生的结果。例中回报用可读 instruction、request、trade、group 等关联键；实际执行可为请求生成稳定身份并在查询中返回映射。

金额和数量采用十进制整数字符串；业务协议明确的小数率、价格和风险值使用十进制字符串，不使用二进制浮点隐式改写输入。Bps为万分比，时间为UTC；未提供业务日期的报价在观察日生效。status中的pending或未知不等于失败，显式的done/paid/settled/accepted依其事件种类解释。

事件种类与载荷字段：
- commit：bidder, id, hash。
- deposit：amount, commit, final。
- reveal：commit, chainId, round, bidder, beneficiary, price, quantity, salt。
- clear：round。
- refund_request：commit。
- unlock_clock：date。
- claim：beneficiary, quantity。
- income_withdrawal：amount。

这些输入可复制并修改为新的独立会话；它们没有预存成交分配、决策结果或业务账目。

alternative.json 是独立会话，改变了一项实际输入事实；不要把两个会话合并成同一业务事件流。

请求没有单独at时以observedAt作为链上受理时点；commit只有承诺哈希，明文出价在reveal后才可用于分配。解锁资料中的bps为各期新增比例，其累计值用于计算已解锁上限。
