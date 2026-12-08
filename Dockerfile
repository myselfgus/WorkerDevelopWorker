# Imagem do sandbox do WDW (Sandbox SDK 1.0, scheduling policy durable_object).
# Publicada em registry.cloudflare.com e referenciada por digest (images.sandbox).
# Nenhuma credencial fica na imagem: o WDW passa as chaves em cada comando (env do exec).
FROM node:24-trixie-slim

# Só para o build atrás de proxy com inspeção TLS: CA extra confiada durante o build e removida no fim.
ARG BUILD_EXTRA_CA=sandbox/build-proxy-ca.crt
COPY ${BUILD_EXTRA_CA} /usr/local/share/ca-certificates/build-extra-ca.crt
ENV SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/build-extra-ca.crt \
    UV_NATIVE_TLS=1 REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
RUN apt-get -o Acquire::https::Verify-Peer=false update >/dev/null 2>&1; \
    (apt-get -o Acquire::https::Verify-Peer=false install -y --no-install-recommends ca-certificates >/dev/null 2>&1 || true); \
    update-ca-certificates

ENV DEBIAN_FRONTEND=noninteractive \
    PATH="/root/.local/bin:/root/.bun/bin:/opt/agent-libs/bin:/usr/lib/google-cloud-sdk/bin:${PATH}"

# Sistema: git, build, Python, busca, FUSE/s3fs (montagem do bucket), rsync (sincronização).
# Repositórios apt: GitHub CLI, Claude Code, Google Cloud CLI.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl wget gnupg apt-transport-https git git-lfs openssh-client jq ripgrep fd-find rsync \
      unzip zip xz-utils tar procps less nano vim-tiny tree file \
      build-essential pkg-config python3 python3-pip python3-venv python3-dev \
      fuse3 s3fs inotify-tools sqlite3 \
 && ln -sf /usr/bin/fdfind /usr/local/bin/fd \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
 && curl -fsSL https://downloads.claude.ai/keys/claude-code.asc -o /etc/apt/keyrings/claude-code.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/claude-code.asc] https://downloads.claude.ai/claude-code/apt/stable stable main" > /etc/apt/sources.list.d/claude-code.list \
 && curl -fsSL https://packages.cloud.google.com/apt/doc/apt-key.gpg | gpg --dearmor -o /etc/apt/keyrings/cloud.google.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/cloud.google.gpg] https://packages.cloud.google.com/apt cloud-sdk main" > /etc/apt/sources.list.d/google-cloud-sdk.list \
 && apt-get update && apt-get install -y --no-install-recommends gh claude-code google-cloud-cli \
 && rm -rf /var/lib/apt/lists/*

# CLIs Node: Cloudflare (wrangler, cf), OpenCode, Firebase, MCP (inspector, mcp-remote), ACP (adaptador do Claude), TypeScript.
RUN npm install -g --no-fund --no-audit \
      wrangler@4.151.1 cf@1.0.0-beta.18 opencode-ai@1.19.3 firebase-tools@15.34.0 \
      @modelcontextprotocol/inspector@2.11.0 mcp-remote@0.15.1 @zed-industries/claude-agent-acp@0.23.1 \
      typescript@5.9.3 tsx \
 && npm cache clean --force

# Google Antigravity CLI (agy), com GEMINI_API_KEY como provedor (a chave chega no env do comando).
RUN curl -fsSL https://antigravity.google/cli/install.sh | bash \
 && mkdir -p /root/.gemini/antigravity-cli \
 && echo '{"modelProvider":"gemini"}' > /root/.gemini/antigravity-cli/settings.json

# uv; Google ADK (comando `adk`) e FastMCP como ferramentas;
# bibliotecas de MCP, A2A, ACP e Gemini num ambiente Python compartilhado (/opt/agent-libs).
COPY --from=ghcr.io/astral-sh/uv:0.13.1 /uv /uvx /usr/local/bin/
RUN uv tool install google-adk==2.12.0 \
 && uv tool install fastmcp-slim --with fastmcp==4.1.0 \
 && uv venv /opt/agent-libs \
 && uv pip install --python /opt/agent-libs/bin/python \
      "mcp[cli]==2.3.0" a2a-sdk==1.2.2 agent-client-protocol==0.12.1 google-genai==2.31.0 google-cloud-aiplatform==2.5.0

# Bun.
RUN curl -fsSL https://bun.sh/install | bash

# Skills (as mesmas disponíveis nas sessões do Claude) em ~/.claude/skills; skill oficial da API do Manus (não existe CLI oficial).
COPY sandbox/skills/ /root/.claude/skills/
RUN npx --yes skills add https://open.manus.ai/docs --skill manus-api --agent claude-code --global --yes || true

# Git: credenciais vêm do env de cada comando (ARTIFACTS_GIT_TOKEN, GITHUB_TOKEN) por um helper; nada é gravado em disco.
COPY sandbox/git-credential-wdw /usr/local/bin/git-credential-wdw
RUN chmod 0755 /usr/local/bin/git-credential-wdw \
 && git config --system credential.helper wdw \
 && git config --system init.defaultBranch main \
 && git config --system user.name "WDW" \
 && git config --system user.email "wdw@exemplo.dev"

# Helper do Sandbox SDK 1.0 (Files e S3Mount). A tag acompanha a versão do @cloudflare/sandbox no package.json.
COPY --from=docker.io/cloudflare/sandbox:1.0.1 /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim

ENV DISABLE_AUTOUPDATER=1 WRANGLER_SEND_METRICS=false CLOUDSDK_CORE_DISABLE_PROMPTS=1
# Shell de login (bash -lc, usado pelo sandbox) recompõe o PATH a partir de /etc/profile: inclui aqui todos os diretórios das ferramentas.
RUN printf '%s\n' 'export PATH="/root/.local/bin:/root/.bun/bin:/opt/agent-libs/bin:/usr/lib/google-cloud-sdk/bin:$PATH"' \
      'export DISABLE_AUTOUPDATER=1 WRANGLER_SEND_METRICS=false CLOUDSDK_CORE_DISABLE_PROMPTS=1' > /etc/profile.d/wdw-tools.sh \
 && chmod 0644 /etc/profile.d/wdw-tools.sh
RUN rm -f /usr/local/share/ca-certificates/build-extra-ca.crt && update-ca-certificates --fresh >/dev/null \
 && mkdir -p /workspace /mnt/project
ENV NODE_EXTRA_CA_CERTS= UV_NATIVE_TLS= REQUESTS_CA_BUNDLE=
WORKDIR /workspace
CMD ["sleep", "infinity"]
