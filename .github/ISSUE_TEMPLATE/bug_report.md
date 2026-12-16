---
name: Bug report
about: Report something that isn't working as expected
title: "[Bug]: "
labels: bug, needs-triage
assignees: ''
---

<!-- Report vulnerabilities privately using
     https://github.com/ashlrai/phantom/blob/master/SECURITY.md.
     Share only the relevant output. Remove credentials, private URLs and
     personal paths from logs, config snippets and screenshots. -->

## Describe the bug

A clear and concise description of what the bug is.

## To reproduce

Start with the command or console page that fails. Include any setup needed
to reproduce the behavior with sample data.

1. Starting from…
2. Run…
3. Observe…

## Expected behavior

What you expected to happen.

## Actual behavior

What actually happened. Include any error output.

```
<paste output here>
```

## Fleet / autonomous loop context

If the bug involves the autonomous operator, include the engine and model,
the kill-switch state shown by `phm fleet status`, and a short redacted excerpt
around the failure.

## Environment

- Phantom version: <!-- output of `phm --version` or `npm run dev -- --version` for a source checkout -->
- Source revision, if applicable: <!-- output of `git rev-parse --short HEAD` -->
- Node.js version: <!-- output of `node --version` -->
- OS: <!-- e.g. macOS 15.5, Ubuntu 24.04 -->
- Install method: <!-- npm install -g @ashlr/phantom / install.sh / install.ps1 / desktop app / source -->

## Additional context

Add any other context about the problem here (logs, screenshots, related commands).
