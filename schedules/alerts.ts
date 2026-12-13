// B4B 仅从合成历史复算一个未结事件。时刻为相对秒数，输出是本地账本，不能作为发送指令。
type Recipient = {
  account: string;
  generation: number;
  revokedAt?: number;
  receipt: "已核实" | "未知";
};

type Observation = { at: number } & (
  | { action: string; category: "执行失败" | "结果未知" | "漏跑" | "校验拒绝" }
  | { plan: string; due: number; category: "漏跑" }
);

export type AlertCase = {
  tenant: string;
  scope: string;
  kind: "组织" | "私人";
  category: "执行失败" | "结果未知" | "漏跑";
  observations: readonly Observation[];
  owner?: Recipient;
  deputy?: Recipient;
  // 本人接手已核准，绑定本事件的负责人账号代次。停用对旧计划永久生效。
  acceptedAt?: number;
  stoppedAt?: number;
  reenabledAt?: number;
};

type Attempt = {
  key: string;
  account: string;
  level: 1 | 2;
  receipt: Recipient["receipt"];
  notice: { category: AlertCase["category"]; count: number; at: number; entry: "登录后复核" };
};

const escalationSeconds = 15 * 60;

function itemKey(row: Observation) {
  return JSON.stringify("action" in row ? ["动作", row.action] : ["计划", row.plan, row.due]);
}

export function replayAlerts(input: AlertCase, now: number) {
  const { tenant, scope, kind, category, owner, deputy, acceptedAt, stoppedAt } = input;
  const stopped = stoppedAt !== undefined && stoppedAt <= now;
  const accountReenabled = stopped && input.reenabledAt !== undefined
    && stoppedAt < input.reenabledAt && input.reenabledAt <= now;
  if (kind === "私人") return { state: stopped ? "私人任务已停止" : "仅原账号可见", attempts: [] } as const;

  const items = new Map<string, number>();
  for (const row of input.observations) {
    if (row.category !== category || row.at > now) continue;
    const key = itemKey(row);
    items.set(key, Math.min(items.get(key) ?? row.at, row.at));
  }
  const ordered = [...items].sort(([a, t], [b, u]) => t - u || (a < b ? -1 : a > b ? 1 : 0));
  if (!ordered.length) return { state: "无已登记异常", attempts: [] } as const;

  const [firstKey, firstAt] = ordered[0];
  const event = JSON.stringify([tenant, scope, category, firstKey]);
  const deadline = firstAt + escalationSeconds;
  const attempts: Attempt[] = [];
  function attempt(level: 1 | 2, recipient: Recipient, at: number) {
    attempts.push({
      key: JSON.stringify([tenant, event, level, recipient.account, recipient.generation]),
      account: recipient.account, level, receipt: recipient.receipt,
      notice: { category, count: ordered.filter(([, time]) => time <= at).length, at, entry: "登录后复核" },
    });
  }

  function eligible(person: Recipient | undefined, at: number): person is Recipient {
    return !!person && (person.revokedAt === undefined || at < person.revokedAt)
      && (stoppedAt === undefined || at < stoppedAt);
  }

  function decide() {
    if (!eligible(owner, firstAt)) return "转受限人工队列";
    attempt(1, owner, firstAt);
    const accepted = acceptedAt !== undefined && firstAt <= acceptedAt && acceptedAt <= now
      && eligible(owner, acceptedAt);
    // 历史投递按当时的资格复算，后续撤权不能抹去原投递或待核回执。
    const upgraded = deadline <= now && (!accepted || acceptedAt > deadline)
      && eligible(deputy, deadline);
    if (upgraded && (owner.account !== deputy.account || owner.generation !== deputy.generation)) {
      attempt(2, deputy, deadline);
    }

    const ownerAvailable = eligible(owner, now);
    if (accepted) return ownerAvailable ? "本人已接手" : "转受限人工队列";
    if (now < deadline) return ownerAvailable ? "等待本人接手" : "转受限人工队列";
    if (!upgraded) return "转受限人工队列";
    if (!eligible(deputy, now)) return ownerAvailable ? "已升级，等待本人接手" : "转受限人工队列";
    return ownerAvailable ? "已升级，等待接手" : "已升级，等待代班接手";
  }

  const state = decide();
  return {
    event, firstAt, affected: ordered.map(([key]) => key), state, attempts,
    pendingReceipts: attempts.filter(a => a.receipt === "未知").map(a => a.key),
    stopped, accountReenabled,
  } as const;
}

if (import.meta.main) {
  const owner: Recipient = { account: "甲二", generation: 1, receipt: "已核实" };
  const deputy = { ...owner, account: "甲三" };
  const sample: AlertCase = {
    tenant: "甲", scope: "归档", category: "执行失败", kind: "组织", owner, deputy,
    observations: Array(3).fill([
      { at: 0, action: "批次12", category: "执行失败" },
      { at: 240, action: "批次13", category: "执行失败" },
    ]).flat(),
  };
  console.log("虚构离线演练｜09:00 起算，15 分钟仅供复算。实际通知、外查、执行均为 0。");
  function show(label: string, seconds: number, changes: Partial<AlertCase> = {}) {
    const result = replayAlerts({ ...sample, ...changes }, seconds);
    const history = result.attempts.map(a =>
      `+${a.notice.at / 60}分 ${a.account}（${a.notice.count}项，回执${a.receipt}）`).join("、");
    const summary = result.event !== undefined
      ? `未结 ${result.affected.length} 项，投递待核 ${result.pendingReceipts.length} 笔` : "";
    console.log(`${label}｜${result.state} ${summary}｜模拟投递 ${result.attempts.length} 次 ${history}`);
  }
  show("6 次观察，09:14", 840);
  show("09:15", 900);
  show("09:16 重放", 960);
  show("09:14 接手", 960, { acceptedAt: 840 });
  show("接手后失权", 960, { acceptedAt: 840, owner: { ...owner, revokedAt: 850 } });
  const revoked = {
    owner: { ...owner, revokedAt: 600, receipt: "未知" },
    deputy: { ...deputy, revokedAt: 930, receipt: "未知" },
  } as const;
  show("09:10 本人失权", 600, revoked);
  show("09:15 代班仍获准", 900, revoked);
  show("09:15:30 双方失权", 930, revoked);
  show("09:15:30 仅代班失权", 930, { deputy: revoked.deputy });
  show("代班为本人", 960, { deputy: owner });
  show("无获准代班", 960, { deputy: undefined });
  show("一级回执未知", 960, { owner: { ...owner, receipt: "未知" } });
  show("账号重启用，旧计划仍停", 960, { stoppedAt: 0, reenabledAt: 300 });
  show("私人任务停用", 960, { kind: "私人", stoppedAt: 0 });
}
