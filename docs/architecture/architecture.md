# Architecture

One self-hosting Owner directs independent Organizations. Each Research Goal gets one Organization. The Control Plane enforces approval and isolation across every entrypoint. See the [glossary](../../GLOSSARY.md) and [technology choices](../adr/0004-paperclip-aligned-stack.md).

| Module | Responsibility |
| --- | --- |
| [Surface](surface.md) | Presents research activity and collects Owner decisions and messages. |
| [Control Plane](control-plane.md) | Owns the Research Record, validates commands and admits Runs. |
| [Agent Runtime](agent-runtime.md) | Adapts external Providers to the Run contract. |
| [Memory Port](memory.md) | Retrieves scoped entries from the Research Record. |
| [Research Harness](research-harness.md) | Supplies the instructions and research methodology for each Agent. |

```text
Surface <──> Control Plane <──> Agent Runtime
                    ^  |             ^
                    |  v             |
                    |  Memory Port   |
Research Harness ───┴────────────────┘
```

See [package boundaries and entry points](../packages.md) to locate a module in the workspace and check which imports are allowed.
