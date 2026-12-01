---
"ct-catalog-migration-pipeline": patch
---

The stages after `plan` read the plan through a `PlanReader` that walks one collection at a time, instead of taking the whole plan as one in-memory value: `audit`, `preflight`, `load`, `verify`, `teardown`, the batch planner and the `plan` summary. A `MigrationPlan` is still accepted anywhere and is wrapped on entry, so nothing a user runs changes, and no artefact differs by a byte. This is the first two of four steps that lift the ceiling of about 125k variants for an attribute-heavy catalog: the plan is still written to and read from one `plan.json`, and the load's request list is still held whole, so the ceiling stays until the storage behind the reader is replaced. The reader's collections are synchronous iterables, a deliberate difference from an async interface: reading a local file in chunks keeps memory bounded without making every stage and every caller asynchronous.
