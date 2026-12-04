# Pending items (for review, then implementation)

Status at 2026-12-04. Nothing here is started. Each item says what is missing and what would prove it.

## Backup and operations
- **Scheduled backup.** The task (`backup.ps1 -Schedule`) was never registered or run. Proof: register it, let it run once, check the evidence file.
- **Object store restore is manual.** Proven by hand (copy `objects\` into the volume, start the store); not part of the drill. An upload made during a backup can be missing from the copy.

## AI platform
- **Real hosted model.** Wiring is proven against a stand-in OpenAI-style server; no real model was tried (no key or internet here).
- **Agent, reconciler and event consumer** start healthy but have no test that makes them do real work.

## Change management
- **Fast Track scope.** It skips only the separate submit and screening review. The specification's 11 Fast Track steps were not available; the owner decides whether more should be skipped.

## Verification gaps
- **Real browser check** of the importer fixes (BOM child parts, revision defaults, part attributes) and of the Fast Track button.
- **PR #107, #108 and #111** had no CI checks (scripts or docs only); they were verified locally.

## Deferred by the owner
- AWS sandbox, Windows Server and Hyper-V proofs (this machine has Docker only).
- PLM extras.
- Phase 4 of docs/PLATFORM_COMPLETION_PLAN.md: agree the approach first.
