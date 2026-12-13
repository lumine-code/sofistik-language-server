"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const test = require("node:test");
const { LspClient } = require("./lsp-client");
const { codeFor } = require("../lib/lint-codes");

async function fixture(t, version = "2026", language = "EN") {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sofistik-err-rules-stdio-"));
  const definition = path.join(root, "sofistik.def");
  await fs.writeFile(definition, `SOF_VERSION=${version}\nSOF_LANGUAGE=${language}\n`);
  const client = new LspClient(root);
  t.after(async () => {
    await client.stop();
    assert.equal(path.dirname(root), os.tmpdir());
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  await client.start();
  const uri = pathToFileURL(path.join(root, "model.dat")).href;
  const diagnostics = async () =>
    (await client.request("textDocument/diagnostic", { textDocument: { uri } })).items;
  const configure = async (version, language, extra = "") => {
    await fs.writeFile(definition, `SOF_VERSION=${version}\nSOF_LANGUAGE=${language}\n${extra}`);
    client.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: pathToFileURL(definition).href, type: 2 }],
    });
  };
  return { uri, client, diagnostics, configure };
}

test("stdio diagnostics select the ERR release and German bindings after definition changes", async (t) => {
  const { uri, client, diagnostics, configure } = await fixture(t, "2018");
  const code = codeFor("dbmerg-negative-load-case");
  assert.equal(code, "DM001");
  client.open(uri, "+PROG DBMERG\nLC NO -1\nEND\n");
  assert.equal(
    (await diagnostics()).some((item) => item.code === code),
    false,
  );
  await configure("2025", "EN");
  const english = (await diagnostics()).find((item) => item.code === code);
  assert.ok(english);
  assert.deepEqual(english.range, {
    start: { line: 1, character: 6 },
    end: { line: 1, character: 8 },
  });
  assert.equal(english.data.programAnchor.range.start.line, 0);

  await configure("2025", "DE");
  client.change(uri, [{ text: "+PROG DBMERG\nLF NR -1\nENDE\n" }], 2);
  assert.ok((await diagnostics()).some((item) => item.code === code));
  await configure("2018", "DE");
  assert.equal(
    (await diagnostics()).some((item) => item.code === code),
    false,
  );
});

test("stdio exposes prefix codes and honors local and project NOQA for new ERR findings", async (t) => {
  const { uri, client, diagnostics, configure } = await fixture(t);
  const code = codeFor("rely-var-distribution-xor");
  assert.match(code, /^RL\d{3}$/);
  client.open(uri, "+PROG RELY\nVAR NAME rv TYPE NORM TID 1 P1 1 P2 0.1\nEND\n");
  const initial = (await diagnostics()).find((item) => item.code === code);
  assert.ok(initial);
  assert.equal(initial.data.rule, "rely-var-distribution-xor");
  assert.equal(initial.source, "sofistik-linter");
  client.change(
    uri,
    [{ text: `+PROG RELY\nVAR NAME rv TYPE NORM TID 1 P1 1 P2 0.1 ! noqa: ${code}\nEND\n` }],
    2,
  );
  assert.equal(
    (await diagnostics()).some((item) => item.code === code),
    false,
  );

  client.change(uri, [{ text: "+PROG RELY\nVAR NAME rv TYPE NORM TID 1 P1 1 P2 0.1\nEND\n" }], 3);
  await configure("2026", "EN", `NOQA=${code} $ keep other rules enabled\n`);
  assert.equal(
    (await diagnostics()).some((item) => item.code === code),
    false,
  );
  await configure("2026", "EN");
  assert.ok((await diagnostics()).some((item) => item.code === code));
});

test("stdio keeps expression values unknown and points to definite invalid table values", async (t) => {
  const { uri, client, diagnostics } = await fixture(t);
  const code = codeFor("aqb-creep-humidity-range");
  client.open(uri, "+PROG AQB\nEIGE RH 110/2\nEND\n");
  assert.equal(
    (await diagnostics()).some((item) => item.code === code),
    false,
  );
  client.change(uri, [{ text: "+PROG AQB\nEIGE RH TEMP\n110 20\n50 20\nEND\n" }], 2);
  const rows = (await diagnostics()).filter((item) => item.code === code);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].range, {
    start: { line: 2, character: 0 },
    end: { line: 2, character: 3 },
  });
  assert.equal(rows[0].data.programAnchor.range.start.line, 0);
});

test("Takeda bounds activate from 2026 and preserve parameter focus and header NOQA", async (t) => {
  const { uri, client, diagnostics, configure } = await fixture(t, "2025");
  const source = "+PROG CSA\nTASK TYPE PHNG\nEXPO OPT SMAT MTYP MTAK TAY 1.2\nEND\n";
  client.open(uri, source);
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "CS005"),
    false,
  );
  await configure("2026", "EN");
  const issue = (await diagnostics()).find(({ code }) => code === "CS005");
  assert.ok(issue);
  assert.deepEqual(issue.range, {
    start: { line: 2, character: 28 },
    end: { line: 2, character: 31 },
  });
  client.change(uri, [{ text: source.replace("+PROG CSA", "+PROG CSA ! noqa: CS005") }], 2);
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "CS005"),
    false,
  );
  await configure("2026", "DE");
  client.change(
    uri,
    [{ text: "+PROG CSA\nTASK TYPE PHNG\nEXPO OPT SMAT MTYP MTAK TAZ -0.1\nENDE\n" }],
    3,
  );
  assert.ok((await diagnostics()).some(({ code }) => code === "CS005"));
  await configure("2027", "DE");
  assert.ok((await diagnostics()).some(({ code }) => code === "CS005"));
});

