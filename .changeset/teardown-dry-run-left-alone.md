---
"ct-catalog-migration-pipeline": patch
---

`teardown` dry run with `--include-created-tax-categories` or `--include-created-prerequisites` no longer lists a key it would delete under "Left alone on purpose". The list was filtered by what had been deleted, which is nothing on a dry run, so the same tax category, store, channel or customer group appeared as "would be deleted" and as "left alone". It is now filtered by what the delete would take, so the dry run and the run that follows it print the same list. `--execute` output is unchanged.
