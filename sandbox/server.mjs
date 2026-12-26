import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import fs from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { normalizeFiles, jobOperation, safeProjectPath, languageOf } from "./security.mjs";

const PORT = Number(process.env.PORT || 8081);
const WORK_ROOT = path.resolve(process.env.SANDBOX_WORK_ROOT || "/opt/mano-ai-sandbox");
const API_TOKEN = process.env.SANDBOX_API_TOKEN || "";
const DOTNET_IMAGE = process.env.DOTNET_SANDBOX_IMAGE || "mcr.microsoft.com/dotnet/sdk:11.0";
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const JOB_TIMEOUT_MS = Number(process.env.SANDBOX_JOB_TIMEOUT_MS || 150_000);
const TEST_TIMEOUT_MS = Number(process.env.SANDBOX_TEST_TIMEOUT_MS || 300_000);
const MAX_CONCURRENT_JOBS = Math.max(1, Math.min(2, Number(process.env.MAX_CONCURRENT_JOBS || 1)));
const MAX_QUEUE = Math.max(0, Math.min(8, Number(process.env.MAX_QUEUED_JOBS || 4)));
const MODE = String(process.env.SANDBOX_RUNNER_MODE || "docker").toLowerCase() === "direct" ? "direct" : "docker";
const OFFLINE_PACKAGES = process.env.SANDBOX_OFFLINE_PACKAGES || "/opt/nuget-offline";
const PYTHON_WHEELS = process.env.SANDBOX_PYTHON_WHEELS || "/opt/py-wheels";
const PYTHON_PACKAGES = ".python-packages";
const NPM_CACHE = process.env.SANDBOX_NPM_CACHE || "/opt/npm-cache";
const MAVEN_REPO = process.env.SANDBOX_MAVEN_REPO || "/opt/m2";
const HEAP_LIMIT_HEX = process.env.SANDBOX_HEAP_LIMIT_HEX || "0x14000000";
let activeJobs = 0;
let networkIsolated = false;
const jobResults = new Map();
const MAX_STORED_JOBS = 20;
function rememberJob(id, payload) {
  jobResults.set(id, payload);
  while (jobResults.size > MAX_STORED_JOBS) {
    const oldest = jobResults.keys().next().value;
    jobResults.delete(oldest);
  }
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type":"application/json; charset=utf-8",
    "cache-control":"no-store",
    "x-content-type-options":"nosniff",
    "content-length":Buffer.byteLength(body)
  });
  res.end(body);
}

function authorized(req) {
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (API_TOKEN.length < 32 || !supplied) return false;
  const a = Buffer.from(API_TOKEN);
  const b = Buffer.from(supplied);
  return a.length === b.length && crypto.timingSafeEqual(a,b);
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body exceeds 5 MB."), { status:413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Body must be valid JSON."), { status:400 }); }
}

