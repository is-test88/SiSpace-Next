import assert from "node:assert/strict";
import test from "node:test";
import { compareBinding, example, reconcile, runExample, sampleLedger, type Evidence } from "../business/receipts.ts";

const channels = ["O", "S", "W", "F"] as const;
type Channel = typeof channels[number];
const ledger = sampleLedger("S");
function query(...evidence: Evidence[]) {
  return { kind: "查询" as const, before: ledger, after: ledger, evidence };
}

test("D5A 27 组逐步结果、外查、首次入账及额外执行", () => {
  let groups = 0, queries = 0, booked = 0;
  function check(c: Channel, sequence: string, path: string, reads: number, entries: number) {
    const trace = runExample(c, sequence);
    assert.deepEqual(trace.map(r => r.result), path.split(" "), c + sequence);
    const last = trace.at(-1)!;
    assert.equal(last.queries, reads);
    assert.equal(last.booked, entries);
    assert.ok(trace.every(r => r.executions === 0 && r.booked <= entries));
    groups++;
    queries += last.queries;
    booked += last.booked;
    return last;
  }
  for (const c of channels) {
    check(c, "U1 P2 C3 L", "已受理 部分完成 已办结 已办结", 3, 1);
    check(c, "U1 R3", "已受理 明确拒绝", 2, 0);
    check(c, "X L C3", "回执未知 回执未知 已办结", 2, 1);
    check(c, "P2 U1 P2 C3+C3", "部分完成 部分完成 部分完成 已办结", 4, 1);
    check(c, "C3+R3 L", "冲突冻结 冲突冻结", 1, 0);
  }
  const mixed = check("S", "P2 M3", "部分完成 部分完成", 2, 0);
  assert.ok("checked" in mixed);
  assert.deepEqual([mixed.checked, mixed.refused, mixed.missing], [["a"], ["b"], []]);
  assert.match(mixed.reason, /人工/);
  const stopped = check("W", "H T L C3 L", "回执未知 回执未知 回执未知 已办结 已办结", 1, 1);
  assert.ok("stopped" in stopped && stopped.stopped);
  const cancel = check("O", "D C3", "回执未知 已办结", 1, 1);
  assert.ok("cancelling" in cancel && cancel.cancelling);
  const frozen = check("F", "C3 L V", "已办结 已办结 冲突冻结", 1, 1);
  assert.ok("checked" in frozen);
  assert.deepEqual(frozen.checked, ["a", "b"]);
  check("S", "G", "隐藏", 0, 0);
  check("W", "Z", "隐藏", 1, 0);
  check("O", "E B X", "回执未知 回执未知 回执未知", 3, 0);
  assert.deepEqual([groups, queries, booked], [27, 57, 15]);
});

test("无已核原账不构造动作，六处单改均停止，换人、跨租户、途中撤权清空详情", () => {
  const success = query(example("S", "C3"));
  assert.equal(compareBinding(ledger, ledger), "绑定一致");
  for (const [field, value] of Object.entries({
    target: "08", body: "d2", attachment: "f2", approval: "p2", account: "Y", grant: "G2",
    operator: "他人", tenant: "他组织", employee: "其他员工", action: "", key: "", snapshot: "", registration: "待核",
  })) {
    const changed = { ...ledger, [field]: value };
    assert.equal(compareBinding(ledger, changed), "停止");
    for (const original of [null, changed]) {
      assert.deepEqual(reconcile(original, [success]), [{ result: "隐藏", queries: 0, booked: 0, executions: 0 }]);
    }
    assert.equal(reconcile(ledger, [{ ...success, before: changed }])[0].queries, 0);
    assert.deepEqual(reconcile(ledger, [query(example("S", "P2")), { ...success, after: changed }]),
      [{ result: "隐藏", queries: 2, booked: 0, executions: 0 }]);
  }
});

for (const c of channels) {
  const original = sampleLedger(c);
  function read(...evidence: Evidence[]) {
    return reconcile(original, [{ kind: "查询", before: original, after: original, evidence }])[0];
  }
  test(c + " 登记、逐项、终态凭据每个字段分别缺失或不符都不能记成或判拒", () => {
    for (const code of ["C3", "R3"]) {
      const proof = example(c, code);
      for (const part of [proof.registration, ...Object.values(proof.items), proof.terminal!]) {
        for (const field of Object.keys(part)) {
          const previous = part[field];
          delete part[field];
          assert.equal(read(proof).result, "回执未知", field);
          part[field] = "不符";
          assert.equal(read(proof).result, "回执未知", field);
          part[field] = previous;
        }
      }
    }
    const full = example(c, "C3");
    assert.equal(read({ ...full, terminal: undefined }).result, "部分完成");
    assert.equal(read({ ...full, items: { a: full.items.a } }).result, "回执未知");
    assert.equal(read({ ...full, items: { ...full.items, b: full.items.a } }).result, "回执未知");
    assert.equal(read({ ...full, verifiedBy: "" }).result, "回执未知");
    assert.equal(read({ ...full, version: NaN }).result, "回执未知");
    assert.equal(read({ ...full, expires: NaN }).result, "回执未知");
    assert.equal(read({ ...full, event: "" }).result, "回执未知");
    assert.equal(read(Object.assign(example(c, "X"), { status: "成功" })).result, "回执未知");
    assert.equal(read().result, "回执未知");
    for (const key of Object.keys(original)) {
      assert.equal(read({ ...full, binding: { ...original, [key]: "错绑" } }).result, "回执未知", key);
    }
  });
  test(c + " 同版异果、同号异文、终态后倒退和整批乱序均先判冲突", () => {
    const full = example(c, "C3"), rejected = example(c, "R3"), partial = example(c, "P2");
    for (const other of [rejected, { ...rejected, event: "另号" }, { ...rejected, event: "另号", version: 4 },
      { ...partial, version: 4 }, { ...partial, event: full.event }]) {
      for (const batch of [[other, full], [full, other]]) {
        const row = read(...batch);
        assert.equal(row.result, "冲突冻结");
        assert.equal(row.booked, 0);
      }
    }
    assert.equal(read(full, partial, full).booked, 1);
    assert.equal(read(full, example(c, "B")).booked, 0);
    assert.equal(runExample(c, "C3 C3 L").at(-1)?.queries, 1);
    assert.equal(runExample(c, "R3+C3 C3 L").at(-1)?.booked, 0);
  });
}

