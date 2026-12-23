---
name: systematic-debugging
description: Use when a bug, test/build failure, performance regression, or unexpected behavior needs a fix
---

# Systematic debugging

Do not patch symptoms before identifying the cause.

1. Capture the exact failure, environment and reproducible steps.
2. Read the first relevant error and recent diff; avoid broad exploration.
3. Trace the failing value across component boundaries with targeted evidence.
4. State one primary hypothesis and one plausible alternative.
5. Run the smallest experiment that distinguishes them.
6. Implement the minimal root-cause fix.
7. Add or update a regression check and run fresh verification.

If the issue is not reproducible, request the missing log/HAR/data instead of
guessing. Do not stack speculative fixes. After two disproved hypotheses,
summarize evidence and narrow the scope before more tool calls.
