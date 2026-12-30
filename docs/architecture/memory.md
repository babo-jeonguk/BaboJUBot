# Memory Port

## Features

Stores Organization and Agent entries and recalls them within the requesting identity.

## Relationships

- **Control Plane** receives the results of reads and writes scoped to the Run.

Exposes `write(scope, entry, source)` and `recall(scope, query)`. Organization/Agent scope and source derive strictly from Run identity and honor Control Plane `Explicit Sharing` records.

- Organization tools `write_memory` and `recall_memory` manage `Organization Memory` (shared within one Organization) and `Agent Memory` (private to the writing Agent).
- Organization/Agent scope and provenance (writing Agent, Run) derive strictly from the per-run token. Inputs accept no Organization selector, preventing cross-org or cross-agent leakage.
- The port recalls up to 50 most recent matches via case-insensitive literal substring matching (`%` and `_` match literally). Writing emits a content-free `memory.written` Event.
