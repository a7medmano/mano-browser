FROM node:24-bookworm-slim

ENV NODE_ENV=production
ENV PORT=8081
ENV SANDBOX_WORK_ROOT=/opt/mano-ai-sandbox
ENV SANDBOX_RUNNER_MODE=direct
ENV SANDBOX_OFFLINE_PACKAGES=/opt/nuget-offline
ENV DOTNET_ROOT=/usr/share/dotnet
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1
ENV DOTNET_NOLOGO=1
ENV DOTNET_SKIP_FIRST_TIME_EXPERIENCE=1

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl libicu-dev bubblewrap \
    && rm -rf /var/lib/apt/lists/*

# .NET SDKs in a shared location the unprivileged runtime user can execute.
# 11 is the default (highest); 10 and 8 ship their own targeting packs and runtimes,
# so projects that target net8.0 / net10.0 build offline without downloading packs.
RUN curl -sSL https://dot.net/v1/dotnet-install.sh -o /tmp/dotnet-install.sh \
    && for channel in 11.0 10.0 8.0; do \
         bash /tmp/dotnet-install.sh --channel "$channel" --install-dir /usr/share/dotnet --no-path; \
       done \
    && ln -s /usr/share/dotnet/dotnet /usr/bin/dotnet \
    && rm -f /tmp/dotnet-install.sh \
    && dotnet --list-sdks \
    && dotnet --list-runtimes | head -20

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server.mjs security.mjs ./

# Warm a flat offline NuGet feed with the packages a small build/test project
# needs, so `dotnet restore --source /opt/nuget-offline` works with no internet.
RUN mkdir -p /opt/nuget-offline /tmp/warm \
    && cd /tmp/warm \
    && dotnet new classlib -o lib --no-restore > /dev/null \
    && dotnet new xunit -o tests --no-restore > /dev/null \
    && cd tests \
    && dotnet add reference ../lib/lib.csproj > /dev/null \
    && dotnet restore tests.csproj --packages /opt/nuget-cache > /dev/null \
    && find /opt/nuget-cache -name '*.nupkg' -exec cp -n {} /opt/nuget-offline/ \; \
    && rm -rf /tmp/warm /opt/nuget-cache \
    && ls /opt/nuget-offline | wc -l

RUN mkdir -p /opt/mano-ai-sandbox && chown -R node:node /app /opt/mano-ai-sandbox /opt/nuget-offline
USER node

EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8081)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","server.mjs"]