// Per-language scripts. Each one keeps the same controls as the .NET path:
// a frozen offline package source, no network, one job at a time, a hard timeout.
const SCRIPTS = {
  "dotnet-build": () => 'set -eu; dotnet restore "$1" --ignore-failed-sources --source ' + OFFLINE_PACKAGES + ' --nologo; dotnet build "$1" --no-restore --configuration Release --nologo --disable-build-servers -p:UseSharedCompilation=false -m:1 -nodeReuse:false',
  "dotnet-test": () => DOTNET_TEST_SCRIPT(),
  "node-build": () => 'set -eu; if [ -f package-lock.json ]; then mkdir -p .npm-cache && cp -a "' + NPM_CACHE + '/." .npm-cache/ 2>/dev/null || true; npm ci --offline --cache "$PWD/.npm-cache" --ignore-scripts --no-audit --no-fund; elif grep -q "\"dependencies\": *{" package.json 2>/dev/null; then mkdir -p .npm-cache && cp -a "' + NPM_CACHE + '/." .npm-cache/ 2>/dev/null || true; npm install --offline --cache "$PWD/.npm-cache" --ignore-scripts --no-audit --no-fund; fi; npm run build --if-present',
  "node-test": () => 'set -eu; if [ -f package-lock.json ]; then mkdir -p .npm-cache && cp -a "' + NPM_CACHE + '/." .npm-cache/ 2>/dev/null || true; npm ci --offline --cache "$PWD/.npm-cache" --ignore-scripts --no-audit --no-fund; elif grep -q "\"dependencies\": *{" package.json 2>/dev/null; then mkdir -p .npm-cache && cp -a "' + NPM_CACHE + '/." .npm-cache/ 2>/dev/null || true; npm install --offline --cache "$PWD/.npm-cache" --ignore-scripts --no-audit --no-fund; fi; npm run build --if-present; npm test --silent',
  "python-build": () => 'set -eu; mkdir -p .python-packages; export PYTHONPATH="$PWD/.python-packages${PYTHONPATH:+:$PYTHONPATH}"; if [ -f requirements.txt ]; then pip3 install --no-index --find-links ' + PYTHON_WHEELS + ' --target "$PWD/.python-packages" --disable-pip-version-check --no-warn-script-location -q -r requirements.txt; fi; python3 -m compileall -q .',
  "python-test": () => 'set -eu; mkdir -p .python-packages; export PYTHONPATH="$PWD/.python-packages${PYTHONPATH:+:$PYTHONPATH}"; if [ -f requirements.txt ]; then pip3 install --no-index --find-links ' + PYTHON_WHEELS + ' --target "$PWD/.python-packages" --disable-pip-version-check --no-warn-script-location -q -r requirements.txt; fi; python3 -m pytest -q',
  "java-build": () => 'set -eu; if command -v mvn >/dev/null 2>&1 && [ -f pom.xml ]; then mkdir -p .m2-cache && cp -a "' + MAVEN_REPO + '/." .m2-cache/; mvn -o -Dmaven.repo.local="$PWD/.m2-cache" -q -B -DskipTests package; else JC="$(command -v javac || echo "${JAVA_HOME:-}/bin/javac")"; mkdir -p target/classes && find . -name "*.java" > .sources && "$JC" -d target/classes @.sources; fi',
  "java-test": () => 'set -eu; if command -v mvn >/dev/null 2>&1 && [ -f pom.xml ]; then mkdir -p .m2-cache && cp -a "' + MAVEN_REPO + '/." .m2-cache/; mvn -o -Dmaven.repo.local="$PWD/.m2-cache" -B test; else JC="$(command -v javac || echo "${JAVA_HOME:-}/bin/javac")"; JV="$(command -v java || echo "${JAVA_HOME:-}/bin/java")"; mkdir -p target/classes && find . -name "*.java" > .sources && "$JC" -d target/classes @.sources && main=$(grep -rl "static void main" --include="*.java" . | head -1) && cls=$(basename "$main" .java) && "$JV" -cp target/classes "$cls"; fi'
};

function DOTNET_TEST_SCRIPT() {
  return 'set -eu; dotnet restore "$1" --ignore-failed-sources --source ' + OFFLINE_PACKAGES + ' --nologo; dotnet build "$1" --no-restore --configuration Release --nologo --disable-build-servers -p:UseSharedCompilation=false -m:1 -nodeReuse:false; set +e; unset DOTNET_GCHeapHardLimit; if grep -qE "TestingPlatformDotnetTestSupport|xunit.v3" "$1"; then dotnet run --project "$1" --no-build --configuration Release; else dotnet test "$1" --no-build --no-restore --configuration Release --nologo --diag:"$TMPDIR/vstest-diag.txt"; fi; rc=$?; if [ $rc -ne 0 ]; then echo "--- sdks ---"; dotnet --list-sdks; echo "--- runtimes ---"; dotnet --list-runtimes | head -8; dll=$(find . -type f -name "$(basename "${1%.csproj}").dll" -path "*/bin/Release/*" | head -1); th=$(find . -name testhost.dll -path "*/bin/Release/*" | head -1); echo "--- testhost direct: $th ---"; if [ -n "$th" ]; then timeout 60 dotnet exec "$th" 2>&1 | head -30; fi; echo "--- diag errors ---"; grep -iE "error|exception|exited|not found|install" "$TMPDIR/vstest-diag.txt" 2>/dev/null | tail -15; fi; exit $rc';
}

