const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");
const app = { document: { addEventListener() {} } };
vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], app);
const record = { txnDate: "2026/01/31", postingDate: "2026/02/02", description: "測試商店", ntdAmount: "300" };

test("帳單日期以交易日歸月，保留入帳日、來源與原幣", () => {
  for (const batch of [[record], { payload: [record] }, { transactions: [record] }]) {
    const [raw] = app.extractRecords(batch);
    const row = app.normalizeRecord({ ...raw, amount: "10.25", amtCy: "USD" }, "自訂檔名.json");
    assert.equal(row.month, "2026-01");
    assert.equal(row.txnDate, "2026-01-31");
    assert.equal(row.postingDate, "2026-02-02");
    assert.equal(row.source, "自訂檔名.json");
    assert.equal(row.ntdAmount, 300);
    assert.equal(row.amount, 10.25);
    assert.equal(row.amtCy, "USD");
  }
  const alias = app.normalizeRecord({ date: "2026-1-7", memo: "測試商店", amountTWD: 0 });
  assert.equal(alias.txnDate, "2026-01-07");
  assert.equal(alias.ntdAmount, 0);
  assert.equal(alias.amount, null);
  assert.throws(() => app.extractRecords({}), /交易陣列/);
  assert.throws(() => app.normalizeRecord({ ...record, txnDate: "2026/02/30" }), /日期/);
  for (const ntdAmount of [null, "", "非數字"]) {
    assert.throws(() => app.normalizeRecord({ ...record, ntdAmount }), /金額/);
  }
});

test("海外手續費可列入海外合計，單一國別只包含該國海外消費", () => {
  const fee = app.normalizeRecord({ ...record, description: "國外交易手續費測試", isForeignTxn: false });
  const purchase = app.normalizeRecord({ ...record, txnLoc: "JPN", isForeignTxn: true, amtCy: "TWD" });
  for (const row of [fee, purchase]) assert.equal(app.matchesRegion(row, "foreign"), true);
  for (const region of ["domestic", "JPN"]) assert.equal(app.matchesRegion(fee, region), false);
  assert.equal(app.matchesRegion(purchase, "JPN"), true);
  assert.equal(app.matchesRegion(purchase, "USA"), false);
  assert.equal(app.matchesRegion({ ...fee, isForeignTxn: true, txnLoc: "JPN" }, "JPN"), false);
});

test("區分繳款、回饋與其他負項，待核對涵蓋國內外低信心支出", () => {
  for (const [description, expected] of [
    ["轉帳繳款", "繳款"], ["ＶｉｓａＣａｓｈｂａｃｋ", "刷卡回饋"], ["活動回饋刷卡金", "刷卡回饋"], ["測試商店", "退款與其他折抵"],
  ]) {
    const credit = app.normalizeRecord({ ...record, description, ntdAmount: -100 });
    assert.equal(credit.creditType, expected);
    assert.equal(credit.needsReview, false);
    if(expected === "刷卡回饋"){
      assert.equal(credit.purpose, expected);
      assert.ok(credit.confidence >= 0.75);
    }
  }
  for (const isForeignTxn of [true, false]) {
    assert.equal(app.normalizeRecord({ ...record, isForeignTxn }).needsReview, true);
  }
  assert.equal(app.normalizeRecord({ ...record, description: "國外交易手續費" }).needsReview, false);
  assert.equal(app.normalizeRecord({ ...record, description: "Uber Eats" }).purpose, "餐飲");
});

