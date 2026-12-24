"use strict";

// Only the counter's initial value is known. Unsupported operands remain
// unknown, so a conjunction can exclude iteration zero but an unknown
// disjunct cannot. Limit recursion independently of the input's nesting.
function atZero(expression, counter, depth = 0) {
  if (depth > 16 || expression.length > 1024) return null;
  const text = expression.trim().toUpperCase();
  let nesting = 0;
  let wrapped = text.startsWith("(");
  let operator;
  const parts = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") nesting++;
    if (text[i] === ")" && --nesting < 0) return null;
    if (nesting) continue;
    if (i < text.length - 1) wrapped = false;
    if (text[i] !== "&" && text[i] !== "|") continue;
    if (operator && operator !== text[i]) return null;
    operator = text[i];
    parts.push(text.slice(start, i));
    if (text[i + 1] === operator) i++;
    start = i + 1;
  }
  if (nesting) return null;
  if (wrapped) return atZero(text.slice(1, -1), counter, depth + 1);
  if (operator) {
    parts.push(text.slice(start));
    const values = parts.map((part) => atZero(part, counter, depth + 1));
    const decisive = operator === "|";
    return values.includes(decisive) ? decisive : values.includes(null) ? null : !decisive;
  }
  const match =
    /^(#\w+|[+-]?\d+)\s*(==|=|<>|!=|>=|<=|>|<|\.GT\.|\.LT\.|\.EQ\.|\.NE\.|\.GE\.|\.LE\.)\s*(#\w+|[+-]?\d+)$/.exec(
      text,
    );
  if (!match) return null;
  const value = (operand) => (operand === "#" + counter ? 0 : Number(operand));
  const left = value(match[1]);
  const right = value(match[3]);
  if (!Number.isSafeInteger(left) || !Number.isSafeInteger(right)) return null;
  switch (match[2]) {
    case "==":
    case "=":
    case ".EQ.":
      return left === right;
    case "!=":
    case "<>":
    case ".NE.":
      return left !== right;
    case ">":
    case ".GT.":
      return left > right;
    case ">=":
    case ".GE.":
      return left >= right;
    case "<":
    case ".LT.":
      return left < right;
    case "<=":
    case ".LE.":
      return left <= right;
  }
}

function condition(record, counter) {
  return atZero(record.raw.slice(record.name.length), counter);
}

function skipsFirst(branch, loop, read) {
  // ELSEIF is evaluated only if all previous tests failed. Cache the
  // result for each arm, including repeated reads in the same record.
  const last = branch.alternatives?.at(-1) ?? branch.record;
  const key = branch.hasElse ? branch : last;
  const cached = loop.guards?.get(key);
  if (cached !== undefined) return cached;
  const counter = loop.record.target;
  const earlier = (test) => test !== last && condition(test, counter) === true;
  const excluded = earlier(branch.record) || branch.alternatives?.some(earlier) || false;
  if (read === last) return excluded;
  const atFirst = condition(last, counter);
  const result = excluded || (branch.hasElse ? atFirst === true : atFirst === false);
  (loop.guards ??= new Map()).set(key, result);
  return result;
}

function iterations(record) {
  const count = /^LOOP(?:#\w+)?\s+(\d+)$/i.exec(record.raw);
  return count && Number.isSafeInteger(Number(count[1])) ? Number(count[1]) : null;
}

function indexCounter(tail) {
  return /^\s*\(\s*#(\w+)\s*\)/.exec(tail)?.[1].toUpperCase();
}

// Summarize only definite writes. A nested literal-count loop covers its
// entire counter range without expanding it, even for very large bounds.
function firstWrites(records, loop, metrics, isCancelled, uncertainStart) {
  metrics.loopChecks++;
  const counter = loop.record.target;
  const writes = new Map();
  const nested = new Map();
  const stack = [];
  let definite = true;
  for (let i = loop.bodyStart; i < records.length; i++) {
    if ((i & 255) === 0 && isCancelled()) return null;
    const record = records[i];
    if (record.end >= uncertainStart) return null;
    if (record.mode !== "code" || record.kind === "preprocessor" || record.kind === "text")
      continue;
    const { name, target } = record;
    if (name === "IF") {
      const result = condition(record, counter);
      stack.push({ kind: name, before: definite, remaining: definite && result === false });
      definite &&= result === true;
    } else if (name === "ELSE" || name === "ELSEIF") {
      const branch = stack.at(-1);
      if (branch?.kind !== "IF") return null;
      const result = name === "ELSE" || condition(record, counter);
      definite = branch.remaining && result === true;
      branch.remaining &&= result === false;
    } else if (name === "ENDIF") {
      const branch = stack.pop();
      if (branch?.kind !== "IF") return null;
      definite = branch.before;
    } else if (name === "LOOP") {
      if (target === counter || nested.has(target)) return null;
      const count = iterations(record);
      stack.push({ kind: name, before: definite, target });
      if (target) nested.set(target, count);
      definite &&= count > 0;
    } else if (name === "ENDLOOP") {
      if (!stack.length) return writes;
      const branch = stack.pop();
      if (branch.kind !== "LOOP" || !/^ENDLOOP$/i.test(record.raw)) return null;
      nested.delete(branch.target);
      definite = branch.before;
    } else if (
      name === "EXIT_ITERATION" ||
      name === "DEL" ||
      record.refs.some(
        (ref) => ref.role !== "read" && (ref.name === counter || nested.has(ref.name)),
      )
    ) {
      return null;
    } else if (definite && target && (name === "LET" || name === "STO") && record.hasRhs) {
      const start = record.writeIndex ?? 0;
      let size = record.count ?? 1;
      if (record.indexed && record.writeIndex === null) {
        const index = indexCounter(record.raw.slice(record.raw.indexOf("#") + 1 + target.length));
        if (index !== counter && !nested.has(index)) continue;
        size = index === counter ? 1 : nested.get(index);
      }
      if (!writes.has(target)) writes.set(target, new Map());
      const ranges = writes.get(target);
      ranges.set(start, Math.max(ranges.get(start) ?? 0, start + size));
    }
  }
  return null;
}

function hasPreviousWrite(
  records,
  branches,
  record,
  ref,
  metrics,
  isCancelled,
  uncertainStart = Infinity,
) {
  // CADINP allows 32 nested loops. Bound the work on malformed input too.
  if (branches.length > 64) return false;
  for (let i = branches.length - 2; i >= 0; i--) {
    const loop = branches[i];
    if (loop.kind !== "LOOP" || !loop.record.target || !/^LOOP#/i.test(loop.record.raw)) continue;
    let guarded = false;
    for (let j = i + 1; j < branches.length; j++) {
      const branch = branches[j];
      if (branch.kind === "IF" && skipsFirst(branch, loop, record)) {
        guarded = true;
        break;
      }
    }
    if (!guarded) continue;
    if (loop.writes === undefined)
      loop.writes = firstWrites(records, loop, metrics, isCancelled, uncertainStart);
    const ranges = loop.writes?.get(ref.name);
    if (!ranges) continue;
    if (ref.indexed && ref.index === null) {
      const index = indexCounter(record.raw.slice(ref.end - record.start));
      const owner = branches.findLast(
        (branch) => branch.kind === "LOOP" && branch.record.target === index,
      );
      const count = owner && iterations(owner.record);
      if (count > 0 && ranges.get(0) >= count) return true;
    } else {
      const index = ref.index ?? 0;
      for (const [start, end] of ranges) if (start <= index && index < end) return true;
    }
  }
  return false;
}

module.exports = { hasPreviousWrite };
