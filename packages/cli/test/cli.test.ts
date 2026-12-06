import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { run } from "../src/run.ts";

// Every test builds a throw-away workspace so no fixture files live in the repository.
// Sources use example.org on purpose: they are synthetic, not real citations.

const SEND_BLOCK = [
  "# @block http.send",
  "# @summary Sends a request.",
  "# @versions >=3.8",
  "# @source [1] https://docs.example.org/http",
  '# @quote [1] "Open the URL."',
  "# @retrieved 2026-12-05",
  "# @tests tests/test_http.py",
  "# @requirement SDKL-SAMPLE-001",
  "def send(): pass",
  "# @end",
];

const CASE = {
  id: "0001-sample",
  name: "sample",
  level: "MUST",
  requirements: ["SDKL-SAMPLE-001"],
  call: { op: "getOrder", args: {} },
  respond: { status: 200, json: {} },
  expect: { equals: {} },
};

function baseFiles(): Record<string, string> {
  return {
    "kits/allowed-sources.json": JSON.stringify({ sources: ["docs.example.org"] }),
    "kits/sample/kit.json": JSON.stringify({ name: "sample", language: "python", version: "0.1.0", supports: ">=3.8" }),
    "kits/sample/versions.json": JSON.stringify({ default: { range: ">=3.8", test: ["3.8"] } }),
    "kits/sample/src/http.py": SEND_BLOCK.join("\n"),
    "kits/sample/tests/test_http.py": "# @requirement SDKL-SAMPLE-001\n",
    "spec/requirements/sample.md": "### SDKL-SAMPLE-001 (MUST) — status: draft\nSends requests.\n",
    "conformance/index.json": JSON.stringify({ suite: "0.1.0", cases: ["0001-sample"] }),
    "conformance/not-applicable.json": "{}",
    "conformance/cases/0001-sample.json": JSON.stringify(CASE),
  };
}

