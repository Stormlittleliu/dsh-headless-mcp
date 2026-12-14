/** Pure, deterministic PTC advice; no side effects. */
const PERMS = new Set(["read-only", "workspace-write"]);
const KEYS = ["independentReads", "searches", "estimatedBytes", "repeatedCalls", "dependentWrites"];
const COUNTS = KEYS.slice(0, 4);
const plain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const assertBool = (v, label) => { if (v !== undefined && typeof v !== "boolean") throw new TypeError(`${label} must be a boolean.`); };
function asCount(v, label) {
  if (v === undefined) return 0;
  if (!Number.isSafeInteger(v) || v < 0) throw new TypeError(`${label} must be a non-negative integer.`);
  return v;
}
function normalizeSignals(v = {}) {
  if (!plain(v)) throw new TypeError("signals must be an object.");
  for (const key of Object.keys(v)) if (!KEYS.includes(key)) throw new TypeError(`signals.${key} is not supported.`);
  const signals = {};
  for (const key of COUNTS) signals[key] = asCount(v[key], `signals.${key}`);
  if (v.dependentWrites !== undefined && typeof v.dependentWrites !== "boolean") {
    throw new TypeError("dependentWrites must be a boolean.");
  }
  signals.dependentWrites = v.dependentWrites === true;
  return signals;
}

const EN_ACTION = /\b(?:read|inspect|scan|review|open|search|grep|find|summar|analy[sz])\w*\b/;
const EN_SCOPE = /\b(?:multiple|several|many|all|every|each|batch|bulk|multi-?file|across|repo(?:sitory)?|codebase|repeat\w*|files|directories|modules|packages)\b/;
const ZH_ACTION = /读取|阅读|查看|浏览|检查|扫描|搜索|查找|检索|grep|汇总|总结|概括|归纳|分析/i;
const ZH_SCOPE = /多个|全部|所有|批量|逐个|逐一|跨文件|重复|再次|反复|仓库|代码库/;
const ZH_MULTI = /文件[^。！？\n]{0,40}文件/;
const WRITE = /\b(?:writ\w*|edit\w*|modif\w*|apply|patch|rename|delete|remove|create|add|install|commit|push|update|fix)\b|\bmake\s+changes?\b/;
const INTERACTIVE = /\b(?:interact\w*|clarif\w*|ask (?:me|the user|before)|check with me|confirm\w*|approv\w*|prompt me|wait for)\b/;
const ZH_WRITE = /写入|修改|编辑|删除|重命名|更新|创建|新增|安装|提交|推送|应用更改/;
const ZH_INTERACTIVE = /交互|询问|确认|批准|审批|授权|许可|等待用户|提示用户|人工确认|征求/;

function suppressed(signals, task) {
  if (signals.dependentWrites) return true;
  const english = task.toLowerCase();
  return WRITE.test(english) || INTERACTIVE.test(english) || ZH_WRITE.test(task) || ZH_INTERACTIVE.test(task);
}
function batchEvidence(signals, task) {
  const reads = signals.independentReads, searches = signals.searches;
  if (reads >= 3 || searches >= 2 || signals.repeatedCalls >= 3 || signals.estimatedBytes >= 65536) return true;
  if (reads + searches >= 4 || (reads >= 2 && searches >= 1)) return true;
  const english = task.toLowerCase();
  if (EN_ACTION.test(english) && EN_SCOPE.test(english)) return true;
  if (ZH_ACTION.test(task) && (ZH_SCOPE.test(task) || ZH_MULTI.test(task))) return true;
  return (english.match(/\bgrep\b/g) || []).length >= 2;
}

export function advisePtc(input = {}) {
  if (!plain(input)) throw new TypeError("input must be an object.");
  const { task = "", permission = "read-only", ptc, defaultPtc = false, sessionId } = input;
  if (typeof task !== "string") throw new TypeError("task must be string.");
  if (!PERMS.has(permission)) throw new TypeError('permission must be "read-only" or "workspace-write".');
  assertBool(ptc, "ptc");
  assertBool(defaultPtc, "defaultPtc");
  if (sessionId !== undefined && typeof sessionId !== "string") throw new TypeError("sessionId must be string.");
  const signals = normalizeSignals(input.signals);
  const reasons = [];
  let recommended, mode, decision;

  if (typeof sessionId === "string" && sessionId) {
    decision = "pinned";
    mode = defaultPtc ? "ptc" : "native";
    recommended = defaultPtc;
    reasons.push(defaultPtc ? "Session pinned to PTC; no new advice." : "Session pinned to native; no new advice.");
  } else if (typeof ptc === "boolean") {
    decision = "explicit";
    mode = ptc ? "ptc" : "native";
    recommended = ptc;
    reasons.push(ptc
      ? "PTC explicitly enabled."
      : "Native explicitly selected.");
  } else if (defaultPtc) {
    decision = "default";
    mode = "ptc";
    const blocked = suppressed(signals, task);
    recommended = !blocked;
    reasons.push("Owner default enables PTC.");
    if (blocked) reasons.push("Writes, interaction, or approval suppress the recommendation.");
  } else {
    mode = "native";
    const blocked = suppressed(signals, task);
    recommended = !blocked && batchEvidence(signals, task);
    if (recommended) {
      decision = "suggest";
      reasons.push("Batch read/search or summaries suggest PTC.");
      reasons.push("Advisory only; native remains effective.");
    } else {
      decision = "default";
      reasons.push(blocked
        ? "Writes, interaction, or approval suppress the suggestion."
        : "No PTC choice or batch evidence; native remains the default.");
    }
  }
  return { recommended, reasons, mode, decision };
}
