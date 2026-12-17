# plugpal-data

Public data files for the PlugPal app: offline road graphs per country, built from
[Overture Maps](https://overturemaps.org) (ODbL, © OpenStreetMap contributors).

- Files: release [`roads`](../../releases/tag/roads), `roads-<CC>.bin.gz` (the graph) and
  `roads-<CC>.json` (its description). The same files are on Cloudflare R2.
- Built by `.github/workflows/road-graphs.yml`, one job per country, when Overture publishes a new
  release (checked every Monday). Do not edit the release by hand.
- `scripts/` and `src/` are copies from the app repository (`packages/core`): update them together.
- Backup on the owner's PC: `scripts/backup-roads.ps1` copies every graph to `E:\plugpal-data-backup\roads`
  (only new or changed ones), from GitHub, else R2. Run it after a world run:
  `powershell -ExecutionPolicy Bypass -File E:\plugpal-data\scripts\backup-roads.ps1`
