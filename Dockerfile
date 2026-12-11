FROM cuelang/cue:0.17.1 AS cue-source
FROM ghcr.io/astral-sh/uv:0.11.19 AS uv-source
FROM python:3.15.0b4-slim-trixie

ARG TARGETARCH
ARG OPENCODE_VERSION=2.1.4

COPY --from=cue-source /usr/bin/cue /usr/local/bin/cue
COPY --from=uv-source /uv /usr/local/bin/uv

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash \
    build-essential \
    ca-certificates \
    cargo \
    curl \
    git \
    libffi-dev \
    libssl-dev \
    linux-libc-dev \
    nodejs \
    npm \
    openssh-client \
    rustc \
    && rm -rf /var/lib/apt/lists/*

# Use the glibc release binary, not the musl binary in the OpenCode image.
RUN case "$TARGETARCH" in \
        amd64) asset=opencode-linux-x64-baseline ;; \
        arm64) asset=opencode-linux-arm64 ;; \
        *) echo "Unsupported OpenCode architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac \
    && curl -fsSL "https://opencode.ai/files/bin/$OPENCODE_VERSION/$asset.tar.gz" -o /tmp/opencode.tar.gz \
    && tar -xzf /tmp/opencode.tar.gz -C /usr/local/bin opencode \
    && rm /tmp/opencode.tar.gz

# Keep container interpreters separate from host-mounted uv installations.
ENV UV_PYTHON_INSTALL_DIR=/opt/uv/python
ENV UV_PYTHON_BIN_DIR=/opt/uv/bin
ENV PATH="/opt/uv/bin:${PATH}"

RUN uv python install 3.12 3.13 3.14 \
    && ln -s /usr/local/bin/python3.15 /opt/uv/bin/python3.15 \
    && /opt/uv/bin/python3.12 --version \
    && /opt/uv/bin/python3.13 --version \
    && /opt/uv/bin/python3.14 --version \
    && /opt/uv/bin/python3.15 --version

ENV UV_TOOL_DIR=/opt/uv/tools
ENV UV_TOOL_BIN_DIR=/usr/local/bin

# Common Python tools
RUN uv tool install --python 3.12 prek \
    && prek --version

# A container-native CLI and encrypted backend shared by all agents.
RUN uv tool install --python 3.12 keyring==25.7.0 --with keyrings.cryptfile==1.3.9 \
    && keyring --help

# Keep Azure CLI separate from the Python 3.15 project runtime.
RUN uv venv --python /opt/uv/bin/python3.12 /opt/azure-cli \
    && uv pip install --no-cache --prerelease allow --python /opt/azure-cli/bin/python azure-cli==2.91.0 pip \
    && ln -s /opt/azure-cli/bin/az /usr/local/bin/az

# Install the DevOps extension at build time for the runtime user.
ENV AZURE_EXTENSION_DIR=/opt/azure-cli/extensions
RUN AZURE_CONFIG_DIR=/tmp/azure-cli-build az extension add --name azure-devops --yes \
    && rm -rf /tmp/azure-cli-build

# Keep nvm separate from host-installed Node binaries.
ENV NVM_DIR=/opt/nvm
RUN git clone --depth 1 --branch v0.40.8 https://github.com/nvm-sh/nvm.git "$NVM_DIR" \
    && chown -R 1000:1000 "$NVM_DIR" \
    && printf '%s\n' '. "$NVM_DIR/nvm.sh" --no-use' > /etc/profile.d/nvm.sh

# OpenCode runs non-interactive Bash commands; those do not read profile files.
ENV BASH_ENV=/etc/profile.d/nvm.sh

USER 1000:1000

# Compose sets HOME at runtime, but the build user has no writable home.
RUN HOME="$(mktemp -d)" bash -c 'export AZURE_CONFIG_DIR="$HOME/.azure" \
    && az --version && az boards --help \
    && opencode --version && cue version && git --version && uv --version && cargo --version && rustc --version && node --version && npm --version && nvm --version'

ENTRYPOINT ["opencode"]
