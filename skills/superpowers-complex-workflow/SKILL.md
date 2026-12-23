---
name: superpowers-complex-workflow
description: Use when work spans repositories, changes public contracts/schema/migrations, touches security/auth, or requires an explicit architectural trade-off
---

# Complex development workflow

Use rigor only where complexity justifies its context cost.

1. Define goal, scope, out-of-scope, owner repositories and done criteria.
2. If the request mixes 3+ independent goals or plan + implementation + MR +
   audit, propose adjacent chats with a concise handoff before tool calls and
   wait for the user's choice.
3. Inspect only the minimum architecture and code needed to compare 2–3 viable
   approaches; get approval for a material trade-off.
4. Save a short plan with exact files, checks and rollback/safety constraints.
5. Implement in coherent slices. For changed behavior, verify a failing
   regression check before the fix when practical.
6. Run fresh verification against acceptance criteria.
7. If a ready diff has a concrete cross-service/contract/migration/security or
   repeated-fix risk, offer one independent defect-first review with its cost
   and wait for approval. Do not run it as a ritual. Give an approved reviewer
   only the original request and diff; fix confirmed findings.

Budget: at most one explore agent and one final reviewer. Reuse prior evidence;
do not rescan skills, docs, repositories or git state without a reason.