test("switching a project to 2027 enables SLAB completions and diagnostics", async (t) => {
  const { uri, client, diagnostics, configure } = await fixture(t, "2026");
  client.open(uri, "+PROG SLAB\nDEFL LTRM AUTO\nCOPY NO 1\nEND\n");
  const completions = () =>
    client.request("textDocument/completion", {
      textDocument: { uri },
      position: { line: 1, character: 10 },
    });
  assert.ok((await diagnostics()).some(({ code }) => code === "G301"));
  await configure("2027", "EN");
  assert.deepEqual(
    (await diagnostics()).map(({ code }) => code),
    ["SLB001"],
  );
  assert.ok((await completions()).some(({ label }) => label === "AUTO"));
  await configure("2026", "EN");
  assert.deepEqual(
    (await diagnostics()).map(({ code }) => code),
    ["G301"],
  );
  assert.ok(!(await completions()).some(({ label }) => label === "AUTO"));
});

test("new control diagnostics use unique codes without duplicate orphan reports", async (t) => {
  const { uri, client, diagnostics } = await fixture(t);
  client.open(uri, "+PROG TEMPLATE\nIF 1\nENDLOOP\nENDIF\nEND\n");
  const issues = await diagnostics();
  assert.equal(issues.filter(({ code }) => code === "G307").length, 1);
  assert.equal(
    issues.some(({ code }) => code === "G305"),
    false,
  );
  const issue = issues.find(({ code }) => code === "G307");
  assert.deepEqual(issue.range, {
    start: { line: 2, character: 0 },
    end: { line: 2, character: 7 },
  });
  client.change(
    uri,
    [{ text: "+PROG TEMPLATE ! noqa: G307,G309\nIF 1\nENDLOOP\nENDIF\nEND\n" }],
    2,
  );
  assert.equal(
    (await diagnostics()).some(({ code }) => ["G307", "G309"].includes(code)),
    false,
  );
});

test("orphan controls are checked only after preprocessing and inherit program NOQA", async (t) => {
  const { uri, client, diagnostics } = await fixture(t);
  client.open(uri, "+PROG TEMPLATE\n#IF 0\nENDIF\n#ENDIF\nEND\n");
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "G305"),
    false,
  );
  client.change(uri, [{ text: "+PROG TEMPLATE\nENDIF\nEND\n" }], 2);
  const issues = (await diagnostics()).filter(({ code }) => code === "G305");
  assert.equal(issues.length, 1);
  assert.deepEqual(issues[0].range, {
    start: { line: 1, character: 0 },
    end: { line: 1, character: 5 },
  });
  client.change(uri, [{ text: "+PROG TEMPLATE ! noqa: G305\nENDIF\nEND\n" }], 3);
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "G305"),
    false,
  );
});

test("numeric syntax findings point to a macro use and respect per-line suppression", async (t) => {
  const { uri, client, diagnostics } = await fixture(t);
  const source = "#DEFINE value = 1.00.0\n+PROG SOFIMSHC\nSPT NO 1 X $(value) Y 2\nEND\n";
  client.open(uri, source);
  const issue = (await diagnostics()).find(({ code }) => code === "G310");
  assert.ok(issue);
  assert.equal(issue.data.rule, "invalid-number");
  assert.deepEqual(issue.range, {
    start: { line: 2, character: 11 },
    end: { line: 2, character: 19 },
  });
  assert.ok(issue.relatedInformation.some(({ location }) => location.range.start.line === 0));
  client.change(uri, [{ text: source.replace(" Y 2", " Y 2 ! noqa: G310") }], 2);
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "G310"),
    false,
  );
  client.change(uri, [{ text: source.replace("1.00.0", "1.0") }], 3);
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "G310"),
    false,
  );
});

test("native slot prefixes keep numeric-looking names separate from numeric values", async (t) => {
  const { uri, client, diagnostics } = await fixture(t);
  client.open(uri, "+PROG SOFIMSHC\nGAX ID axis TYPE AXIS\nGAXV NAME 1.00.0 VAL 1\nEND\n");
  assert.equal(
    (await diagnostics()).some(({ code }) => code === "G310"),
    false,
  );
  client.change(uri, [{ text: "+PROG SOFILOAD\nLC NO 1 FACT 1.00.0\nEND\n" }], 2);
  const issue = (await diagnostics()).find(({ code }) => code === "G310");
  assert.ok(issue);
  assert.deepEqual(issue.range, {
    start: { line: 1, character: 13 },
    end: { line: 1, character: 19 },
  });
});
