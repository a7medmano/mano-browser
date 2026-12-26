# Mano AI .NET sandbox runner (no-Docker deployment)

The same service as `sandbox-runner/` in ManoAI, with one extra mode: when `SANDBOX_RUNNER_MODE=direct`
it runs `dotnet build` / `dotnet test` inside this container instead of launching a nested Docker
container. That makes it deployable on a platform that provides no Docker socket (Render, for example).

Isolation in direct mode:
- the build runs inside a **bubblewrap** sandbox (`--unshare-all`): a new network namespace, a
  read-only root filesystem, a private `/tmp`, and a writable bind of the job directory only;
- if bubblewrap is unavailable the service reports `networkIsolation: false` in `/v1/status` and falls
  back to running the build as a plain child process with proxy variables pointed at a dead port;
- NuGet restore is offline-only: `--source $SANDBOX_OFFLINE_PACKAGES`, a flat folder of `.nupkg`
  files warmed into the image at build time. A project that references a package outside that feed
  fails to restore, by design;
- `DOTNET_GCHeapHardLimit` caps the managed heap, `SANDBOX_JOB_TIMEOUT_MS` caps the job, the output is
  capped at 32 KB, and one job runs at a time (`MAX_CONCURRENT_JOBS`).

Environment: `SANDBOX_API_TOKEN` (required, 32+ chars), `SANDBOX_RUNNER_MODE=direct`,
`SANDBOX_OFFLINE_PACKAGES` (default `/opt/nuget-offline`), `SANDBOX_WORK_ROOT`, `PORT`.

API: `GET /health`, `GET /v1/status`, `POST /v1/jobs` with
`{ "operation": "dotnet-build" | "dotnet-test", "projectFile": "path/to/App.csproj", "files": [{ "path", "content" }] }`.

## Multi-language operations (branch `sandbox-multilang`)

Operations: `dotnet-build`, `dotnet-test`, `node-build`, `node-test`, `python-build`,
`python-test`, `java-build`, `java-test`. Each one keeps the .NET controls: one job at a
time, a hard timeout (150s build / 300s test), a frozen offline package source, and a
non-root runtime user.

| language | project file | offline source | runtime |
| --- | --- | --- | --- |
| .NET | `*.csproj` | `/opt/nuget-offline` | dotnet SDK 11 |
| Node | `package.json` | `/opt/npm-cache` copied into the per-job workspace (`npm ci --offline --ignore-scripts`) | node 22 |
| Python | `requirements.txt` | `/opt/py-wheels` installed to the per-job writable workspace (`pip --no-index --target`) | python 3.11 |
| Java | `pom.xml` | `/opt/m2` copied into the per-job workspace (`mvn -o -Dmaven.repo.local=$PWD/.m2-cache`) | OpenJDK 21 + Maven |

Image: `Dockerfile.multilang` (the original `Dockerfile` is unchanged). The multi-language Dockerfile copies `package.json`, `server.mjs` and `security.mjs` into `/app`; those files are required for the image to start.

### Local runs: toolchains must live outside /tmp

With `networkIsolation` on, jobs run under bubblewrap with `--tmpfs /tmp`, so anything
installed under `/tmp` (a JDK, a pytest target directory) is invisible inside the job and
shows up as `javac: not found` or `No module named pytest`. Install the toolchains
somewhere that survives, e.g. `~/.sandbox-tools`, and pass them explicitly:

```sh
export JAVA_HOME=$HOME/.sandbox-tools/jdk21
export SANDBOX_PYTHON_PATH=$HOME/.sandbox-tools/pylibs
export PATH=$JAVA_HOME/bin:$PATH
```
