// D5B 只复算 D5A 的四份虚构原账。无生产入口、存储或执行能力。
import { isDeepStrictEqual as same } from "node:util";

const names = { O: "OA", S: "电子签", W: "回写", F: "归档" };
type Channel = keyof typeof names;
type Proof = Record<string, string | number>;
type Item = "a" | "b";
const required: Item[] = ["a", "b"];

interface Rules {
  registration: Proof;
  items: Record<Item, Proof>;
  completion: Proof;
  rejection: Proof;
  mixed?: Proof;
}

// 原账固定的验收条件，回执不能自行指定必需项或降低验收要求。
const rules: Record<Channel, Rules> = {
  O: {
    registration: { form: "表1", flow: "流程1" },
    items: {
      a: { node: 1, approver: "a", decision: "通过" },
      b: { node: 2, approver: "b", decision: "通过" },
    },
    completion: { path: "a>b", closed: "通过" },
    rejection: { closed: "终审驳回", independentEffects: 0 },
  },
  S: {
    registration: { original: "d1", parties: "甲乙" },
    items: {
      a: { signer: "甲", seal: "甲章验真", original: "d1", version: 1 },
      b: { signer: "乙", seal: "乙章验真", original: "d1", version: 1 },
    },
    completion: { digest: "s2", chain: "IS:d1:s2验真", certificate: "IS:d1:s2完成" },
    rejection: { refusedBy: "乙", terminated: "IS", validSeals: 0 },
    mixed: { refusedBy: "乙", terminated: "IS", validSeals: 1 },
  },
  W: {
    registration: { changes: "a=3,b=5", batch: "B" },
    items: {
      a: { transaction: "wa", before: 1, committed: 2, readBack: 3 },
      b: { transaction: "wb", before: 1, committed: 2, readBack: 5 },
    },
    completion: { batchComplete: "IW:wa,wb" },
    rejection: { refused: "IW", commits: 0 },
    mixed: { refusedRow: "b", batch: "IW", commits: 1 },
  },
  F: {
    registration: { library: "档案库", volume: "卷1", manifest: 1 },
    items: {
      a: { archive: "fa", version: 1, digest: "h1", owner: "T", retention: "规则1" },
      b: { archive: "fb", version: 1, digest: "h2", owner: "T", retention: "规则1" },
    },
    completion: { sealed: "IF:卷1", index: "卷1:fa,fb可检索" },
    rejection: { returned: "IF", stored: 0 },
  },
};

export function sampleLedger(channel: Channel) {
  return {
    registration: "已核登记", channel, action: "A" + channel, key: "K" + channel,
    snapshot: "S" + channel, instance: "I" + channel, request: "R" + channel,
    tenant: "T", operator: "U", employee: "员工1", account: "X", grant: "G1",
    target: "07", batch: "B", body: "d1", attachment: "f1", approval: "p1",
  };
}
type Ledger = ReturnType<typeof sampleLedger>;

export function compareBinding(original: Ledger | null, proposed: Ledger) {
  return original && Object.hasOwn(names, original.channel) &&
    same(original, sampleLedger(original.channel)) && same(original, proposed)
    ? "绑定一致" : "停止";
}

export interface Evidence {
  binding: Ledger;
  event: string;
  version: number;
  verifiedBy: string;
  expires: number;
  registration: Proof;
  items: Partial<Record<Item, Proof>>;
  terminal?: Proof;
}

interface Progress {
  result: "已受理" | "部分完成" | "已办结" | "明确拒绝";
  checked: Item[];
  refused: Item[];
}
function attributable(original: Ledger, proof: Evidence) {
  return same(original, proof.binding) && proof.verifiedBy === "模拟独立验真" &&
    Number.isSafeInteger(proof.expires) && proof.expires > 10 &&
    Number.isSafeInteger(proof.version) && proof.version >= 1 &&
    typeof proof.event === "string" && !!proof.event.trim();
}

