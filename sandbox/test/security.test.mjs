import test from "node:test";
import assert from "node:assert/strict";
import {
  jobOperation,
  languageOf,
  normalizeFiles,
  safeProjectPath
} from "../security.mjs";

test("only the eight fixed operations are accepted", () => {
  const operations = [
    "dotnet-build", "dotnet-test",
    "node-build", "node-test",
    "python-build", "python-test",
    "java-build", "java-test"
  ];
  for (const operation of operations) {
    assert.equal(jobOperation(operation), operation);
    assert.equal(languageOf(operation), operation.split("-")[0]);
  }
  assert.equal(jobOperation("shell"), null);
  assert.equal(jobOperation("npm-install"), null);
  assert.equal(languageOf("unknown-build"), null);
});

test("project manifests are bound to their runtime", () => {
  assert.equal(safeProjectPath("Demo.csproj", "dotnet"), true);
  assert.equal(safeProjectPath("package.json", "node"), true);
  assert.equal(safeProjectPath("requirements.txt", "python"), true);
  assert.equal(safeProjectPath("pom.xml", "java"), true);
  assert.equal(safeProjectPath("../package.json", "node"), false);
  assert.equal(safeProjectPath("/workspace/pom.xml", "java"), false);
  assert.equal(safeProjectPath("pom.xml", "node"), false);
});

test("files are normalized within the per-language allowlist", () => {
  const node = normalizeFiles([
    { path: "package.json", content: '{"name":"smoke"}' },
    { path: "src/index.js", content: "export const value = 1;" }
  ], "node");
  assert.equal(node.files.length, 2);
  assert.ok(node.totalBytes > 0);

  const python = normalizeFiles([
    { path: "requirements.txt", content: "pytest==8.3.4" },
    { path: "test_app.py", content: "def test_ok(): assert True" }
  ], "python");
  assert.equal(python.files.length, 2);

  const java = normalizeFiles([
    { path: "pom.xml", content: "<project />" },
    { path: "Main.java", content: "class Main {}" }
  ], "java");
  assert.equal(java.files.length, 2);
});

test("credential and sensitive configuration files are rejected", () => {
  for (const file of [
    { path: ".env.production.json", content: '{"TOKEN":"hidden"}' },
    { path: "appsettings.Production.json", content: '{"ApiKey":"hidden"}' },
    { path: "NuGet.config", content: "<packageSources />" },
    { path: "credentials.txt", content: "hidden" },
    { path: "secrets.json", content: "{}" },
    { path: "private.pfx", content: "not-a-real-certificate" }
  ]) {
    assert.throws(() => normalizeFiles([file], "dotnet"), /Sensitive configuration/);
  }
  assert.throws(
    () => normalizeFiles([{ path: ".npmrc", content: "//registry/:_authToken=hidden" }], "node")
  );
});

test("duplicate, traversal, binary and oversized files are rejected", () => {
  assert.throws(() => normalizeFiles([
    { path: "src/index.js", content: "one" },
    { path: "src/index.js", content: "two" }
  ], "node"), /Duplicate/);
  assert.throws(() => normalizeFiles([
    { path: "../outside.js", content: "x" }
  ], "node"), /Unsafe/);
  assert.throws(() => normalizeFiles([
    { path: "src/index.js", content: "x" + String.fromCharCode(0) + "y" }
  ], "node"), /text/);
  assert.throws(() => normalizeFiles([
    { path: "src/index.js", content: "x".repeat(300_001) }
  ], "node"), /300000/);
});
