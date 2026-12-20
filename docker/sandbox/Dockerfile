# Isolated deterministic full-stack runtime for RANDOM-X with Xvfb virtual display.
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    DISPLAY=:99 \
    XVFB_WHD=1440x900x24 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    socat \
    git \
    python3 \
    sqlite3 \
    xvfb \
    x11-utils \
    fonts-dejavu-core \
    libnss3 \
    libatk1.0-0 \
    libatk-bridge2.0-0 \
    libcups2 \
    libdrm2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxfixes3 \
    libxrandr2 \
    libgbm1 \
    libasound2 \
  && rm -rf /var/lib/apt/lists/*

RUN useradd -m -u 10001 -s /bin/bash sandbox
WORKDIR /workspace
COPY entrypoint.sh /usr/local/bin/random-sandbox-entrypoint
RUN chmod +x /usr/local/bin/random-sandbox-entrypoint

USER sandbox
ENTRYPOINT ["/usr/local/bin/random-sandbox-entrypoint"]
CMD ["sleep", "infinity"]
