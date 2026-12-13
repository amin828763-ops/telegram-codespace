FROM mcr.microsoft.com/devcontainers/base:ubuntu-24.04

# =============================================================================
# Telegram Codespace image: a root Linux VPS inside a devcontainer
#
# Ported from the upstream vps-codespace-test devcontainer, with the defects found
# during live verification fixed at BUILD time rather than at boot time.
#
# The guiding rule: anything that must be true before the C2 daemon can trust
# the box is baked into the image, never downloaded during postCreate.
# =============================================================================

ENV DEBIAN_FRONTEND=noninteractive

# =============================================================================
# 1. System init, networking, VPN, web server, sysadmin packages
#
# Acquire::Retries guards against the transient Ubuntu pool/mirror drift that
# failed the first Phase 3 build (see the common-utils note in devcontainer.json).
# =============================================================================
RUN apt-get update -o Acquire::Retries=5 \
 && apt-get install -y --no-install-recommends -o Acquire::Retries=5 \
    # Python runtime
    python3 \
    python3-pip \
    # Web server & reverse proxy
    nginx \
    # Process management & scheduling
    procps \
    cron \
    supervisor \
    # Networking, firewalls & diagnostics
    iptables \
    iproute2 \
    ufw \
    net-tools \
    iputils-ping \
    dnsutils \
    traceroute \
    tcpdump \
    socat \
    netcat-openbsd \
    lsof \
    mtr-tiny \
    iperf3 \
    jq \
    # VPN & tunnelling dependencies (WireGuard, userspace wireguard-go, resolvconf)
    wireguard-tools \
    wireguard-go \
    resolvconf \
    kmod \
    openvpn \
    # Storage & userspace filesystems (FUSE, loop devices)
    fuse3 \
    libfuse2t64 \
    sshfs \
    util-linux \
    # Editors, shells & common utilities
    curl \
    wget \
    rsync \
    unzip \
    nano \
    vim \
    tmux \
    htop \
    sudo \
    ca-certificates \
    # zsh/git/fzf replace the ghcr common-utils feature, which ran a full
    # apt-get upgrade during feature install and failed on a 404 (nginx
    # 1.24.0-2ubuntu7.20 from security.ubuntu.com), aborting the whole build.
    zsh \
    git \
    fzf \
    && rm -rf /var/lib/apt/lists/*

# =============================================================================
# 2. Directories
# =============================================================================
RUN mkdir -p /dev/net /data /mnt/storage /root/.ssh && chmod 700 /root/.ssh

# =============================================================================
# 3. DEFECT 1 FIX — the intelligent systemctl shim is baked into the image.
#
# The devcontainers base image ships /usr/local/bin/systemctl as a 254-byte
# stub that prints "systemd is not running in this container" and exits 0.
# Because it exits 0, every `systemctl start X || service X start` fallback in
# the original start-services.sh silently never fired — that is the defect that
# made the box report "all services active" while nginx and cron were dead.
#
# Installing the real shim at build time means it is present even if postCreate
# is interrupted, so the stub can never be reached again.
# =============================================================================
COPY systemctl-shim.sh /usr/local/bin/systemctl
RUN chmod 0755 /usr/local/bin/systemctl \
 && head -5 /usr/local/bin/systemctl | grep -q 'Intelligent systemctl shim' \
 || { echo "FATAL: systemctl shim not installed correctly"; exit 1; }

# =============================================================================
# 4. DEFECT 4 FIX — nofile/nproc 65535 for every login and every PTY.
#
# runArgs --ulimit only sets the container-level cap. A freshly exec'd shell
# still reports the soft limit (1024), which is what the original box did.
# Three layers below cover interactive shells, PAM sessions, and anything that
# never reads /etc/profile.d (such as the C2 daemon's `bash --norc`).
# =============================================================================
RUN printf '%s\n' \
      '# Unified VPS: raise fd/process ceilings to match runArgs --ulimit' \
      '* soft nofile 65535' \
      '* hard nofile 65535' \
      '* soft nproc  65535' \
      '* hard nproc  65535' \
      'root soft nofile 65535' \
      'root hard nofile 65535' \
      'root soft nproc  65535' \
      'root hard nproc  65535' \
      > /etc/security/limits.conf

RUN printf '%s\n' \
      '# Unified VPS: shell-session soft limits.' \
      '# Positional form sets ONE field each; a bare `ulimit -n 65535` would set' \
      '# both and make the soft limit permanently unraisable.' \
      'ulimit -Sn 65535 2>/dev/null || true' \
      'ulimit -Hn 65535 2>/dev/null || true' \
      'ulimit -Su 65535 2>/dev/null || true' \
      'ulimit -Hu 65535 2>/dev/null || true' \
      > /etc/profile.d/99-vps-limits.sh \
 && chmod 0644 /etc/profile.d/99-vps-limits.sh

RUN grep -q pam_limits /etc/pam.d/common-session \
      || echo 'session required pam_limits.so' >> /etc/pam.d/common-session

# =============================================================================
# 5. DEFECT 5 FIX — /root/.opencode/bin is on PATH for interactive shells AND
# for the C2 PersistentPTY, which spawns `bash --norc --noprofile` and so never
# reads /etc/profile.d. (The daemon also injects PATH explicitly; this covers
# every other entry point.)
# =============================================================================
ENV PATH=/root/.opencode/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
RUN printf '%s\n' \
      '# Unified VPS: opencode lives outside the default PATH' \
      'export PATH="/root/.opencode/bin:$PATH"' \
      > /etc/profile.d/99-opencode-path.sh \
 && chmod 0644 /etc/profile.d/99-opencode-path.sh

# =============================================================================
# 6. DEFECT 3 FIX — service verification that does not lie.
# =============================================================================
COPY vps-healthcheck.sh /usr/local/bin/vps-healthcheck
RUN chmod 0755 /usr/local/bin/vps-healthcheck \
 && head -1 /usr/local/bin/vps-healthcheck | grep -q '^#!'

WORKDIR /workspaces