function classify(original: Ledger, proof: Evidence): Progress | undefined {
  const rule = rules[original.channel];
  if (!same(proof.registration, rule.registration) || !proof.items ||
      typeof proof.items !== "object" || Array.isArray(proof.items)) return;
  const checked = required.filter(id => same(proof.items[id], rule.items[id]));
  if (Object.keys(proof.items).length !== checked.length) return;
  if (proof.terminal === undefined) {
    if (original.channel === "O" && checked[0] === "b") return;
    return { result: checked.length ? "部分完成" : "已受理", checked, refused: [] };
  }
  if (checked.length === required.length && same(proof.terminal, rule.completion))
    return { result: "已办结", checked, refused: [] };
  if (!checked.length && same(proof.terminal, rule.rejection))
    return { result: "明确拒绝", checked, refused: [...required] };
  if (rule.mixed && same(checked, ["a"]) && same(proof.terminal, rule.mixed))
    return { result: "部分完成", checked, refused: ["b"] };
}

interface RecordEntry { proof: Evidence; progress: Progress }
function conflicts(a: RecordEntry, b: RecordEntry) {
  const [early, late] = a.proof.version < b.proof.version ? [a, b] : [b, a];
  if (early.proof.version === late.proof.version || early.proof.terminal)
    return !same(early.progress, late.progress);
  // OA 初审意见未独立生效。只有已核实关闭且零独立效果的较新终驳可以取代它。
  if (early.proof.binding.channel === "O" && same(early.progress.checked, ["a"]) &&
      late.progress.result === "明确拒绝") return false;
  return early.progress.checked.some(id => !late.progress.checked.includes(id));
}

type Step = "重开" | "停止等待" | "旧任务迟报" | "撤销在途" |
  { kind: "查询" | "迟到"; evidence: Evidence[]; before: Ledger | null; after: Ledger | null };

export function reconcile(original: Ledger | null, steps: Step[]) {
  let queries = 0, booked = 0;
  const counts = () => ({ queries, booked, executions: 0 });
  const hidden = () => ({ result: "隐藏" as const, queries, booked: 0, executions: 0 });
  if (!original || compareBinding(original, original) !== "绑定一致") return [hidden()];
  const history = new Map<string, RecordEntry>();
  const seen = new Map<string, Evidence>();
  let latest: RecordEntry | undefined;
  let frozen = false, uncertain = true, stopped = false, cancelling = false;
  function view() {
    const progress = latest?.progress;
    const checked = progress?.checked ?? [], refused = progress?.refused ?? [];
    return {
      result: frozen ? "冲突冻结" : uncertain ? "回执未知" : progress?.result ?? "回执未知",
      checked, refused, missing: required.filter(id => !checked.includes(id) && !refused.includes(id)),
      reason: frozen ? "证据冲突，请负责人核查原账" : uncertain ? "本次未核实" :
        refused.length === 1 ? "其余已拒绝，转人工" : progress?.result === "明确拒绝" ? "查看原申请" : "",
      stopped, cancelling, ...counts(),
    };
  }
  const trace: (ReturnType<typeof view> | ReturnType<typeof hidden>)[] = [];
  for (const step of steps) {
    if (step === "停止等待") stopped = true;
    if (step === "撤销在途") cancelling = true;
    if (typeof step === "object") {
      if (!same(step.before, original)) return [hidden()];
      const late = step.kind === "迟到";
      if (!late && !frozen && !latest?.proof.terminal) queries++;
      if (!same(step.after, original)) return [hidden()];
      if (!frozen && (late || !latest?.proof.terminal)) {
        const batch: RecordEntry[] = [];
        for (const proof of step.evidence) {
          if (!attributable(original, proof)) continue;
          // 先比原文。即使改动后的字段不再满足渠道条件，同号异文仍须冻结。
          const prior = seen.get(proof.event);
          if (prior && !same(prior, proof)) frozen = true;
          else seen.set(proof.event, proof);
          const progress = classify(original, proof);
          if (progress) batch.push({ proof, progress });
        }
        // 先核整组及历史，不因遍历顺序提前入账。无效项也不能被同批成功掩盖。
        // 迟到或缺证批中的有效凭据也参与跨批比对，但不能据此推进展示或入账。
        for (const entry of batch) {
          if (frozen || history.has(entry.proof.event)) continue;
          for (const prior of history.values()) {
            if (conflicts(prior, entry)) {
              frozen = true;
              break;
            }
          }
          if (!frozen) history.set(entry.proof.event, entry);
        }
        if (!late && !frozen) {
          uncertain = !batch.length || batch.length !== step.evidence.length;
          if (!uncertain) {
            for (const entry of batch) {
              if (!latest || entry.proof.version > latest.proof.version) latest = entry;
            }
            if (latest?.progress.result === "已办结") booked++;
          }
        }
      }
    }
    trace.push(view());
  }
  return trace;
}

