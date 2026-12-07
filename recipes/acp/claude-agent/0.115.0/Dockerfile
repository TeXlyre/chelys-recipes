FROM node:22-bookworm-slim

ARG TARGETARCH
ARG WEBSOCAT_VERSION=1.14.2
ARG CLAUDE_AGENT_ACP_VERSION=0.115.0

ENV CLAUDE_AGENT_ACP_PROTOCOL=v1
ENV TEXLYRE_ACP_RESTRICT_LOCAL_COMMANDS=1
ENV WS_PORT=7061
ENV TEXLYRE_ACP_WORKSPACE=/home/node/workspace

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; \
    case "$TARGETARCH" in \
        amd64) target=x86_64-unknown-linux-musl; sha=cd26f92cb507f620e2d54fe6e126f4dc191f3eee90f2b53bccf07eac0645ec84 ;; \
        arm64) target=aarch64-unknown-linux-musl; sha=cdd6b0bee24c81c537cb9ef257b433625355e0bbe002235f8df1e70acbd2c1dd ;; \
        *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /usr/local/bin/websocat \
        "https://github.com/vi/websocat/releases/download/v${WEBSOCAT_VERSION}/websocat.${target}"; \
    echo "$sha  /usr/local/bin/websocat" | sha256sum -c -; \
    chmod 755 /usr/local/bin/websocat

RUN npm install --global "@agentclientprotocol/claude-agent-acp@${CLAUDE_AGENT_ACP_VERSION}" \
    && npm cache clean --force

COPY texlyre-acp-bridge.cjs session-meta.json /opt/texlyre-acp/

USER node
WORKDIR /home/node

EXPOSE 7061

ENTRYPOINT ["sh", "-c", "exec websocat --text --exit-on-eof ws-l:0.0.0.0:$WS_PORT exec:node --exec-args /opt/texlyre-acp/texlyre-acp-bridge.cjs --session-meta /opt/texlyre-acp/session-meta.json claude-agent-acp"]
