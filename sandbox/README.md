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
