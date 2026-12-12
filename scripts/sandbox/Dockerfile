FROM node:22-slim

# Install git and python3 (used for real POSIX PTY interactive wizard verification)
RUN apt-get update \
  && apt-get install -y --no-install-recommends git python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Create unprivileged non-root sandbox user
RUN useradd -m -s /bin/bash tester \
  && mkdir -p /workspace /reports \
  && chown -R tester:tester /workspace /reports

USER tester
WORKDIR /workspace

ENTRYPOINT ["node", "/mnt/scripts/sandbox/run-sandbox-suite.mjs"]