// 样例生成器只负责把 D5A 代号展开为可逐字段删改的虚构凭据。
export function example(channel: Channel, code: string): Evidence {
  const rule = rules[channel];
  const version = code === "U1" ? 1 : code === "P2" ? 2 : 3;
  const evidence: Evidence = {
    binding: sampleLedger(channel), event: "E" + channel + version, version,
    verifiedBy: "模拟独立验真", expires: 20, registration: rule.registration, items: {},
  };
  switch (code) {
    case "U1": break;
    case "P2": evidence.items = { a: rule.items.a }; break;
    case "C3": case "E": case "B":
      evidence.items = rule.items;
      evidence.terminal = rule.completion;
      if (code === "E") evidence.expires = 9;
      if (code === "B") evidence.binding.action = "其他动作";
      break;
    case "M3":
      if (!rule.mixed) throw new Error("没有混合拒绝样例");
      evidence.items = { a: rule.items.a };
      evidence.terminal = rule.mixed;
      break;
    case "R3": case "V": evidence.terminal = rule.rejection; break;
    case "X":
      evidence.event = ""; // 只有提示，没有可归属的事件号。
      evidence.registration = { hint: { O: "链接", S: "短信", W: "当前值", F: "上传号" }[channel] };
      break;
    default: throw new Error("未知样例");
  }
  return structuredClone(evidence);
}

export function runExample(channel: Channel, sequence: string) {
  const original = sampleLedger(channel);
  const steps = sequence.split(" ").map((token): Step => {
    switch (token) {
      case "L": return "重开";
      case "H": return "停止等待";
      case "T": return "旧任务迟报";
      case "D": return "撤销在途";
      default: return {
        kind: token === "V" ? "迟到" : "查询",
        before: token === "G" ? null : original,
        after: token === "Z" ? { ...original, grant: "G2" } : original,
        evidence: token === "G" || token === "Z" ? [example(channel, "C3")] :
          token.split("+").map(code => example(channel, code)),
      };
    }
  });
  return reconcile(original, steps);
}

if (import.meta.main) {
  console.log("离线合成演练 · 不办理、不放行 · 次数均为模拟");
  for (const channel of Object.keys(names) as Channel[]) {
    const sequences = ["U1 P2 C3 L", "U1 R3", "X L C3", "P2 U1 P2 C3+C3", "C3+R3 L",
      ...{ O: ["D C3", "E B X"], S: ["P2 M3", "G"], W: ["H T L C3 L", "Z"], F: ["C3 L V"] }[channel]];
    for (const sequence of sequences) {
      const trace = runExample(channel, sequence);
      const last = trace.at(-1)!;
      const path = trace.map(row => {
        if (!("checked" in row)) return row.result;
        return [row.result, row.checked.length && "已核" + row.checked.join("、"),
          row.missing.length && "待核" + row.missing.join("、"), row.refused.length && "拒绝" + row.refused.join("、"),
          row.cancelling && "撤销待核", row.stopped && "已停止等待", row.reason].filter(Boolean).join(" · ");
      });
      console.log(names[channel], sequence, path.join(" → "),
        `（查 ${last.queries}，成 ${last.booked}，再执行 ${last.executions}）`);
    }
  }
}
