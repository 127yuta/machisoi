"use strict";
// 薬局保管の残薬の受け渡し照合（#1953）: 残薬詳細の状態表示・履歴・記録操作のDOM検査 — 完全合成。
const vm = require("node:vm"), assert = require("node:assert/strict");
const {Element, document, sandbox, settle, content} = require("../runtime");
const {collected, whenPharmacy} = require("../registry");

const run = code => vm.runInContext(code, sandbox);

function row(extra = {}) {
  return {patient_id: 1, item_key: 31, version: 2, visit_id: null, visit_date: "2026-12-10",
    drug_name: "合成薬A", quantity: 6, unit: "錠", reason: "surplus", storage: "合成 保管箱", appearance: "",
    action: "take_back", reuse: false, note: "", taken_at: "2026-12-10T09:00", taken_by: 1, taken_quantity: 6,
    disposition: "kept_at_office", disposition_to: "合成 薬局", removed: 0, uses: [], remaining: 0,
    handover_confirmation: null, handover_prior: null, ...extra};
}

function harness() {
  const home = run("hc"), before = {...home};
  const saved = Object.fromEntries(["api", "hcPost", "reviewAction", "showNotice", "pharmacyHomeObservations"]
    .map(name => [name, sandbox[name]]));
  const host = new Element("div");
  document.body.append(host);
  const h = {home, host, posts: [], reviews: [], reads: [], reloads: 0, historyRows: []};
  Object.assign(home, {enabled: true, actor: 1, resident: true, scope: "all", view: "patients", mode: "office", patient: 1,
    patients: [{patient_id: 1, name: "合成 患者", version: 1}],
    staff: [{staff_id: 1, name: "合成 薬剤師", active: true, qualifications: ["pharmacy.pharmacist"]}],
    modules: {pharmacy: {registerParents: {}}}, meta: {write_level: "clinical_confirm", qualifications: {}, roles: {}}});
  sandbox.pharmacyHomeObservations = () => new Element("div");
  sandbox.api = async (route, params) => {
    h.reads.push([route, params]);
    if (route === "hc/pharmacy/residual-handovers") return {patient: 1, unconfirmed: [], history: h.historyRows};
    return {items: [], more: false, history_revision: "1"};
  };
  sandbox.hcPost = async (op, body, options = {}) => {
    h.posts.push({op, body});
    const record = {confirmation_id: 41, item_key: body.item, item_version: body.expected_item_version,
      result: body.result, actual_quantity: body.actual_quantity, reason: body.reason, corrects: body.corrects,
      confirmed_by: 1, confirmed_at: 1800000000};
    if (options.verify && !options.verify({record})) throw Object.assign(new Error("検証失敗"), {code: "outcome_unknown"});
    return {ok: true, record, warnings: []};
  };
  sandbox.reviewAction = async review => {h.reviews.push(review); return true;};
  sandbox.showNotice = () => {};
  h.restore = () => {
    host.remove();
    Object.keys(home).forEach(key => {if (!(key in before)) delete home[key];});
    Object.assign(home, before);
    for (const [name, value] of Object.entries(saved)) sandbox[name] = value;
  };
  return h;
}

function entry(h, data) {
  const node = run("residualEntry")(data, () => {h.reloads++;});
  h.host.append(node);
  return node;
}

function buttonIn(node, label) {
  return node.querySelectorAll("button").find(button => button.textContent === label);
}

async function checkUnconfirmedMatchFlow() {
  const h = harness();
  try {
    const node = entry(h, row());
    const text = content(node);
    assert.match(text, /職員間で受け渡したときは、持ち帰り量と実際の数量を照合して記録できます/, "an unconfirmed office-kept row asks for comparison");
    assert.match(text, /受け渡しの照合履歴/, "the confirmation history is reachable from the same detail");
    assert.ok(buttonIn(node, "一致を記録"), "a pharmacist can record a match");
    assert.ok(buttonIn(node, "食い違いを記録"), "a pharmacist can record a mismatch");

    buttonIn(node, "一致を記録").onclick();
    await settle();
    assert.equal(h.reviews.at(-1).title, "受け渡しの照合を記録しますか");
    const posted = h.posts.at(-1).body;
    assert.equal(posted.patient, 1); assert.equal(posted.item, 31); assert.equal(posted.expected_item_version, 2);
    assert.equal(posted.result, "match"); assert.equal(posted.actual_quantity, null);
    assert.equal(posted.reason, "", "a match records no quantity or reason"); assert.equal(posted.corrects, null);
    assert.equal(h.reloads, 1, "the residual detail reloads after the confirmed write");
    const fold = node.querySelectorAll("details").find(details => /受け渡しの照合履歴/.test(content(details.querySelector("summary"))));
    fold.open = true;
    await fold.ontoggle();
    await settle();
    assert.match(content(fold), /受け渡しの照合はまだありません/, "a line from before use has an empty history rather than a fabricated one");
  } finally {h.restore();}
}

