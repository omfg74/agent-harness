---
name: verification-before-completion
description: Use before claiming work is complete, fixed, passing, or ready to commit, push, or merge
---

# Verification before completion

Evidence must precede every success claim.

1. Identify the command or observable scenario that proves the claim.
2. Run it fresh at the scope required by the task.
3. Check the complete exit status and failure count.
4. Compare the result with every acceptance criterion.
5. Report the actual result; distinguish passed, failed, skipped and not run.

A previous run, partial test, clean diff, agent report, or “should pass” is not
verification. If a full check is blocked or disproportionately expensive, run
the safest relevant subset and state the limitation explicitly.
