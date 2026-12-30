# Security Policy

tystie stores database credentials, cloud tokens and SSH keys, so security reports are taken
seriously and handled with priority.

## Supported Versions

Only the latest release receives security fixes. tystie is still before 1.0, so there are no
maintained older branches.

## Reporting a Vulnerability

Please do **not** open a public issue for security problems.

Report them privately through GitHub instead: open the
[Security tab](https://github.com/ThemePoint/tystie/security) of this repository and click
**Report a vulnerability**.

Helpful details:

- the affected version and operating system
- the steps to reproduce, or a proof of concept
- the impact you see, for example which data an attacker could read or change

You will get a first answer within 7 days. Once the issue is confirmed, a fix is prepared and
released, and the report is published as a security advisory. You are credited there unless you
prefer not to be.

## Scope

Especially relevant are:

- the encrypted vaults and the account lock (Touch ID, auto-lock)
- the storage of passwords, tokens and keys
- SSH, proxy and cloud tunnels
- the Copilot, including its read-only mode and the queries it may run
- the IPC bridge between the renderer and the main process

Out of scope are problems in the databases or cloud services tystie connects to, and attacks that
already require full access to the user's unlocked machine.