test("從商戶或業態判定用途，保留付款代號與不明縮寫", () => {
  for (const [description, expected] of [
    ["商線－原價屋電腦", "3C 與電子產品"], ["蘋果電腦－台灣－EC", "3C 與電子產品"],
    ["五福旅行社", "旅遊服務"], ["ＧＰＹＳＵＫＩＹＡ", "餐飲"], ["街口電支－必勝客", "餐飲"],
    ["ＬＯＧ＊ＭＹＶＲＮ", "交通"], ["EAST JAPAN RAILWAY", "交通"], ["JREASTSHOPPINGCENTER", "購物與日常"],
    ["JREASTRESTAURANTS", "餐飲"], ["商線-星睿食品", "購物與日常"], ["年費", "費用"],
    ["街口TWQR跨機構購物", "其他"], ["TST*UNKNOWN", "其他"], ["CAMPUSCA", "其他"],
    ["APPLE PAY", "其他"], ["咖啡機設備", "其他"], ["研究機構", "其他"],
  ]) {
    assert.equal(app.normalizeRecord({ ...record, description }).purpose, expected, description);
  }
  const inferred = app.normalizeRecord({ ...record, description: "街口電支-範例麵店" });
  assert.equal(inferred.merchant, "範例麵店");
  assert.equal(inferred.purpose, "餐飲");
  assert.equal(inferred.needsReview, true);
  const fee = app.normalizeRecord({ ...record, description: "國外交易手續費UNIQLO", isForeignTxn: false });
  assert.equal(fee.purpose, "費用");
  assert.equal(fee.isForeignFee, true);
  assert.equal(app.normalizeRecord({ ...record, description: "年費" }).isForeignFee, false);
});

test("手動用途只套用到選取的支出，恢復自動分類即可回到待核對", () => {
  const first = app.normalizeRecord(record);
  const second = app.normalizeRecord(record);
  app.assignPurpose(second, "3C 與電子產品");
  assert.equal(first.purpose, "其他");
  assert.equal(second.purpose, "3C 與電子產品");
  assert.equal(second.purposeSource, "manual");
  assert.equal(second.needsReview, false);
  app.assignPurpose(second, "刷卡回饋");
  assert.equal(second.purpose, "3C 與電子產品");
  app.assignPurpose(second, "");
  assert.deepEqual(second, first);
  assert.equal(second.needsReview, true);
  const inferred = app.normalizeRecord({ ...record, description: "範例麵店" });
  app.assignPurpose(inferred, "餐飲");
  assert.equal(inferred.purposeSource, "manual");
  assert.equal(inferred.needsReview, false);
  app.assignPurpose(inferred, "");
  assert.equal(inferred.purpose, "餐飲");
  assert.equal(inferred.purposeSource, "rule");
  assert.equal(inferred.needsReview, true);
  for (const raw of [{ ...record, description: "必勝客" }, { ...record, ntdAmount: -10 }]) {
    const row = app.normalizeRecord(raw);
    const initial = row.purpose;
    app.assignPurpose(row, "旅宿");
    assert.equal(row.purpose, initial);
  }
});

test("辨識帳單上的交通業者和商店，保留無法判定的交易", () => {
  for (const [description, merchant, purpose] of [
    ["Ｐｉ－新竹市停車費", "新竹市停車費", "交通"],
    ["GPY臺北大眾捷運股份", "台北捷運", "交通"],
    ["GPY高雄捷運乘車", "高雄捷運", "交通"],
    ["GPY桃園捷運A1站", "桃園捷運", "交通"],
    ["GPY國營臺灣鐵路公司", "台鐵", "交通"],
    ["街口電支-全家便利商店", "全家 FamilyMart", "購物與日常"],
    ["街口電支-統一超商", "7-ELEVEN", "購物與日常"],
    ["中華電信", "中華電信", "訂閱與服務"],
    ["台灣大哥大", "台灣大哥大", "訂閱與服務"],
  ]) {
    const row = app.normalizeRecord({ ...record, description });
    assert.equal(row.merchant, merchant);
    assert.equal(row.purpose, purpose);
    assert.equal(row.needsReview, false);
  }
  for (const description of ["高雄捷運站咖啡店", "Pi-測試商店", "全家旅行"]) {
    assert.equal(app.normalizeRecord({ ...record, description }).needsReview, true);
  }
});