async function writeProject(workDir, files, projectFile) {
  const safeDir = path.resolve(workDir);
  for (const file of files) {
    const destination = path.resolve(safeDir, file.path);
    if (!destination.startsWith(safeDir + path.sep)) throw new Error("Project path escaped the workspace.");
    await fs.mkdir(path.dirname(destination), { recursive:true, mode:0o700 });
    await fs.writeFile(destination, file.content, { encoding:"utf8", mode:0o600, flag:"wx" });
  }
  const nugetConfig = '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<configuration><packageSources><clear />' +
    '<add key="offline" value="' + OFFLINE_PACKAGES + '" /></packageSources></configuration>\n';
  await fs.writeFile(path.join(safeDir, "NuGet.config"), nugetConfig, { encoding:"utf8", mode:0o600 });
  const projectPath = path.resolve(safeDir, projectFile);
  if (!projectPath.startsWith(safeDir + path.sep)) throw new Error("Project file escaped the workspace.");
  await fs.access(projectPath);
  return safeDir;
}

function killTree(child) {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ }
  try { child.kill("SIGKILL"); } catch { /* already exited */ }
}

function treeRssKb(rootPid) {
  let total = 0;
  const pending = [rootPid];
  const seen = new Set();
  while (pending.length) {
    const pid = pending.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    try {
      const status = readFileSync("/proc/" + pid + "/status", "utf8");
      const match = status.match(/^VmRSS:\s+(\d+) kB/m);
      if (match) total += Number(match[1]);
    } catch { /* process exited */ }
    try {
      const fsSync = { readdirSync, readFileSync };
      for (const task of fsSync.readdirSync("/proc/" + pid + "/task")) {
        try {
          const kids = fsSync.readFileSync("/proc/" + pid + "/task/" + task + "/children", "utf8").trim();
          if (kids) for (const kid of kids.split(/\s+/)) pending.push(Number(kid));
        } catch { /* task gone */ }
      }
    } catch { /* process gone */ }
  }
  return total;
}

function treeCpuSeconds(rootPid) {
  let total = 0;
  const pending = [rootPid];
  const seen = new Set();
  while (pending.length) {
    const pid = pending.pop();
    if (!pid || seen.has(pid)) continue;
    seen.add(pid);
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
      const close = stat.lastIndexOf(")");
      const fields = stat.slice(close + 2).split(" ");
      total += (Number(fields[11]) + Number(fields[12])) / 100;
    } catch { /* process exited */ }
    try {
      for (const task of readdirSync("/proc/" + pid + "/task")) {
        try {
          const kids = readFileSync("/proc/" + pid + "/task/" + task + "/children", "utf8").trim();
          if (kids) for (const kid of kids.split(/\s+/)) pending.push(Number(kid));
        } catch { /* task gone */ }
      }
    } catch { /* process gone */ }
  }
  return Math.round(total * 100) / 100;
}

