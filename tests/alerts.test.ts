import assert from "node:assert/strict";
import test from "node:test";
import { replayAlerts, type AlertCase } from "../schedules/alerts.ts";

const owner = { account: "甲二", generation: 1, receipt: "已核实" } as const;
const deputy = { ...owner, account: "甲三" };
const first = { action: "A1", at: 0, category: "执行失败" } as const;
const second = { ...first, action: "A2", at: 240 };
const sample: AlertCase = {
  tenant: "甲", scope: "归档", category: first.category, kind: "组织", owner, deputy,
  observations: [first, second, first, second, first, second],
};

function inspect(at: number, changes: Partial<AlertCase> = {}) {
  const result = replayAlerts({ ...sample, ...changes }, at);
  assert.ok(result.event);
  return result;
}

test("六次观察归两项，首次立即投递，满十五分钟升级，重放不新增", () => {
  const initial = inspect(0);
  assert.equal(initial.affected.length, 1);
  assert.equal(initial.firstAt, 0);
  assert.deepEqual(initial.attempts[0].notice, { at: 0, count: 1, category: first.category, entry: "登录后复核" });
  assert.deepEqual(inspect(899).attempts, initial.attempts);
  const due = inspect(900);
  assert.equal(due.event, initial.event);
  assert.equal(due.affected.length, 2);
  assert.deepEqual(due.attempts.map(a => [a.account, a.level, a.notice.at, a.notice.count]),
    [["甲二", 1, 0, 1], ["甲三", 2, 900, 2]]);
  assert.deepEqual(inspect(960, { observations: [...sample.observations].reverse().concat(sample.observations) }), due);
});

test("按登记时点排序，同秒以稳定标识打破平局，晚扫不重置", () => {
  const observations = [{ ...second, at: 60 }, { ...first, at: 60 }, { ...first, at: 800 }];
  const result = inspect(959, { observations });
  assert.equal(result.firstAt, 60);
  assert.equal(result.attempts.length, 1);
  assert.deepEqual(inspect(959, { observations: observations.toReversed() }), result);
  assert.equal(inspect(960, { observations }).attempts.length, 2);
});

test("组织、范围、类别和收件代次均参与相应标识，拒绝和未来观察不触发", () => {
  const base = inspect(0);
  for (const other of [inspect(0, { tenant: "乙" }), inspect(0, { scope: "复核" }),
    inspect(0, { category: "结果未知", observations: [{ ...first, category: "结果未知" }] })]) {
    assert.notEqual(other.event, base.event);
    assert.notEqual(other.attempts[0].key, base.attempts[0].key);
  }
  const changed = inspect(0, { owner: { ...owner, generation: 2 } });
  assert.equal(changed.event, base.event);
  assert.notEqual(changed.attempts[0].key, base.attempts[0].key);
  assert.deepEqual(replayAlerts({ ...sample, observations: [second, { ...first, category: "校验拒绝" }] }, 0),
    { state: "无已登记异常", attempts: [] });
});

test("无动作的漏跑按计划和应触发时刻去重", () => {
  const missed = { at: 120, plan: "P", due: 60, category: "漏跑" } as const;
  const result = inspect(600, { category: "漏跑", observations: [
    missed, { ...missed, at: 240 }, { ...missed, due: 0 }, { ...missed, plan: "Q" }, first,
  ] });
  assert.equal(result.affected.length, 3);
});

test("本人接手不销账，失权转人工，迟到的接手不抹去已发生的升级", () => {
  for (const acceptedAt of [840, 900]) {
    const result = inspect(960, { acceptedAt });
    assert.equal(result.state, "本人已接手");
    assert.equal(result.attempts.length, 1);
    assert.equal(result.affected.length, 2);
  }
  const lost = inspect(960, { acceptedAt: 840, owner: { ...owner, revokedAt: 850 } });
  assert.equal(lost.state, "转受限人工队列");
  assert.equal(lost.attempts.length, 1);
  assert.equal(inspect(960, { acceptedAt: 901 }).attempts.length, 2);
});

test("同一有效账号只升级，不向未获准或已失权的代班投递", () => {
  const same = inspect(900, { deputy: { ...owner } });
  assert.equal(same.state, "已升级，等待接手");
  assert.equal(same.attempts.length, 1);
  for (const person of [undefined, { ...deputy, revokedAt: 900 }]) {
    const result = inspect(900, { deputy: person });
    assert.equal(result.state, "转受限人工队列");
    assert.equal(result.attempts.length, 1);
  }
  assert.equal(inspect(900, { owner: undefined }).attempts.length, 0);
});