interface Outcome {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

async function runIn(files: Record<string, string>, argv: readonly string[]): Promise<Outcome> {
  const root = mkdtempSync(join(tmpdir(), "sdkloom-cli-"));
  try {
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    const out: string[] = [];
    const err: string[] = [];
    const code = await run(argv, { cwd: root, out: (line) => out.push(line), err: (line) => err.push(line) });
    return { code, out, err };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("kit check passes a complete kit", async () => {
  const result = await runIn(baseFiles(), ["kit", "check", "kits/sample"]);

  assert.equal(result.code, 0);
  assert.deepEqual(result.out, ["kit sample: 1 block, no issues"]);
});

test("kit check lists issues and fails", async () => {
  const files = { ...baseFiles(), "kits/sample/src/http.py": SEND_BLOCK.filter((line) => !line.includes("@summary")).join("\n") };
  const result = await runIn(files, ["kit", "check", "kits/sample"]);

  assert.equal(result.code, 1);
  assert.deepEqual(result.out, ["src/http.py:1 KIT001 http.send: missing @summary", "kit sample: 1 block, 1 issue"]);
});

test("kit check only reads source files of the kit's language", async () => {
  const files = {
    ...baseFiles(),
    "kits/sample/src/notes.txt": "# @block never.closed\n",
    "kits/sample/src/__pycache__/http.cpython-315.pyc": "# @block also.never.closed\n",
  };
  const result = await runIn(files, ["kit", "check", "kits/sample"]);

  assert.equal(result.code, 0);
  assert.deepEqual(result.out, ["kit sample: 1 block, no issues"]);
});

test("kit check reports parse errors", async () => {
  const files = { ...baseFiles(), "kits/sample/src/http.py": SEND_BLOCK.slice(0, -1).join("\n") };
  const result = await runIn(files, ["kit", "check", "kits/sample"]);

  assert.equal(result.code, 1);
  assert.ok(result.out.includes("src/http.py:1 PARSE block http.send is not closed with @end"));
});

test("kit check validates versions.json", async () => {
  const files = { ...baseFiles(), "kits/sample/versions.json": JSON.stringify({ default: { range: ">=3.8", test: ["2.7"] } }) };
  const result = await runIn(files, ["kit", "check", "kits/sample"]);

  assert.equal(result.code, 1);
  assert.ok(result.out.includes("versions.json VERSIONS default.test: 2.7 is outside >=3.8"));
});

test("kit check accepts an explicit allowed-sources file", async () => {
  const files = { ...baseFiles(), "kits/allowed-sources.json": JSON.stringify({ sources: [] }), "other.json": JSON.stringify({ sources: ["docs.example.org"] }) };

  assert.equal((await runIn(files, ["kit", "check", "kits/sample"])).code, 1);
  assert.equal((await runIn(files, ["kit", "check", "kits/sample", "--allowed-sources", "other.json"])).code, 0);
});

test("kit check fails clearly when the kit or its files are missing or invalid", async () => {
  const missing = await runIn(baseFiles(), ["kit", "check", "kits/nope"]);
  assert.equal(missing.code, 1);
  assert.deepEqual(missing.err, ["kits/nope/kit.json: file not found"]);

  const broken = await runIn({ ...baseFiles(), "kits/sample/kit.json": "{" }, ["kit", "check", "kits/sample"]);
  assert.equal(broken.code, 1);
  assert.match(broken.err[0] ?? "", /^kits\/sample\/kit\.json: invalid JSON/);

  const unknownLanguage = await runIn({ ...baseFiles(), "kits/sample/kit.json": JSON.stringify({ name: "x", language: "cobol", version: "0.1.0", supports: "*" }) }, [
    "kit",
    "check",
    "kits/sample",
  ]);
  assert.equal(unknownLanguage.code, 1);
  assert.deepEqual(unknownLanguage.err, ["kits/sample/kit.json: unsupported language cobol"]);
});

test("spec check passes when every requirement is tested", async () => {
  const result = await runIn(baseFiles(), ["spec", "check"]);

  assert.equal(result.code, 0);
  assert.deepEqual(result.out, ["1 requirement, no issues"]);
});

test("spec check reports untested requirements and unknown references", async () => {
  const files = {
    ...baseFiles(),
    "kits/sample/tests/test_http.py": "# @requirement SDKL-OTHER-001\n",
    "conformance/cases/0001-sample.json": JSON.stringify({ ...CASE, requirements: ["SDKL-OTHER-001"] }),
  };
  const result = await runIn(files, ["spec", "check"]);

  assert.equal(result.code, 1);
  assert.deepEqual(result.out, [
    "conformance/cases/0001-sample.json:1 REQ001 unknown requirement SDKL-OTHER-001",
    "kits/sample/tests/test_http.py:1 REQ001 unknown requirement SDKL-OTHER-001",
    "spec/requirements/sample.md:1 REQ002 SDKL-SAMPLE-001 has no test",
    "1 requirement, 3 issues",
  ]);
});

test("conformance check passes a valid suite", async () => {
  const result = await runIn(baseFiles(), ["conformance", "check"]);

  assert.equal(result.code, 0);
  assert.deepEqual(result.out, ["1 case, no issues"]);
});

test("conformance check reports invalid cases and mismatched ids", async () => {
  const files = {
    ...baseFiles(),
    "conformance/cases/0001-sample.json": JSON.stringify({ ...CASE, id: "0002-other", level: "NEVER" }),
  };
  const result = await runIn(files, ["conformance", "check"]);

  assert.equal(result.code, 1);
  assert.deepEqual(result.out, [
    "conformance/cases/0001-sample.json id: must match the file name 0001-sample",
    "conformance/cases/0001-sample.json level: must be one of MUST, SHOULD, MAY",
    "1 case, 2 issues",
  ]);
});

test("help prints usage and unknown commands fail", async () => {
  const help = await runIn({}, ["help"]);
  assert.equal(help.code, 0);
  assert.match(help.out.join("\n"), /Usage: sdkloom/);

  const unknown = await runIn({}, ["frobnicate"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err.join("\n"), /unknown command: frobnicate/);
});

test("kit sources lists the cited pages and --verify checks every quote on them", async () => {
  const { kitSources } = await import("../src/commands/kit-check.ts");
  const out: string[] = [];
  const io = { cwd: join(import.meta.dirname, "..", "..", ".."), out: (line: string) => out.push(line), err: (line: string) => out.push(line) };
  const pages = new Map<string, string>();
  const fetcher = async (url: string): Promise<string> => {
    pages.set(url, "");
    if (url.includes("rfc9110")) return "<p>Field names are case-insensitive</p>";
    throw new Error("offline");
  };

  assert.equal(await kitSources("examples/kits/sample", false, io), 0);
  const listed = out.splice(0);
  assert.ok(listed.length > 0 && listed.every((line) => line.startsWith("https://")), listed.join("\n"));
  const code = await kitSources("examples/kits/sample", true, io, fetcher);
  assert.equal(code, 1);
  assert.match(out.at(-1) ?? "", /^kit sample: \d+ quotes found, \d+ missing, \d+ unreachable$/);
});

test("import openapi writes sdk/index.ts with warnings, and refuses to overwrite or read bad input", async () => {
  const api = JSON.stringify({ openapi: "3.1.0", info: { title: "Pets" }, paths: { "/pets": { get: { operationId: "listPets", responses: {} } } } });
  const root = mkdtempSync(join(tmpdir(), "sdkloom-cli-"));
  try {
    writeFileSync(join(root, "api.json"), api);
    const out: string[] = [];
    const err: string[] = [];
    const io = { cwd: root, out: (line: string) => out.push(line), err: (line: string) => err.push(line) };

    assert.equal(await run(["import", "openapi", "api.json"], io), 0);
    assert.match(readFileSync(join(root, "sdk", "index.ts"), "utf8"), /export default sdk\("Pets"[\s\S]*listPets: get\("\/pets"\)/);
    assert.deepEqual(out, ["wrote sdk/index.ts", "  warning: no servers; added production at https://api.example.com, change it", "Next: review the definition, then sdkloom build."]);

    assert.equal(await run(["import", "openapi", "api.json"], io), 1);
    assert.match(err.at(-1) ?? "", /sdk\/index\.ts already exists; not overwriting it/);
    assert.equal(await run(["import", "openapi", "api.json", "--out", "other/def.ts"], io), 0);
    assert.ok(existsSync(join(root, "other", "def.ts")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  assert.equal((await runIn({}, ["import", "openapi"])).code, 2);
  const yaml = await runIn({ "api.yaml": "openapi: 3.1.0" }, ["import", "openapi", "api.yaml"]);
  assert.equal(yaml.code, 1);
  assert.match(yaml.err[0] ?? "", /could not read api\.yaml as JSON: .*\(YAML is not supported yet; convert it to JSON\)/);
  const swagger = await runIn({ "api.json": JSON.stringify({ swagger: "2.0" }) }, ["import", "openapi", "api.json"]);
  assert.equal(swagger.code, 1);
  assert.match(swagger.err[0] ?? "", /only OpenAPI 3\.0 and 3\.1 are supported/);
});

test("init creates a project with default targets", async () => {
  const result = await runIn({}, ["init"]);

  assert.equal(result.code, 0);
  assert.ok(result.out.includes("created a petstore SDK project:"));
  assert.ok(result.out.includes("next: sdkloom build, then sdkloom test"));
});

test("init accepts a custom --targets flag and configures the project", async () => {
  const result = await runIn({}, ["init", "--targets", "java,python"]);

  assert.equal(result.code, 0);
  assert.ok(result.out.includes("Configuring targets: java, python"));
  assert.ok(result.out.includes("created a petstore SDK project:"));
});
