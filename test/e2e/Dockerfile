# The UI test's desktop: Electron's runtime libraries, a virtual display, and OpenSSH client
# tools. Built by test/e2e/run.sh; nothing from the repository is baked in (it is mounted).
FROM node:22-bookworm-slim
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \
      xvfb xauth libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgtk-3-0 libgbm1 \
      libasound2 libxss1 libxshmfence1 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 \
      libpango-1.0-0 libcairo2 fonts-dejavu-core openssh-client procps xdotool \
    && rm -rf /var/lib/apt/lists/*
# xdotool: real key presses through X, which pass the app's menu shortcuts the way a person's do
# (CDP key events go straight to the page and skip them). Test-only.
# alice runs the app. Not root: Electron refuses to run as root without --no-sandbox, and the
# point is to run it exactly as a user would, sandbox and all.
RUN useradd -m -u 1500 alice