test("不跨快照、跨版本拼项，无法核实时保留上次可信进度", () => {
  const partial = example("S", "P2"), other = example("S", "C3");
  delete other.items.a;
  delete other.terminal;
  other.binding.snapshot = "新版";
  const last = reconcile(ledger, [query(partial), query(other), "重开"]).at(-1)!;
  assert.ok("checked" in last);
  assert.deepEqual([last.result, last.checked, last.missing], ["回执未知", ["a"], ["b"]]);
  other.binding.snapshot = ledger.snapshot;
  assert.equal(reconcile(ledger, [query(other, partial)])[0].result, "冲突冻结");
  assert.equal(runExample("W", "P2 M3").at(-1)?.result, "部分完成");
});

test("同号改章不能被缺证过滤掉，迟到只核冲突，失权后不可见原账", () => {
  const full = example("S", "C3"), altered = structuredClone(full);
  altered.items.a!.seal = "换章";
  const late = { ...query(altered), kind: "迟到" as const };
  const frozen = reconcile(ledger, [query(full), late, query(full), "重开"]).at(-1)!;
  assert.deepEqual([frozen.result, frozen.booked, frozen.queries], ["冲突冻结", 1, 1]);
  for (const batch of [[full, altered], [altered, full]]) {
    const row = reconcile(ledger, [query(...batch)])[0];
    assert.deepEqual([row.result, row.booked], ["冲突冻结", 0]);
  }
  assert.equal(reconcile(ledger, [{ ...late, evidence: [full] }])[0].booked, 0);
  assert.deepEqual(reconcile(ledger, [query(full), { ...late, after: null }]),
    [{ result: "隐藏", queries: 1, booked: 0, executions: 0 }]);
});

for (const c of channels) {
  const original = sampleLedger(c);
  const read = (...evidence: Evidence[]) => ({ kind: "查询" as const, before: original, after: original, evidence });
  const success = example(c, "C3"), refusal = { ...example(c, "R3"), event: "other" };
  const unknown = example(c, "X");
  function pending(proof: Evidence) {
    return {
      迟到: { ...read(proof), kind: "迟到" as const },
      缺证在后: read(proof, unknown),
      缺证在前: read(unknown, proof),
    };
  }
  for (const [label, step] of Object.entries(pending(refusal))) {
    test(c + " " + label + "的拒绝与后续成功跨批冲突，不得入账", () => {
      const trace = reconcile(original, [step, "重开", read(success), read(success)]);
      assert.deepEqual(trace.map(r => [r.result, r.booked]), [
        ["回执未知", 0], ["回执未知", 0], ["冲突冻结", 0], ["冲突冻结", 0],
      ]);
    });
  }
  test(c + " 跨批反向、跨版本相反终态冻结，同果须经完整查询才能确认", () => {
    for (const [first, opposite] of [[success, refusal], [refusal, success]]) {
      for (const version of [2, 3, 4]) {
        for (const step of Object.values(pending({ ...first, version }))) {
          const [before, after] = reconcile(original, [step, read(opposite)]);
          assert.deepEqual([before.result, before.booked, after.result, after.booked],
            ["回执未知", 0, "冲突冻结", 0]);
          for (const confirmation of [{ ...first, event: "confirm" }, { ...first, version }]) {
            const confirmed = reconcile(original, [step, read(confirmation), "重开"]).at(-1)!;
            assert.deepEqual([confirmed.result, confirmed.booked],
              first === success ? ["已办结", 1] : ["明确拒绝", 0]);
          }
        }
      }
    }
  });
  test(c + " 错绑、过期和未验真不污染历史，同号有效凭据仍能入账", () => {
    for (const invalid of [{ binding: { ...original, action: "另一动作" } }, { expires: 9 }, { verifiedBy: "" }]) {
      for (const step of Object.values(pending({ ...refusal, event: success.event, ...invalid }))) {
        const row = reconcile(original, [step, read(success)]).at(-1)!;
        assert.deepEqual([row.result, row.booked], ["已办结", 1]);
      }
    }
  });
  test(c + " 仅 OA 初审无独立效力时允许后续终驳，不能覆盖同版或已生效结果", () => {
    const partial = example(c, "P2");
    const expected = c === "O" ? "明确拒绝" : "冲突冻结";
    assert.equal(runExample(c, "P2 R3").at(-1)?.result, expected);
    assert.equal(reconcile(original, [read(refusal, partial)])[0].result, expected);
    assert.equal(reconcile(original, [read({ ...partial, version: 3 }, refusal)])[0].result, "冲突冻结");
    assert.equal(reconcile(original, [read({ ...success, version: 2, terminal: undefined }, refusal)])[0].result,
      "冲突冻结");
  });
}
