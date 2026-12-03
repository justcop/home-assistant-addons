# The upstream monorepo has *two* independently built Node 24 packages.
# Package them into one HA app, with only the authenticated MCP proxy exposed.
# Pin the commit: never build a floating main branch for a private-message service.
FROM node:24-bookworm-slim AS build
ARG UPSTREAM_COMMIT=5f19883b0d8e2f672d486aa6307f3e945b49532e
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN curl -fLsS --retry 3 "https://github.com/spare-cycles/whatsapp-mcp/archive/${UPSTREAM_COMMIT}.tar.gz" -o /tmp/source.tar.gz \
    && tar -xzf /tmp/source.tar.gz --strip-components=1 -C /src \
    && rm /tmp/source.tar.gz
COPY patch-upstream.mjs patch-baileys-clear-chat.mjs patch-baileys-meta-ai.mjs review-mcp-register.ts privacy-retention.ts history-backfill.ts history-observer.ts patch-pairing.mjs /src/
RUN node /src/patch-upstream.mjs && node /src/patch-pairing.mjs
RUN corepack enable && pnpm install --frozen-lockfile \
    && pnpm -r run build \
    && pnpm deploy --filter whatsapp-api --prod --legacy /opt/out/api \
    && pnpm deploy --filter whatsapp-mcp --prod --legacy /opt/out/mcp \
    && node /src/patch-baileys-clear-chat.mjs \
    && node /src/patch-baileys-meta-ai.mjs
# Verify the exact deployed Baileys modules are present; never package an
# image with silently missing privacy instrumentation.
RUN node -e "const fs=require('node:fs'); for(const f of ['/opt/out/api/node_modules/baileys/lib/Socket/messages-recv.js','/opt/out/api/node_modules/baileys/lib/Utils/chat-utils.js']) if(!fs.existsSync(f))throw Error('Missing patched Baileys module: '+f)"

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg poppler-utils ca-certificates python3 python3-venv qrencode \
    && rm -rf /var/lib/apt/lists/*
# Local crypt15 decryption; fixed upstream revision, never installs at runtime.
RUN python3 -m venv /opt/wa-phone-import && /opt/wa-phone-import/bin/pip install --no-cache-dir 'https://github.com/ElDavoo/wa-crypt-tools/archive/b6f67453d19e443f53f57da0361f3ef5e8b6821d.tar.gz'
COPY phone-import.mjs phone-decrypt.py phone-decrypt-test.py phone-import-upload-test.mjs /opt/whatsapp-addon/
COPY --from=build /opt/out/api /opt/whatsapp-api
COPY --from=build /opt/out/mcp /opt/whatsapp-mcp
COPY run.mjs archive-server.mjs archive-data.mjs review-data.mjs storage.mjs archive-merge.mjs history-metrics.mjs history-recovery.mjs history-alerts.mjs prune-meta-ai.mjs protocol-retention.mjs restore-self-lid.mjs cloud-backup.mjs home-assistant-alerts.mjs maintenance-monitor.mjs /opt/whatsapp-addon/
COPY archive-ui/ /opt/whatsapp-addon/archive-ui/
ENV NODE_ENV=production
EXPOSE 8099
CMD ["node", "/opt/whatsapp-addon/run.mjs"]
