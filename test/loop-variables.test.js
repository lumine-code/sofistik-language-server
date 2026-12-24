"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { LintEngine } = require("../lib/lint-engine");

const analyze = (body, engine = new LintEngine()) =>
  engine.analyze({ uri: "file:///loop.dat", text: `+PROG TEMPLATE\n${body}\nEND\n` });
const warnings = (body) => analyze(body).diagnostics.map((issue) => issue.code);
const missing = "variable-before-declaration";
const loop = (guard, write = "LET#previous #i") =>
  `LOOP#i 22\nIF ${guard}\nLET#x #previous\nENDIF\n${write}\nENDLOOP`;

const arrays = [
  "LOOP#i 22",
  "LOOP#j 7",
  "IF #i>0",
  "LET#x #points(#j)",
  "ENDIF",
  "ENDLOOP",
  "LOOP#j 6",
  "IF #i>0",
  "LET#y #edges(#j)",
  "ENDIF",
  "ENDLOOP",
  "LOOP#j 7",
  "LET#points(#j) #j+1",
  "ENDLOOP",
  "LOOP#j 6",
  "LET#edges(#j) #j+2",
  "ENDLOOP",
  "ENDLOOP",
].join("\n");

test("one lazy check covers both arrays written by later sibling loops", () => {
  const engine = new LintEngine();
  const result = analyze(arrays, engine);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.metrics.loopChecks, 1);
  assert.equal(analyze(arrays, engine).metrics.loopChecks, 0);
  const edited = analyze(arrays.replace("LET#edges(#j)", "LET#other(#j)"), engine);
  assert.deepEqual(
    edited.diagnostics.map((issue) => issue.code),
    [missing],
  );
  assert.equal(edited.diagnostics[0].range.start.line, 9);
});

test("clean loops and unguarded reads never trigger a second traversal", () => {
  const clean = analyze("LET#previous 1\n" + (loop("#i>0") + "\n").repeat(100));
  assert.deepEqual(clean.diagnostics, []);
  assert.equal(clean.metrics.loopChecks, 0);
  const unsafe = analyze("LOOP#i 4\nLET#x #previous\nLET#previous #i\nENDLOOP");
  assert.equal(unsafe.diagnostics[0].code, missing);
  assert.equal(unsafe.metrics.loopChecks, 0);
});

test("recognizes first-iteration guards and their complementary branches", () => {
  for (const guard of [
    "#i>0",
    "#I >= 1",
    "0 < #i",
    "#i<>0",
    "#i .NE. 0",
    "(#i>0)&(#i<21)",
    "(#i==2)|(#i==3)",
  ])
    assert.deepEqual(warnings(loop(guard)), [], guard);
  for (const guard of ["#i==0", "#i>=0", "#i<1", "(#i>0)|(#i==0)", "#i+1>0"])
    assert.deepEqual(warnings(loop(guard)), [missing], guard);
  assert.deepEqual(
    warnings("LOOP#i 4\nIF #i==0\nELSE\nLET#x #previous\nENDIF\nLET#previous #i\nENDLOOP"),
    [],
  );
  assert.deepEqual(
    warnings("LOOP#i 4\nIF #i==0\nELSEIF #i==1\nLET#x #previous\nENDIF\nLET#previous #i\nENDLOOP"),
    [],
  );
});

test("requires a guaranteed first write and a stable counter", () => {
  for (const write of [
    "LET#unrelated 1",
    "IF #i>0\nLET#previous 1\nENDIF",
    "IF #flag\nLET#previous 1\nENDIF",
    "LOOP#k 0\nLET#previous 1\nENDLOOP",
    "LOOP#k #flag\nLET#previous 1\nENDLOOP",
    "LET#previous 1\nDEL#previous",
    "EXIT_ITERATION\nLET#previous 1",
  ])
    assert.deepEqual(warnings("LET#flag 1\n" + loop("#i>0", write)), [missing], write);
  assert.deepEqual(warnings(loop("#i>0").replace("IF ", "LET#i 1\nIF ")), [missing]);
  assert.deepEqual(warnings(loop("#i>0", "IF #i==0\nLET#previous 1\nENDIF")), []);
});

test("a previous indexed write must cover the requested index range", () => {
  const large = arrays.replaceAll("LOOP#j 7", "LOOP#j 1000000000");
  assert.deepEqual(warnings(large), []);
  assert.deepEqual(warnings(arrays.replace("LOOP#j 7", "LOOP#j 8")), [missing]);
  assert.deepEqual(warnings(arrays.replace("#points(#j)", "#points(6)")), []);
  assert.deepEqual(warnings(arrays.replace("#points(#j)", "#points(7)")), [missing]);
  const sparse =
    "LET#previous(0) 0\n" +
    loop("#i>0", "LET#previous(2) 1").replace("LET#x #previous", "LET#x #previous(2)");
  assert.deepEqual(warnings(sparse), []);
  assert.deepEqual(warnings(sparse.replace("#previous(2) 1", "#previous(3) 1")), [
    "array-index-not-declared",
  ]);
});

test("unknown conditions and unresolved input cannot justify a previous write", () => {
  const body = "LET#flag 1\n" + loop("(#i>0)|(#flag==1)");
  assert.deepEqual(warnings(body), [missing]);
  assert.deepEqual(warnings(body.replace("|", "&")), []);
  const text = `+PROG TEMPLATE\n${loop("#i>0")}\nEND\n`;
  const start = text.indexOf("LET#previous");
  const result = new LintEngine().analyze({
    uri: "file:///loop.dat",
    text,
    complete: false,
    uncertainties: [{ start, end: start, kind: "include" }],
  });
  assert.deepEqual(
    result.diagnostics.map((issue) => issue.code),
    [missing],
  );
});

test("checks many reads once even if the loop has no matching writes", () => {
  const reads = Array.from({ length: 40 }, (_, i) => `LET#x #missing${i}`).join("\n");
  const result = analyze(`LOOP#i 22\nIF #i>0\n${reads}\nENDIF\nENDLOOP`);
  assert.equal(result.diagnostics.length, 40);
  assert.equal(result.metrics.loopChecks, 1);
});
