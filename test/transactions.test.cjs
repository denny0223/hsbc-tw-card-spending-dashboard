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
});