test("未知回执按原投递键保留，不能视为接手或重发，独立代班可升级", () => {
  const unknown = { ...owner, receipt: "未知" } as const;
  const result = inspect(900, { owner: unknown });
  assert.deepEqual(result.pendingReceipts, [result.attempts[0].key]);
  assert.deepEqual(result.attempts.map(a => a.account), ["甲二", "甲三"]);
  assert.deepEqual(inspect(3000, { owner: unknown }), result);
  assert.equal(inspect(900, { owner: unknown, deputy: unknown }).attempts.length, 1);
  const taken = inspect(900, { owner: unknown, acceptedAt: 120 });
  assert.equal(taken.attempts.length, 1);
  assert.deepEqual(taken.pendingReceipts, result.pendingReceipts);
});

test("停用阻断旧计划，账号重启用仍保留组织待核，私人内容不进入交接", () => {
  const stopped = { stoppedAt: 0, reenabledAt: 300 };
  const result = inspect(960, stopped);
  assert.equal(result.accountReenabled, true);
  assert.equal(result.stopped, true);
  assert.equal(result.state, "转受限人工队列");
  assert.deepEqual(result.attempts, []);
  const pending = inspect(960, { stoppedAt: 900, category: "结果未知",
    observations: [{ ...first, category: "结果未知" }], owner: { ...owner, receipt: "未知" } });
  assert.equal(pending.affected.length, 1);
  assert.equal(pending.attempts.length, 1);
  assert.equal(pending.pendingReceipts.length, 1);
  assert.equal(pending.state, "转受限人工队列");
  const personal = { ...sample, kind: "私人" } as const;
  assert.deepEqual(replayAlerts(personal, 960), { state: "仅原账号可见", attempts: [] });
  assert.deepEqual(replayAlerts({ ...personal, ...stopped }, 960), { state: "私人任务已停止", attempts: [] });
});

const revocations = {
  owner: { ...owner, revokedAt: 600, receipt: "未知" },
  deputy: { ...deputy, revokedAt: 930, receipt: "未知" },
} as const;

test("首次收件人失权立即转人工，第 900 秒仍可独立升级", () => {
  const before = inspect(599, revocations);
  assert.equal(before.state, "等待本人接手");
  for (const at of [600, 601, 899]) {
    const result = inspect(at, revocations);
    assert.equal(result.state, "转受限人工队列");
    assert.deepEqual(result.attempts, before.attempts);
    assert.deepEqual(result.pendingReceipts, [before.attempts[0].key]);
  }
  for (const at of [900, 901, 929]) {
    const result = inspect(at, revocations);
    assert.equal(result.state, "已升级，等待代班接手");
    assert.deepEqual(result.attempts.map(a => a.notice.at), [0, 900]);
  }
});

test("升级后两人都失权转人工，两笔未知回执及投递历史重放不变", () => {
  const history = inspect(929, revocations).attempts;
  assert.equal(history.length, 2);
  for (const at of [930, 931, 1000]) {
    const result = inspect(at, revocations);
    assert.equal(result.state, "转受限人工队列");
    assert.deepEqual(result.attempts, history);
    assert.deepEqual(result.pendingReceipts, history.map(a => a.key));
    assert.deepEqual(inspect(at, { ...revocations,
      observations: [...sample.observations, ...sample.observations].reverse() }), result);
  }
});

test("升级后仅代班失权时提示本人接手，保留迟到接手及停用前的投递", () => {
  const changes = { deputy: revocations.deputy };
  const history = inspect(929, changes);
  assert.equal(history.state, "已升级，等待接手");
  for (const at of [930, 931]) {
    const result = inspect(at, changes);
    assert.equal(result.state, "已升级，等待本人接手");
    assert.deepEqual(result.attempts, history.attempts);
    assert.equal(inspect(at, { ...changes, acceptedAt: 930 }).state, "本人已接手");
    const stopped = inspect(at, { ...changes, stoppedAt: 930 });
    assert.equal(stopped.state, "转受限人工队列");
    assert.deepEqual(stopped.attempts, history.attempts);
    assert.deepEqual(stopped.pendingReceipts, history.pendingReceipts);
  }
});

test("失权同秒不能接手，已有接手失权后不得再次升级", () => {
  const taken = inspect(900, { ...revocations, acceptedAt: 599 });
  assert.equal(taken.state, "转受限人工队列");
  assert.equal(taken.attempts.length, 1);
  assert.deepEqual(inspect(900, { ...revocations, acceptedAt: 600 }), inspect(900, revocations));
  const atDeadline = inspect(900, { owner: { ...owner, revokedAt: 900 }, acceptedAt: 900 });
  assert.equal(atDeadline.state, "已升级，等待代班接手");
  assert.equal(atDeadline.attempts.length, 2);
});
