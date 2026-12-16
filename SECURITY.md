# Security policy

Clusty can type into your terminals and approve what AI agents run, so security reports matter a lot to us. Thank you for looking.

## Report a vulnerability

Please do not open a public issue. Use one of these instead:

- GitHub: [report a vulnerability privately](https://github.com/TheXik/clusty/security/advisories/new) in this repo.
- Email: clusty@lukashellesch.com

Include what you found, the steps to reproduce it, the version (`clusty --version` and the app version) and what an attacker could do with it. You will get a first answer within a week. Please give us a chance to ship a fix before you publish.

## What is in scope

- The bridge and the `clusty` CLI (`bridge/`), including pairing, authentication, approvals and the terminal backends.
- The iPhone, Apple Watch, Android and macOS apps.
- The hosted relay and push workers (`relay/`). Test against your own self-hosted relay, never against other people's sessions.
- The install script and release signing (`site/install.sh`, `scripts/sign-release.sh`).

Out of scope: denial of service by flooding the hosted relay, social engineering, and bugs that need an already compromised computer or phone.

## Supported versions

Fixes go into the latest release. Please update before you report.
