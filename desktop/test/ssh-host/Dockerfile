# A throwaway SSH host for the desktop app's end-to-end host test (test/ssh-e2e.mjs): Ubuntu 24.04
# with systemd and logind (so the runner's user service and linger are real), sshd with key sign-in
# only, git, tmux and sudo (the tester's password, "secret", is typed into the app's assisted-fix
# terminal for `sudo loginctl enable-linger`). No harness: the host's runner uses the fake harness
# (TETHER_FAKE_HARNESS=1).
# Build (the RUN steps need the network): docker build --network host -t tether-desktop-test-host:24.04 test/ssh-host
FROM ubuntu:24.04
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv libpam-systemd dbus openssh-server ca-certificates procps iproute2 git tmux sudo \
 && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash -G sudo tester \
 && echo 'tester:secret' | chpasswd \
 && install -d -m 700 -o tester -g tester /home/tester/.ssh \
 && printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin no\n' > /etc/ssh/sshd_config.d/tether-test.conf \
 && systemctl enable ssh.service
CMD ["/sbin/init"]
