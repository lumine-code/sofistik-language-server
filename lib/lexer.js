"use strict";

const { SchemaResolver, upper } = require("./schema-resolver");
const { rootCommand, applyArgumentEnd } = require("./root-commands");
const { directiveName } = require("./preprocessor-syntax");

const VARIABLES = new Set(["LET", "STO", "RCL", "DEL", "PRT", "DBG"]);
const TEXT_RECORDS = new Set(["HEAD", "KOPF", "TXA", "TXB", "TXE"]);
const TEXT_BLOCKS = new Set(["TXAB", "TXBB", "TXEB"]);
const CONTROLS = new Set(["IF", "ELSEIF", "ELSE", "ENDIF", "LOOP", "ENDLOOP"]);
const ROOT = /^(?:[+\-$]?)PROG$/i;
const TEXT_OPEN = /^<TEXT(?=[>, \t]|$)/i;
const TEXT_CLOSE = /^<[/\\]TEXT>/i;
const PICTURE = /^<\/?PICT>/i;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*|^\d+/;
const MACRO_NAME = /^[#]?[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
// Reuse immutable language facts in the stack container. Adding enumerable
// fields to every retained line snapshot substantially expands its storage.
const LANGUAGE_STATES = new Map();
function inputLanguage(value, fallback, resolved) {
  const key = `${value || ""}:${fallback || ""}:${resolved}`;
  if (!LANGUAGE_STATES.has(key))
    LANGUAGE_STATES.set(key, Object.freeze({ value, fallback, resolved }));
  return LANGUAGE_STATES.get(key);
}
const FUNCTIONS = new Set([
  "ABS",
  "ACOS",
  "ASIN",
  "ATAN",
  "ATAN2",
  "COS",
  "COSH",
  "EXP",
  "INT",
  "KWH",
  "KWL",
  "LIT",
  "LOG",
  "LOG10",
  "MAX",
  "MIN",
  "MOD",
  "ROUND",
  "SIGN",
  "SIN",
  "SINH",
  "SQR",
  "SQRT",
  "TAN",
  "TANH",
  "TRUNC",
]);

const point = (line, character) => ({ line, character });
const range = (line, start, end) => ({ start: point(line, start), end: point(line, end) });
const compare = (a, b) => a.line - b.line || a.character - b.character;
const contains = (r, p) => compare(r.start, p) <= 0 && compare(p, r.end) <= 0;
// Line snapshots share immutable stack tails. Copying the whole nesting stack
// for every line makes unfinished or deeply nested input consume quadratic memory.
const STACKS = Symbol("lexicalStacks");
const INITIAL_LANGUAGE = Symbol("initialInputLanguage");
const languageFor = (state) => state[STACKS]?.language ?? state[INITIAL_LANGUAGE];
const pushStack = (parent, value) => {
  let hash = parent?.hash ?? 2166136261;
  for (let index = 0; index < value.length; index++)
    hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  hash = Math.imul(hash ^ 0xffff, 16777619);
  return { value, parent, length: (parent?.length ?? 0) + 1, hash };
};
const stackFrom = (values) => values.reduce((parent, value) => pushStack(parent, value), null);
const stackFor = (state, name) => (state[STACKS] ? state[STACKS][name] : stackFrom(state[name]));
const stackValues = (stack) => {
  const values = new Array(stack?.length ?? 0);
  for (let node = stack; node; node = node.parent) values[node.length - 1] = node.value;
  return values;
};
const stackProperties = {
  macros: {
    enumerable: true,
    get() {
      return stackValues(this[STACKS].macros);
    },
  },
  controls: {
    enumerable: true,
    get() {
      return stackValues(this[STACKS].controls);
    },
  },
};
const clone = (state) => {
  const snapshot = {};
  for (const key of Object.keys(state)) {
    if (key !== "macros" && key !== "controls") snapshot[key] = state[key];
  }
  snapshot.tableHeader = state.tableHeader?.slice() ?? null;
  snapshot.continuationUsedParams = state.continuationUsedParams.slice();
  Object.defineProperty(snapshot, STACKS, {
    value: {
      macros: stackFor(state, "macros"),
      controls: stackFor(state, "controls"),
      language: languageFor(state),
    },
  });
  // Keep the exported scanLine snapshots' array shape, materializing it only
  // when an external caller reads a stack rather than while indexing.
  Object.defineProperties(snapshot, stackProperties);
  return snapshot;
};
const sameStack = (left, right) => {
  // A fingerprint rejects different deep stacks without walking them on every
  // suffix line. Equal fingerprints still need an exact comparison.
  if ((left?.length ?? 0) !== (right?.length ?? 0) || (left?.hash ?? 0) !== (right?.hash ?? 0))
    return false;
  while (left !== right) {
    if (!left || !right || left.value !== right.value) return false;
    left = left.parent;
    right = right.parent;
  }
  return true;
};
const sameState = (left, right) => {
  if (left.continuationRoot !== right.continuationRoot) return false;
  for (const key of Object.keys(left)) {
    if (key === "macros" || key === "controls") continue;
    const before = left[key];
    const after = right[key];
    if (Array.isArray(before)) {
      if (
        !Array.isArray(after) ||
        before.length !== after.length ||
        before.some((value, index) => value !== after[index])
      )
        return false;
    } else if (before !== after) return false;
  }
  return (
    languageFor(left) === languageFor(right) &&
    sameStack(stackFor(left, "macros"), stackFor(right, "macros")) &&
    sameStack(stackFor(left, "controls"), stackFor(right, "controls"))
  );
};
const stackTop = (state, name) => stackFor(state, name)?.value ?? null;
const pushStateStack = (state, name, value) => {
  state[STACKS][name] = pushStack(stackFor(state, name), value);
};
const popStateStack = (state, name) => {
  state[STACKS][name] = stackFor(state, name)?.parent ?? null;
};
function lastStartAt(items, character) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (items[middle].start <= character) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

function initialState(target) {
  const language = target.language ?? target.keywords?.getLanguage?.();
  const state = {
    module: target.module ? upper(target.module) : null,
    command: target.command ? upper(target.command) : null,
    scopeId: target.scopeId ?? "document:0",
    scopePrefix: target.scopePrefix ?? target.uri ?? "document",
    scopeCounter: 0,
    segmentCounter: 0,
    tableHeader: null,
    mode: "code",
    continued: false,
    continuationParam: null,
    continuationAwaitingValue: false,
    continuationListValue: false,
    continuationValuePosition: null,
    continuationUsedParams: [],
    continuationPosition: 0,
    continuationTableHeader: false,
    depth: 0,
    macros: [],
    macroCounter: 0,
    controls: [],
    pictureDepth: 0,
  };
  if (language)
    Object.defineProperty(state, INITIAL_LANGUAGE, {
      value: inputLanguage(language, language, false),
    });
  return state;
}

// The sigil and opening parenthesis have already been recognized. Never
// borrow a closing parenthesis from outside the current literal.
function substitutionEnd(text, start, limit) {
  let depth = 1;
  for (let index = start + 2; index < limit; index++) {
    if (text[index] === "(") depth++;
    else if (text[index] === ")" && --depth === 0) return index + 1;
  }
  return -1;
}

// Tokens retain line-relative UTF-16 offsets, so inserting lines does not
// rewrite every token in the unchanged suffix.
function scanLine(text, incoming, resolver) {
  const state = clone(incoming);
  const records = [];
  const occurrences = [];
  const declarations = [];
  const includeEntries = [];
  const diagnostics = [];
  const tokens = [];
  let fragment = [];
  let fragmentStart = 0;
  let fragmentState = clone(state);
  let atHead = !state.continued;
  const blockCodeAt = (offset) => {
    const name = upper(
      text
        .slice(offset)
        .match(/^\s*(#[A-Za-z]+|\$(?:PROG|APPLY)(?=\s|$)|[^\s,;!=$#@"[\]()<>]+)/i)?.[1],
    );
    return (
      ROOT.test(name) ||
      ["END", "ENDE", "TXEN"].includes(name) ||
      CONTROLS.has(name) ||
      (name.startsWith("#") && directiveName(name.slice(1)) !== undefined)
    );
  };
  let implicitText = state.mode === "legacy" && atHead && !blockCodeAt(0);
  let defineValue = false;
  let defining = false;
  let conditionValue = false;
  let depth = state.continued ? state.depth : 0;
  let continued = false;
  const emit = (type, start, end, extra = {}) => {
    const token = {
      type,
      start,
      end,
      value: text.slice(start, end),
      depth,
      mode: implicitText ? "text" : state.mode,
      ...extra,
    };
    tokens.push(token);
    fragment.push(token);
    return token;
  };
  const addOccurrence = (token, namespace, role = "read", extra = {}) => {
    const prefix = namespace === "macro" ? 2 : 1;
    const start = token.nameStart ?? token.start + prefix;
    const end = token.nameEnd ?? token.end;
    const name = text.slice(start, end);
    if (!name || token.incomplete) return;
    occurrences.push({
      name,
      canonicalName: upper(name),
      namespace,
      role,
      start,
      end,
      scopeId: state.scopeId,
      macro: stackTop(state, "macros"),
      storage: "local",
      ...extra,
    });
  };
  // Keep the enclosing string as a single record argument. Only explicit
  // format expressions expose runtime variables inside quoted CADINP text.
  const stringReferences = (start, end, allowFormats = false) => {
    let formatEnd = -1;
    for (let index = start; index < end; index++) {
      if (text.startsWith("$(", index)) {
        const close = substitutionEnd(text, index, end);
        if (close < 0) break;
        addOccurrence({ start: index, end: close - 1 }, "macro", "read", {
          scopeId: "preprocessor",
          storage: "macro",
        });
        index = close - 1;
      } else if (allowFormats && text[index] === "#") {
        if (index >= formatEnd && text[index + 1] === "(") {
          formatEnd = substitutionEnd(text, index, end);
          if (formatEnd < 0) {
            allowFormats = false;
            continue;
          }
          // CADINP also accepts a bare variable as in #(R1,9.1).
          const bare = text.slice(index + 2, formatEnd).match(/^\s*([A-Za-z_]\w*)\s*[,)]/);
          if (bare) {
            const nameStart = index + 2 + bare[0].indexOf(bare[1]);
            addOccurrence({ nameStart, end: nameStart + bare[1].length }, "variable");
          }
        } else if (index < formatEnd) {
          const name = text.slice(index + 1).match(NAME)?.[0];
          if (name) {
            addOccurrence({ start: index, end: index + 1 + name.length }, "variable", "read", {
              sigilStart: index,
            });
            index += name.length;
          }
        }
      }
    }
  };
  const finish = (end, joinsNext = false) => {
    const meaningful = fragment.filter(
      (token) => !["comment", "continuation"].includes(token.type),
    );
    const first = meaningful[0];
    const name = upper(first?.value);
    let kind =
      state.mode === "legacy" && implicitText
        ? "text"
        : !atHead && state.continuationRoot
          ? "root"
          : "record";
    let commandOffset = 0;
    let resolution = { info: null, assignments: [], confidence: false };
    if (first && ["code", "legacy"].includes(first.mode) && atHead) {
      // Native CADINP chooses its keyword language from the introductory
      // HEAD/KOPF record. LET and control records may precede that header;
      // a later header cannot switch a language already selected by input.
      if (
        state.mode === "code" &&
        !languageFor(state)?.resolved &&
        ["HEAD", "KOPF"].includes(name)
      ) {
        state[STACKS].language = inputLanguage(
          name === "KOPF" ? "de" : "en",
          languageFor(state)?.fallback,
          true,
        );
      }
      if (ROOT.test(name)) {
        kind = "program";
        state.mode = "code";
        state.module = meaningful[1]?.value ? upper(meaningful[1].value) : null;
        state.command = null;
        if (languageFor(state))
          state[STACKS].language = inputLanguage(
            languageFor(state).fallback,
            languageFor(state).fallback,
            false,
          );
        state.tableHeader = null;
        state.continuationParam = null;
        state.continuationPosition = 0;
        state.scopeCounter++;
        state.segmentCounter = 0;
        state.scopeId = `${state.scopePrefix}:program:${state.scopeCounter}:0`;
        state[STACKS].controls = null;
        const moduleToken = meaningful[1];
        if (moduleToken) {
          moduleToken.role = "module";
          declarations.push({
            name: state.module,
            canonicalName: state.module,
            namespace: "module",
            kind: 2,
            role: "definition",
            start: moduleToken.start,
            end: moduleToken.end,
            symbolStart: first.start,
            symbolEnd: end,
            scopeId: state.scopeId,
            storage: "local",
          });
        }
        first.role = "keyword";
      } else if (["END", "ENDE"].includes(name)) {
        kind = "end";
        state.command = null;
        state.tableHeader = null;
        state.continuationParam = null;
        state.continuationPosition = 0;
        state.segmentCounter++;
        state.scopeId = `${state.scopePrefix}:program:${state.scopeCounter}:${state.segmentCounter}`;
        if (state.mode === "legacy") state.mode = "code";
      } else if (rootCommand(name)) {
        kind = "root";
        state.module = null;
        state.command = null;
        state.tableHeader = null;
      } else if (first.type === "preprocessor") {
        kind = "preprocessor";
        const directive = name.slice(1);
        const argument = meaningful[1];
        if (directive === "DEFINE" && argument) {
          const macroName = argument.value;
          if (MACRO_NAME.test(argument.value)) {
            const declaration = {
              name: macroName,
              canonicalName: upper(macroName),
              namespace: "macro",
              kind: 12,
              role: "definition",
              start: argument.start,
              end: argument.end,
              symbolStart: first.start,
              symbolEnd: end,
              scopeId: "preprocessor",
              storage: "macro",
            };
            declarations.push(declaration);
            const found = occurrences.find(
              (item) => item.start === declaration.start && item.end === declaration.end,
            );
            if (found) occurrences.splice(occurrences.indexOf(found), 1);
            occurrences.push({ ...declaration, symbolStart: undefined, symbolEnd: undefined });
            if (!meaningful.some((token) => token.type === "equals"))
              pushStateStack(state, "macros", `${upper(macroName)}:${++state.macroCounter}`);
            argument.role = "macro";
          }
        } else if (directive === "ENDDEF") {
          if (stackFor(state, "macros")) popStateStack(state, "macros");
          else if (resolver.moduleNames().includes(state.module))
            diagnostics.push({
              start: first.start,
              end: first.end,
              message: "#ENDDEF has no matching #DEFINE.",
              code: "orphan-enddef",
            });
        } else if (directive === "INCLUDE" && argument) {
          const args = meaningful.slice(1);
          const raw = text.slice(argument.start, args.at(-1).end).trim();
          const literal =
            args.length === 1 &&
            ["word", "string"].includes(argument.type) &&
            !argument.dynamic &&
            !argument.incomplete;
          includeEntries.push({
            name: argument.literal ?? raw,
            argument: raw,
            start: argument.start,
            end: args.at(-1).end,
            kind: literal
              ? argument.type === "string" || /[\\/.]/.test(raw)
                ? "static"
                : "macro"
              : "dynamic",
            scopeId: state.scopeId,
            module: state.module,
            command: state.command,
          });
          if (literal && argument.type === "word") {
            occurrences.push({
              name: raw,
              canonicalName: upper(raw),
              namespace: "macro",
              role: "include",
              start: argument.start,
              end: argument.end,
              scopeId: "preprocessor",
              storage: "macro",
            });
          }
        } else if (directive === "UNDEF" && argument) {
          const found = occurrences.find(
            (item) => item.start === argument.nameStart && item.end === argument.nameEnd,
          );
          if (found) occurrences.splice(occurrences.indexOf(found), 1);
          occurrences.push({
            name: argument.value,
            canonicalName: upper(argument.value),
            namespace: "macro",
            role: "undef",
            start: argument.start,
            end: argument.end,
            scopeId: "preprocessor",
            storage: "macro",
          });
        }
      } else if (["@KEY", "@CDB"].includes(name)) {
        kind = "cdb";
      } else if (VARIABLES.has(name) && meaningful[1]?.type === "variable") {
        kind = "variable";
        // Variable commands end tables; ordinary command auxiliaries stay transparent.
        if (state.tableHeader) {
          state.command = null;
          state.tableHeader = null;
        }
        const token = meaningful[1];
        const occurrence = occurrences.find(
          (item) => item.start === token.nameStart && item.end === token.nameEnd,
        );
        let valueStart = 2;
        if (meaningful[valueStart]?.value === "(" && meaningful[valueStart].start === token.end) {
          valueStart++;
          while (
            valueStart < meaningful.length &&
            !(meaningful[valueStart].value === ")" && meaningful[valueStart].depth === 0)
          )
            valueStart++;
          valueStart++;
        }
        const assigns = name === "LET" || (name === "STO" && meaningful.length > valueStart);
        const storage = name === "STO" ? "persistent" : name === "RCL" ? "external" : "local";
        if (occurrence)
          Object.assign(occurrence, {
            role: assigns
              ? "write"
              : name === "RCL"
                ? "import"
                : name === "DEL"
                  ? "delete"
                  : "read",
            storage,
            wildcard:
              name === "DEL" &&
              /[*?]/.test(text.slice(token.end, meaningful[valueStart]?.end ?? token.end)),
          });
        if (assigns)
          declarations.push({
            name: token.value.slice(1),
            canonicalName: upper(token.value.slice(1)),
            namespace: "variable",
            kind: 13,
            role: "definition",
            start: token.nameStart,
            end: token.nameEnd,
            symbolStart: first.start,
            symbolEnd: end,
            scopeId: state.scopeId,
            storage,
            macro: stackTop(state, "macros"),
          });
      } else if (name === "LOOP" || name === "IF") {
        kind = "control";
        pushStateStack(state, "controls", name);
        if (
          name === "LOOP" &&
          state.mode !== "legacy" &&
          meaningful[1]?.type === "variable" &&
          meaningful[1].start === first.end
        ) {
          const token = meaningful[1];
          const occurrence = occurrences.find((item) => item.start === token.nameStart);
          if (occurrence) occurrence.role = "write";
          declarations.push({
            name: token.value.slice(1),
            canonicalName: upper(token.value.slice(1)),
            namespace: "variable",
            kind: 13,
            role: "definition",
            start: token.nameStart,
            end: token.nameEnd,
            symbolStart: first.start,
            symbolEnd: end,
            scopeId: state.scopeId,
            storage: "local",
            macro: stackTop(state, "macros"),
          });
        }
      } else if (["ENDLOOP", "ENDIF", "ELSE", "ELSEIF"].includes(name)) {
        kind = "control";
        const expected = name === "ENDLOOP" ? "LOOP" : "IF";
        if (stackTop(state, "controls") === expected) {
          if (name.startsWith("END")) popStateStack(state, "controls");
        } else if (resolver.moduleNames().includes(state.module))
          diagnostics.push({
            start: first.start,
            end: first.end,
            message: `${name} has no matching ${expected}.`,
            code: "orphan-control",
          });
      } else if (first.type === "picture") {
        kind = "picture";
        state.pictureDepth = Math.max(0, state.pictureDepth + (name.startsWith("</") ? -1 : 1));
      } else if (name === "TXEN") {
        kind = "command";
        state.command = name;
        state.tableHeader = null;
        state.mode = "code";
        first.role = "command";
        commandOffset = 1;
      } else if (state.mode === "legacy" && name !== "TXEN") {
        kind = "text";
      } else if (TEXT_BLOCKS.has(name)) {
        kind = "text";
        state.command = name;
        state.mode = "legacy";
        first.role = "command";
      } else if (
        !(meaningful[1]?.type === "comma" && meaningful[1].depth === 0) &&
        resolver.lookup(state.module, name, languageFor(state)?.value)
      ) {
        state[STACKS].language = inputLanguage(
          languageFor(state)?.value,
          languageFor(state)?.fallback,
          true,
        );
        state.command = name;
        state.tableHeader = null;
        state.continuationParam = null;
        state.continuationPosition = 0;
        commandOffset = 1;
        first.role = "command";
        kind = "command";
        if (TEXT_BLOCKS.has(name)) state.mode = "legacy";
        if (name === "TXEN") state.mode = "code";
      }
    }
    if (
      ["record", "command"].includes(kind) &&
      meaningful.every((token) => token.mode === "code")
    ) {
      resolution = resolver.resolve(
        meaningful,
        state,
        commandOffset,
        joinsNext,
        languageFor(state)?.value,
      );
      for (const { token, ...assignment } of resolution.assignments)
        Object.assign(token, assignment);
      if (resolution.tableHeader) state.tableHeader = resolution.tableHeader;
      else if (state.continuationTableHeader) state.tableHeader = null;
    }
    if (
      first &&
      !["text", "text-header", "legacy"].includes(first.mode) &&
      !implicitText &&
      kind !== "preprocessor"
    ) {
      // CADINP permits bare variable identifiers after a leading equals sign.
      // A tokenizer is sufficient here; it does not evaluate the expression.
      let math = false;
      let mathParam = null;
      const expressionRecord =
        ["variable", "control", "cdb"].includes(kind) || Boolean(resolution.info);
      for (let index = 0; index < meaningful.length; index++) {
        const token = meaningful[index];
        if (token.type === "equals") {
          const previousToken = meaningful[index - 1];
          math =
            expressionRecord &&
            !token.repeatValue &&
            (kind === "variable" ||
              (previousToken?.role !== "param" && previousToken?.end !== token.start));
          mathParam = token.param;
          continue;
        }
        if (
          token.role === "param" ||
          (math && kind !== "variable" && mathParam && token.param !== mathParam)
        )
          math = false;
        if (!math || token.type !== "word" || token.value.startsWith("@")) continue;
        for (const match of token.value.matchAll(/(?:^|[^A-Za-z0-9_.])([A-Za-z_][A-Za-z0-9_]*)/g)) {
          const variableName = match[1];
          if (FUNCTIONS.has(upper(variableName))) continue;
          const start = token.start + match.index + match[0].length - variableName.length;
          occurrences.push({
            name: variableName,
            canonicalName: upper(variableName),
            namespace: "variable",
            role: "read",
            syntax: "bare-expression",
            start,
            end: start + variableName.length,
            scopeId: state.scopeId,
            storage: "local",
            macro: stackTop(state, "macros"),
          });
        }
      }
      if (name === "LOOP") {
        const argument =
          meaningful[1]?.type === "variable" && meaningful[1].start === first.end
            ? meaningful[2]
            : meaningful[1];
        const following = meaningful[meaningful.indexOf(argument) + 1];
        const functionCall =
          FUNCTIONS.has(upper(argument?.value)) &&
          following?.value === "(" &&
          following.start === argument?.end;
        if (
          argument?.type === "word" &&
          /^[A-Za-z_][A-Za-z0-9_]*$/.test(argument.value) &&
          !functionCall
        ) {
          occurrences.push({
            name: argument.value,
            canonicalName: upper(argument.value),
            namespace: "variable",
            role: "read",
            syntax: "loop-array",
            start: argument.start,
            end: argument.end,
            scopeId: state.scopeId,
            storage: "local",
            macro: stackTop(state, "macros"),
          });
        }
      }
      if (kind === "command" || kind === "record") {
        for (const token of meaningful) {
          if (
            state.command !== "GETN" ||
            upper(token.param) !== "VAR" ||
            token.role !== "value" ||
            token.type !== "word" ||
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(token.value)
          )
            continue;
          const item = {
            name: token.value,
            canonicalName: upper(token.value),
            namespace: "variable",
            role: "write",
            syntax: "getn-output",
            start: token.start,
            end: token.end,
            scopeId: state.scopeId,
            storage: "local",
            macro: stackTop(state, "macros"),
          };
          occurrences.push(item);
          declarations.push({
            ...item,
            role: "definition",
            kind: 13,
            symbolStart: first.start,
            symbolEnd: end,
          });
        }
      }
    }
    const schemaRecord = ["record", "command"].includes(kind);
    const context = {
      module: state.module,
      language: languageFor(state)?.value,
      command: schemaRecord ? state.command : null,
      scopeId: state.scopeId,
      tableHeader: state.tableHeader?.slice() ?? null,
      forms: schemaRecord
        ? (resolution.info?.forms ??
          resolver.lookup(state.module, state.command, languageFor(state)?.value)?.forms ??
          [])
        : [],
      schema: resolution.info?.schema ?? null,
      confidence: resolution.confidence,
      mode: state.mode,
      implicitText,
    };
    records.push({
      start: fragmentStart,
      end,
      tokens: fragment,
      kind,
      context,
      before: fragmentState,
      param: resolution.param ?? null,
      activeParameter: resolution.assignments.at(-1)?.activeParameter ?? null,
      tableDefinition: Boolean(resolution.tableHeader),
      continuedFromPrevious: !atHead,
      continued: joinsNext,
    });
    state.continued = joinsNext;
    const continuedRoot = joinsNext
      ? atHead
        ? rootCommand(first?.value ?? "")
        : state.continuationRoot
      : null;
    // Most snapshots have no root continuation. Avoid adding another field
    // to every ordinary line in large or deeply nested source files.
    if (continuedRoot) state.continuationRoot = continuedRoot;
    else delete state.continuationRoot;
    state.continuationTableHeader = joinsNext && Boolean(resolution.tableHeader);
    state.continuationParam = joinsNext ? (resolution.param ?? state.continuationParam) : null;
    state.continuationAwaitingValue = joinsNext
      ? (resolution.awaitingValue ?? state.continuationAwaitingValue)
      : false;
    state.continuationListValue = joinsNext
      ? (resolution.awaitingListValue ?? state.continuationListValue)
      : false;
    state.continuationValuePosition = joinsNext ? (resolution.valuePosition ?? null) : null;
    state.continuationUsedParams = joinsNext
      ? (resolution.usedParams ?? state.continuationUsedParams)
      : [];
    state.continuationPosition = joinsNext
      ? resolution.positional === undefined
        ? state.continuationPosition
        : resolution.positional
      : 0;
    state.depth = joinsNext ? depth : 0;
    fragment = [];
    atHead = !joinsNext;
    fragmentStart = end;
    fragmentState = clone(state);
    defineValue = false;
    defining = false;
    conditionValue = false;
    implicitText =
      state.mode === "legacy" && atHead && !blockCodeAt(end + (text[end] === ";" ? 1 : 0));
  };

  for (let index = 0; index < text.length;) {
    const start = index;
    const character = text[index];
    if (text.startsWith("ï»¿", index)) {
      index += 3;
      continue;
    }
    if (/\s/.test(character) || character === "\uFEFF") {
      index++;
      continue;
    }
    const rootArgument =
      atHead && fragment.length === 1
        ? rootCommand(fragment[0].value)
        : !atHead && !fragment.length
          ? state.continuationRoot
          : null;
    if (!implicitText && state.mode === "code" && rootArgument) {
      // SYS passes its whole tail to the shell. CADINP quotes, comments,
      // semicolons, variables and continuations do not apply to that text.
      // APPLY takes a filename but retains normal comments and separators.
      const { end, unclosedQuote } =
        rootArgument === "sys" ? { end: text.length } : applyArgumentEnd(text, index);
      if (end > index) {
        emit("string", index, end, {
          literal: text.slice(index, end),
          literalStart: index,
          literalEnd: end,
          dynamic: text.slice(index, end).includes("$("),
          role: "text",
        });
        stringReferences(index, end);
        if (unclosedQuote !== undefined)
          diagnostics.push({
            start: unclosedQuote,
            end,
            message: "Unterminated quoted value.",
            code: "unterminated-string",
          });
        index = end;
        continue;
      }
    }
    if (state.mode === "text" && TEXT_CLOSE.test(text.slice(index))) {
      const end = index + text.slice(index).match(TEXT_CLOSE)[0].length;
      emit("text-end", index, end);
      finish(end);
      state.mode = "code";
      fragmentState = clone(state);
      index = end;
      continue;
    }
    if (!implicitText && state.mode === "code" && TEXT_OPEN.test(text.slice(index))) {
      emit("text-open", index, index + 5);
      state.mode = "text-header";
      index += 5;
      continue;
    }
    if (state.mode === "text-header" && character === ">") {
      emit("text-header-end", index, ++index);
      state.mode = "text";
      continue;
    }
    if (!implicitText && state.mode === "code" && PICTURE.test(text.slice(index))) {
      const match = text.slice(index).match(PICTURE)[0];
      emit("picture", index, index + match.length);
      index += match.length;
      continue;
    }
    if (character === "$" && text[index + 1] === "(") {
      const close = substitutionEnd(text, index, text.length);
      const end = close < 0 ? text.length : close;
      const token = emit("macro", index, end, {
        nameStart: index + 2,
        nameEnd: close < 0 ? end : end - 1,
        incomplete: close < 0,
      });
      addOccurrence(token, "macro", "read", { scopeId: "preprocessor", storage: "macro" });
      index = end;
      continue;
    }
    if (
      !implicitText &&
      state.mode !== "text" &&
      state.mode !== "text-header" &&
      character === "$" &&
      text[index + 1] === "$"
    ) {
      emit("continuation", index, text.length);
      continued = Boolean(
        fragment.some((token) => token.type !== "continuation" && token.type !== "comment"),
      );
      break;
    }
    if (implicitText && character === "$" && text[index + 1] === "$") {
      emit("prose", index, index + 2);
      emit("comment", index + 2, text.length);
      break;
    }
    if (
      state.mode !== "text" &&
      state.mode !== "text-header" &&
      character === "$" &&
      atHead &&
      !fragment.length &&
      /^\$(?:PROG|APPLY)(?=\s|$)/i.test(text.slice(index))
    ) {
      const match = text.slice(index).match(/^\$(?:PROG|APPLY)/i)[0];
      emit("word", index, index + match.length);
      index += match.length;
      continue;
    }
    if (
      !["text", "text-header"].includes(state.mode) &&
      (!implicitText || character === "$") &&
      (character === "$" ||
        (character === "!" && !(conditionValue && text[index + 1] === "=")) ||
        text.startsWith("//", index))
    ) {
      emit("comment", index, text.length);
      break;
    }
    if (character === "'" || character === '"') {
      if ((implicitText || state.mode === "text") && /[A-Za-z0-9_]/.test(text[index - 1] ?? "")) {
        emit("prose", index, ++index);
        continue;
      }
      const quote = character;
      const doubled =
        text[index + 1] === quote && text[index + 2] !== quote
          ? text.indexOf(quote + quote, index + 2)
          : -1;
      let end = doubled >= 0 ? doubled + 2 : index + 1;
      let closed = doubled >= 0;
      if (!closed) {
        while (end < text.length) {
          if (text[end] !== quote) {
            end++;
            continue;
          }
          if (text[end + 1] === quote) {
            end += 2;
            continue;
          }
          end++;
          closed = true;
          break;
        }
      }
      if (!closed && (implicitText || state.mode === "text")) {
        emit("prose", index, ++index);
        continue;
      }
      const width = doubled >= 0 ? 2 : 1;
      const literalStart = index + width;
      const literalEnd = closed ? end - width : end;
      emit("string", index, end, {
        literal: text
          .slice(literalStart, literalEnd)
          .split(quote + quote)
          .join(quote),
        literalStart,
        literalEnd,
        incomplete: !closed,
        dynamic: text.slice(index, end).includes("$("),
      });
      stringReferences(
        literalStart,
        literalEnd,
        closed && width === 1 && fragment[0]?.type !== "preprocessor",
      );
      if (!closed)
        diagnostics.push({
          start: index,
          end,
          message: "Unterminated quoted value.",
          code: "unterminated-string",
        });
      index = end;
      continue;
    }
    if (
      (defining || ["#UNDEF", "#INCLUDE"].includes(upper(fragment[0]?.value))) &&
      fragment.length === 1
    ) {
      const match = text.slice(index).match(/^#?[A-Za-z0-9_][A-Za-z0-9_.-]*/);
      if (match) {
        emit("word", index, index + match[0].length, {
          nameStart: index,
          nameEnd: index + match[0].length,
        });
        index += match[0].length;
        continue;
      }
    }
    if (character === "#") {
      const match = text.slice(index + 1).match(NAME);
      if (match) {
        const end = index + 1 + match[0].length;
        const directive = atHead && fragment.length === 0 && directiveName(match[0]);
        if (directive) {
          emit("preprocessor", index, end);
          defining = directive === "DEFINE";
          conditionValue = directive === "IF" || directive === "ELSEIF";
        } else {
          const token = emit("variable", index, end, { nameStart: index + 1, nameEnd: end });
          addOccurrence(token, "variable");
        }
        index = end;
        continue;
      }
      emit("punctuation", index, ++index);
      continue;
    }
    if (
      character === ";" &&
      depth === 0 &&
      !defineValue &&
      !conditionValue &&
      !implicitText &&
      !["text", "text-header"].includes(state.mode)
    ) {
      finish(index);
      index++;
      fragmentStart = index;
      depth = 0;
      continue;
    }
    if (implicitText) {
      // Text records consume prose, including semicolons, ! and //.
      // Dollar comments and substitutions retain their native meaning.
      index++;
      while (index < text.length && !/[$#'"]/.test(text[index])) index++;
      emit("prose", start, index);
      continue;
    }
    if (character === "=") {
      emit("equals", index, ++index);
      if (defining) defineValue = true;
      continue;
    }
    if (character === "," && state.mode === "code") {
      emit("comma", index, ++index);
      continue;
    }
    if (character === "(") {
      emit("punctuation", index, ++index);
      depth++;
      continue;
    }
    if (character === ")") {
      depth = Math.max(0, depth - 1);
      emit("punctuation", index, ++index);
      continue;
    }
    if (character === "[") {
      const close = text.indexOf("]", index + 1);
      const end = close < 0 ? text.length : close + 1;
      emit("unit", index, end);
      index = end;
      continue;
    }
    if (state.mode === "text" || state.mode === "text-header") {
      index++;
      while (index < text.length && !/[#$'"<>\s]/.test(text[index])) index++;
      emit("prose", start, index);
      continue;
    }
    index++;
    while (index < text.length && !/[\s,;!=$#@"[\]()<>]/.test(text[index])) index++;
    emit("word", start, index);
    if (
      atHead &&
      fragment.length === 1 &&
      ((state.mode === "code" &&
        (TEXT_BLOCKS.has(upper(fragment[0].value)) ||
          TEXT_RECORDS.has(upper(fragment[0].value)))) ||
        (["code", "legacy"].includes(state.mode) && upper(fragment[0].value) === "TXEN"))
    ) {
      implicitText = true;
      if (upper(fragment[0].value) === "TXEN" && index < text.length) {
        emit("prose", index, text.length);
        stringReferences(index, text.length);
        index = text.length;
      }
    }
  }
  finish(text.length, continued);
  if (!continued) state.depth = 0;
  return {
    text,
    startState: clone(incoming),
    endState: clone(state),
    records,
    tokens,
    occurrences,
    declarations,
    includes: includeEntries,
    diagnostics,
  };
}

// Secondary source consumers only need lexical context and can stop after the last relevant line.
function* scanSourceLines(text, through) {
  if (through < 0) return;
  const resolver = new SchemaResolver();
  let state = initialState({});
  let start = 0;
  for (let line = 0; start <= through && start < text.length; line++) {
    const newline = text.indexOf("\n", start);
    const end = newline === -1 ? text.length : newline;
    const entry = scanLine(text.slice(start, end).replace(/\r$/, ""), state, resolver);
    state = entry.endState;
    yield { line, start, end, tokens: entry.tokens };
    start = end + 1;
  }
}

module.exports = {
  isMathFunction: (value) => FUNCTIONS.has(upper(value)),
  scanLine,
  scanSourceLines,
  initialState,
  clone,
  sameState,
  lastStartAt,
  compare,
  contains,
  range,
  point,
};