function collect(child, state, maxOutput) {  const onData = chunk => {
    state.outputBytes += chunk.length;
    if (state.output.length < maxOutput) state.output += chunk.toString("utf8").slice(0, maxOutput - state.output.length);
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
}

async function runDockerJob({ id: requestedId, operation, projectFile, files }) {
  const id = requestedId || crypto.randomUUID();
  const containerName = "mano-dotnet-" + id.slice(0,18);
  await fs.mkdir(WORK_ROOT,{recursive:true});
  const workDir = await fs.mkdtemp(path.join(WORK_ROOT, "mano-dotnet-"));
  let processRef;
  let timedOut = false;
  let spawnError = null;
  let exitCode = null;
  const state = { output:"", outputBytes:0 };
  const maxOutput = 32_000;
  const started = Date.now();

  try {
    const safeDir = await writeProject(workDir, files, projectFile);
    await fs.mkdir(path.join(safeDir, "packages"), { recursive:true, mode:0o777 });
    await fs.chmod(safeDir,0o777);

    const script = operation === "dotnet-build"
      ? 'set -eu; dotnet restore "$1" --ignore-failed-sources --source /workspace/packages --nologo; dotnet build "$1" --no-restore --configuration Release --nologo'
      : 'set -eu; dotnet restore "$1" --ignore-failed-sources --source /workspace/packages --nologo; dotnet test "$1" --no-restore --configuration Release --nologo';

    const args = [
      "run","--rm","--pull=never","--name",containerName,
      "--network=none",
      "--memory=1g","--memory-swap=1g","--cpus=1","--pids-limit=128",
      "--read-only","--tmpfs","/tmp:rw,nosuid,nodev,size=512m",
      "--security-opt=no-new-privileges","--cap-drop=ALL",
      "--user","10001:10001",
      "--env","HOME=/tmp/home",
      "--env","DOTNET_CLI_HOME=/tmp/dotnet",
      "--env","NUGET_PACKAGES=/tmp/nuget",
      "--env","DOTNET_NOLOGO=1",
      "--env","DOTNET_CLI_TELEMETRY_OPTOUT=1",
      "--volume",safeDir + ":/workspace:rw",
      "--workdir","/workspace",
      "--entrypoint","/bin/sh",
      DOTNET_IMAGE,
      "-c",script,"mano-sandbox",projectFile
    ];

    const result = await new Promise((resolve,reject) => {
      processRef = spawn("docker",args,{ stdio:["ignore","pipe","pipe"], env:process.env });
      collect(processRef, state, maxOutput);
      processRef.on("error",error=>{ spawnError=error; reject(error); });
      processRef.on("close",code=>{ exitCode=code; resolve(code); });
      const timer=setTimeout(async()=>{
        timedOut=true;
        spawn("docker",["kill",containerName],{stdio:"ignore"});
        processRef?.kill("SIGKILL");
      },JOB_TIMEOUT_MS);
      processRef.on("close",()=>clearTimeout(timer));
    });
    if (spawnError) throw spawnError;
    return {
      jobId:id, operation,
      success:result === 0 && !timedOut,
      timedOut, exitCode,
      durationMs:Date.now()-started,
      output:state.output,
      outputTruncated:state.outputBytes>maxOutput,
      network:"disabled",
      containerLimits:{ memory:"1 GiB", cpu:"1 core", pids:128, timeoutSeconds:JOB_TIMEOUT_MS/1000 }
    };
  } finally {
    if (processRef && processRef.exitCode === null) {
      spawn("docker",["kill",containerName],{stdio:"ignore"});
      processRef.kill("SIGKILL");
    }
    await fs.rm(workDir,{recursive:true,force:true});
  }
}

async function runDirectJob({ id: requestedId, operation, projectFile, files }) {
  const id = requestedId || crypto.randomUUID();
  await fs.mkdir(WORK_ROOT,{recursive:true});
  const workDir = await fs.mkdtemp(path.join(WORK_ROOT, "mano-dotnet-"));
  const state = { output:"", outputBytes:0 };
  const maxOutput = 32_000;
  const started = Date.now();
  let processRef = null;
  let timedOut = false;
  let exitCode = null;
  let peakRssKb = 0;
  let cpuSeconds = 0;

  try {
    const safeDir = await writeProject(workDir, files, projectFile);
    const home = path.join(safeDir, ".home");
    const nuget = path.join(safeDir, ".nuget");
    await fs.mkdir(home, { recursive:true, mode:0o700 });
    await fs.mkdir(nuget, { recursive:true, mode:0o700 });
    const tmpDir = path.join(safeDir, ".tmp");
    await fs.mkdir(tmpDir, { recursive:true, mode:0o700 });

    const script = SCRIPTS[operation]();

    const childEnv = {
      PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
      DOTNET_CLI_HOME: home,
      PYTHONPATH: process.env.SANDBOX_PYTHON_PATH || "",
      JAVA_HOME: process.env.JAVA_HOME || "",
      NUGET_PACKAGES: process.env.NUGET_PACKAGES || nuget,
      DOTNET_NOLOGO: "1",
      DOTNET_CLI_TELEMETRY_OPTOUT: "1",
      DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
      DOTNET_GCHeapHardLimit: HEAP_LIMIT_HEX,
      DOTNET_gcServer: "0",
      DOTNET_CLI_USE_MSBUILD_SERVER: "0",
      MSBUILDDISABLENODEREUSE: "1",
      DOTNET_CLI_UI_LANGUAGE: "en",
      VSTEST_CONNECTION_TIMEOUT: "150",
      TMPDIR: tmpDir,
      TMP: tmpDir,
      TEMP: tmpDir,
      DOTNET_ROOT: "/usr/share/dotnet",
      LANG: "C.UTF-8",
      http_proxy: "http://127.0.0.1:9",
      https_proxy: "http://127.0.0.1:9",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ALL_PROXY: "http://127.0.0.1:9",
      NO_PROXY: ""
    };

    let command = "/bin/sh";
    let args;
    if (networkIsolated) {
      const envArgs = [];
      for (const [key, value] of Object.entries(childEnv)) envArgs.push("--setenv", key, value);
      args = [
        "--unshare-all","--die-with-parent","--new-session",
        "--ro-bind","/","/","--bind",safeDir,"/workspace",
        "--tmpfs","/tmp","--dev","/dev","--proc","/proc",
        "--chdir","/workspace","--clearenv",
        ...envArgs,
        "--","/bin/sh","-c",script,"mano-sandbox",projectFile
      ];
      command = "bwrap";
    } else {
      args = ["-c", script, "mano-sandbox", projectFile];
    }

    exitCode = await new Promise((resolve,reject) => {
      processRef = spawn(command, args, {
        cwd: networkIsolated ? undefined : safeDir,
        env: networkIsolated ? { PATH: childEnv.PATH } : childEnv,
        stdio: ["ignore","pipe","pipe"],
        detached: true
      });
      collect(processRef, state, maxOutput);
      const sampler = setInterval(() => { peakRssKb = Math.max(peakRssKb, treeRssKb(processRef.pid)); cpuSeconds = Math.max(cpuSeconds, treeCpuSeconds(processRef.pid)); }, 200);
      processRef.on("error", error => { clearInterval(sampler); reject(error); });
      processRef.on("close", code => { clearInterval(sampler); peakRssKb = Math.max(peakRssKb, treeRssKb(processRef.pid)); cpuSeconds = Math.max(cpuSeconds, treeCpuSeconds(processRef.pid)); resolve(code); });
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(processRef);
      }, String(operation).endsWith("-test") ? TEST_TIMEOUT_MS : JOB_TIMEOUT_MS);
      processRef.on("close", () => clearTimeout(timer));
    });

    const peakRssMb = Math.round(peakRssKb / 1024);
    const elapsed = Date.now()-started;
    const limitMs = String(operation).endsWith("-test") ? TEST_TIMEOUT_MS : JOB_TIMEOUT_MS;
    const nearLimit = elapsed > limitMs * 0.8;
    console.log(`job ${id} ${operation} exit=${exitCode} durationMs=${elapsed} peakRssMb=${peakRssMb} cpuSeconds=${cpuSeconds} timedOut=${timedOut} limitMs=${limitMs}` + (nearLimit ? " NEAR_LIMIT" : ""));
    return {
      jobId:id, operation,
      success:exitCode === 0 && !timedOut,
      timedOut, exitCode,
      durationMs:Date.now()-started,
      peakRssMb,
      cpuSeconds,
      nearTimeLimit: elapsed > limitMs * 0.8,
      output:state.output,
      outputTruncated:state.outputBytes>maxOutput,
      network: networkIsolated ? "disabled" : "nuget-offline-only",
      containerLimits:{
        isolation: networkIsolated ? "bubblewrap: new network namespace, read-only root, private /tmp" : "process only (no network namespace)",
        heapLimitHex: HEAP_LIMIT_HEX,
        offlinePackageSource: OFFLINE_PACKAGES,
        timeoutSeconds: JOB_TIMEOUT_MS/1000
      }
    };
  } finally {
    if (processRef) {
      killTree(processRef);
      await new Promise(resolve => setTimeout(resolve, 250));
      killTree(processRef);
    }
    await fs.rm(workDir,{recursive:true,force:true});
  }
}

