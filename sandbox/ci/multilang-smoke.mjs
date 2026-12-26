import assert from "node:assert/strict";

const base = process.env.SANDBOX_BASE_URL || "http://127.0.0.1:8081";
const token = process.env.SANDBOX_API_TOKEN;
assert.ok(token && token.length >= 32, "SANDBOX_API_TOKEN must be configured for the smoke test");

async function request(path, init = {}) {
  const response = await fetch(base + path, {
    ...init,
    headers: {
      authorization: "Bearer " + token,
      ...(init.headers || {})
    },
    signal: AbortSignal.timeout(330_000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(path + " returned HTTP " + response.status + ": " + JSON.stringify(payload));
  }
  return payload;
}

let health = false;
for (let attempt = 1; attempt <= 45; attempt++) {
  try {
    const response = await fetch(base + "/health", { signal: AbortSignal.timeout(5_000) });
    if (response.ok) {
      const payload = await response.json();
      assert.equal(payload.ok, true);
      health = true;
      break;
    }
  } catch {
    // The image may still be starting.
  }
  await new Promise(resolve => setTimeout(resolve, 2_000));
}
assert.equal(health, true, "sandbox Docker image did not become healthy");

const status = await request("/v1/status");
assert.equal(status.ready, true);
assert.equal(status.mode, "direct");
assert.equal(status.networkIsolation, true, "bubblewrap isolation must be active");
const expected = [
  "dotnet-build", "dotnet-test",
  "node-build", "node-test",
  "python-build", "python-test",
  "java-build", "java-test"
];
for (const operation of expected) assert.ok(status.operations.includes(operation), "missing " + operation);

async function run(label, payload) {
  const result = await request("/v1/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  assert.equal(result.success, true, label + " failed: " + (result.output || ""));
  assert.equal(result.exitCode, 0, label + " exit code was not zero");
  console.log(JSON.stringify({
    label,
    operation: payload.operation,
    success: result.success,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    output: result.output
  }));
}

const nodeFiles = [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "mano-node-smoke",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { build: "node --check src/index.js", test: "node --test" }
    })
  },
  { path: "src/index.js", content: "export const add = (a, b) => a + b;" },
  {
    path: "test/index.test.js",
    content: [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add } from "../src/index.js";',
      'test("adds integers", () => assert.equal(add(20, 22), 42));'
    ].join(String.fromCharCode(10))
  }
];
await run("Node build", { operation: "node-build", projectFile: "package.json", files: nodeFiles });
await run("Node test", { operation: "node-test", projectFile: "package.json", files: nodeFiles });

const pythonFiles = [
  { path: "requirements.txt", content: "pytest==8.3.4" },
  { path: "app.py", content: ["def add(a, b):", "    return a + b"].join(String.fromCharCode(10)) },
  {
    path: "test_app.py",
    content: ["from app import add", "", "def test_add():", "    assert add(20, 22) == 42"].join(String.fromCharCode(10))
  }
];
await run("Python build", { operation: "python-build", projectFile: "requirements.txt", files: pythonFiles });
await run("Python test", { operation: "python-test", projectFile: "requirements.txt", files: pythonFiles });

const pom = `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>ai.mano</groupId><artifactId>multilang-smoke</artifactId><version>1.0.0</version>
  <properties><maven.compiler.release>21</maven.compiler.release><project.build.sourceEncoding>UTF-8</project.build.sourceEncoding></properties>
  <dependencies>
    <dependency><groupId>org.junit.jupiter</groupId><artifactId>junit-jupiter</artifactId><version>5.11.3</version><scope>test</scope></dependency>
  </dependencies>
  <build><plugins>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-compiler-plugin</artifactId><version>3.13.0</version></plugin>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId><version>3.5.2</version></plugin>
    <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-resources-plugin</artifactId><version>3.3.1</version></plugin>
  </plugins></build>
</project>`;
const javaFiles = [
  { path: "pom.xml", content: pom },
  {
    path: "src/main/java/ai/mano/Calculator.java",
    content: "package ai.mano; public final class Calculator { public int add(int a, int b) { return a + b; } }"
  },
  {
    path: "src/test/java/ai/mano/CalculatorTest.java",
    content: [
      "package ai.mano;",
      "import org.junit.jupiter.api.Test;",
      "import static org.junit.jupiter.api.Assertions.*;",
      "final class CalculatorTest {",
      "  @Test void verifiesThreeAssertions() {",
      "    Calculator c = new Calculator();",
      "    assertEquals(42, c.add(20, 22));",
      "    assertEquals(0, c.add(-1, 1));",
      "    assertTrue(c.add(2, 3) > 0);",
      "  }",
      "}"
    ].join("\\n")
  }
];
await run("Java build", { operation: "java-build", projectFile: "pom.xml", files: javaFiles });
await run("Java test", { operation: "java-test", projectFile: "pom.xml", files: javaFiles });

console.log("MULTILANGUAGE_SMOKE_SUCCESS: all six build/test jobs passed inside the Docker image.");