async function checkMismatchValidationAndPost() {
  const h = harness();
  try {
    const node = entry(h, row({unit: "包"}));
    buttonIn(node, "食い違いを記録").click();
    await settle();
    const form = node.querySelector("form");
    assert.ok(form, "the mismatch input opens inline");
    assert.match(content(form), /実際の数量 包/, "the actual quantity keeps the source line's unit");
    const quantity = form.querySelector('[name="actual_quantity"]'), reason = form.querySelector('[name="reason"]');
    quantity.value = "6"; reason.value = "合成 同数";
    form.onsubmit({preventDefault() {}});
    assert.equal(h.posts.length, 0, "the same quantity cannot be stored as a mismatch");
    assert.match(content(form), /持ち帰り量と同じときは一致を記録してください/);

    quantity.value = "4"; reason.value = "合成 受取時に不足";
    form.onsubmit({preventDefault() {}});
    await settle();
    const posted = h.posts.at(-1).body;
    assert.equal(posted.result, "mismatch"); assert.equal(posted.actual_quantity, 4);
    assert.equal(posted.reason, "合成 受取時に不足"); assert.equal(posted.corrects, null);
    assert.equal(posted.patient, 1); assert.equal(posted.item, 31); assert.equal(posted.expected_item_version, 2);
    const fields = h.reviews.at(-1).fields.map(pair => pair[0]);
    assert.ok(fields.includes("実際の数量") && fields.includes("理由"), "the review carries only the mismatch facts");
  } finally {h.restore();}
}

async function checkHistoryAndCorrectionChain() {
  const h = harness();
  try {
    const current = {confirmation_id: 12, item_key: 31, item_version: 2, result: "mismatch", actual_quantity: 4,
      reason: "合成 不足", corrects: null, confirmed_by: 1, confirmed_at: 1800000000};
    h.historyRows = [current];
    const node = entry(h, row({handover_confirmation: current}));
    assert.match(content(node), /数量が食い違います。実数 4錠/, "the latest mismatch stays visible");
    const fold = node.querySelectorAll("details").find(details => /受け渡しの照合履歴/.test(content(details.querySelector("summary"))));
    fold.open = true;
    await fold.ontoggle();
    await settle();
    const read = h.reads.at(-1);
    assert.equal(read[0], "hc/pharmacy/residual-handovers");
    assert.equal(read[1].patient, 1); assert.equal(read[1].item, 31);
    assert.match(content(fold), /食い違い　第2版　実数 4錠　合成 不足/, "the append-only confirmation is rendered");

    buttonIn(node, "一致を記録").onclick();
    await settle();
    assert.equal(h.posts.at(-1).body.corrects, 12, "replacing the current answer chains its correction");
  } finally {h.restore();}
}

async function checkPriorVersionAndMatchedState() {
  const h = harness();
  try {
    const prior = {confirmation_id: 12, item_key: 31, item_version: 1, result: "match", confirmed_by: 1, confirmed_at: 1800000000};
    const reopened = entry(h, row({version: 3, handover_prior: prior}));
    assert.match(content(reopened), /元の明細が変わったため、受け渡しをもう一度照合してください/, "an older match reopens comparison");
    assert.ok(buttonIn(reopened, "一致を記録"), "the new version can be compared");
    reopened.remove();

    const matched = entry(h, row({handover_confirmation: {...prior, item_version: 2}}));
    assert.match(content(matched), /一致を確認済みです/, "a current match is shown as complete");
    assert.equal(buttonIn(matched, "一致を記録"), undefined, "a matched current version offers no duplicate confirmation");
    assert.equal(buttonIn(matched, "食い違いを記録"), undefined);
    matched.remove();

    h.home.staff[0].qualifications = ["core.clerk"];
    const denied = entry(h, row({item_key: 32}));
    let restricted = buttonIn(denied, "一致を記録");
    while (restricted && !restricted.hidden) restricted = restricted.parentNode;
    assert.ok(restricted, "a clerk is not offered a pharmacist's confirmation");
  } finally {h.restore();}
}

module.exports = [
  whenPharmacy(collected("residual handover unconfirmed match", checkUnconfirmedMatchFlow)),
  whenPharmacy(collected("residual handover mismatch post", checkMismatchValidationAndPost)),
  whenPharmacy(collected("residual handover history correction", checkHistoryAndCorrectionChain)),
  whenPharmacy(collected("residual handover version state", checkPriorVersionAndMatchedState)),
];