async function detectIsolation() {
  if (MODE !== "direct") { networkIsolated = true; return; }
  try {
    await new Promise((resolve,reject) => {
      const probe = spawn("bwrap",["--unshare-all","--die-with-parent","--ro-bind","/","/","--dev","/dev","--proc","/proc","--","/bin/true"],{stdio:"ignore"});
      probe.on("error",reject);
      probe.on("close",code => code === 0 ? resolve() : reject(new Error("bwrap exit " + code)));
    });
    networkIsolated = true;
  } catch {
    networkIsolated = false;
  }
}

const queue = [];
let running = false;

function drainQueue() {
  if (running) return;
  const next = queue.shift();
  if (!next) return;
  running = true;
  next.run()
    .then(next.resolve, next.reject)
    .finally(() => { running = false; drainQueue(); });
}

function enqueue(run) {
  return new Promise((resolve, reject) => {
    queue.push({ run, resolve, reject });
    drainQueue();
  });
}

const server=http.createServer(async(req,res)=>{
  const route=new URL(req.url || "/", "http://localhost").pathname;
  if(req.method==="GET" && route==="/health") return send(res,200,{ok:true,service:"Mano AI .NET Sandbox Runner",mode:MODE});
  if(req.method==="GET" && route==="/v1/status"){
    if(!authorized(req)) return send(res,401,{error:"Unauthorized"});
    return send(res,200,{
      ready:true,
      operations:[...Object.keys(SCRIPTS)],
      runtime:".NET SDK 11, Node, Python 3, Java (Maven)",
      mode:MODE,
      networkIsolation:networkIsolated,
      isolation:networkIsolated ? (MODE==="direct" ? "bubblewrap" : "docker") : "process-only",
      environmentVariableNames:Object.keys(process.env).sort(),
      offlinePackageSource: MODE==="direct" ? OFFLINE_PACKAGES : undefined
    });
  }
  if(req.method==="GET" && route.startsWith("/v1/jobs/")){
    if(!authorized(req)) return send(res,401,{error:"Unauthorized"});
    const jobId = route.slice("/v1/jobs/".length);
    const stored = jobResults.get(jobId);
    if(!stored) return send(res,404,{error:"Unknown job id. Only the last " + MAX_STORED_JOBS + " jobs are kept."});
    return send(res,200,stored);
  }
  if(req.method!=="POST" || route!=="/v1/jobs") return send(res,404,{error:"Not found"});
  if(!authorized(req)) return send(res,401,{error:"Unauthorized"});
  if(queue.length >= MAX_QUEUE) return send(res,429,{error:"Sandbox is busy. Retry after the active job finishes."});
  activeJobs++;
  try{
    const body=await readJson(req);
    const operation=jobOperation(body.operation);
    if(!operation) return send(res,400,{error:"Unsupported operation. Use dotnet-build, dotnet-test, node-build, node-test, python-build, python-test, java-build or java-test."});
    const projectFile=String(body.projectFile || "");
    if(!safeProjectPath(projectFile, languageOf(operation))) return send(res,400,{error:"projectFile must be a safe relative project file for this language (csproj, package.json, requirements.txt/pyproject.toml or pom.xml)."});
    const normalized=normalizeFiles(body.files, languageOf(operation));
    if(!normalized.files.some(file=>file.path.toLowerCase()===projectFile.toLowerCase())) {
      return send(res,400,{error:"The selected .csproj file must be included in files."});
    }
    if(MODE==="docker" && !/^[a-zA-Z0-9._:/-]{1,180}$/.test(DOTNET_IMAGE)) return send(res,500,{error:"DOTNET_SANDBOX_IMAGE is invalid."});
    const requestedJobId = typeof body.jobId === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.jobId) ? body.jobId : undefined;
    const result = await enqueue(() => MODE === "direct"
      ? runDirectJob({id:requestedJobId,operation,projectFile,files:normalized.files})
      : runDockerJob({id:requestedJobId,operation,projectFile,files:normalized.files}));
    const payload = {...result,files:normalized.files.length,totalBytes:normalized.totalBytes};
    rememberJob(result.jobId, payload);
    return send(res,result.success?200:422,payload);
  }catch(error){
    return send(res,Number(error && error.status)||500,{success:false,error:String(error && error.message || "Sandbox execution failed.").slice(0,600)});
  }finally{
    activeJobs=Math.max(0,activeJobs-1);
  }
});

await detectIsolation();
server.listen(PORT,"0.0.0.0",()=>console.log("Mano AI .NET Sandbox Runner listening on "+PORT+"; mode="+MODE+"; networkIsolation="+networkIsolated));
process.on("SIGTERM",()=>server.close(()=>process.exit(0)));
