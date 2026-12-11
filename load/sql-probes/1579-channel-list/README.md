```sh
node --test load/sql-probes/1579-channel-list/*.test.ts
```

```sh
candidate=$(git rev-parse origin/codex/1579-channel-description)
base=$(git merge-base "$candidate" origin/main)
runs_dir=$(mktemp -d)
node load/sql-probes/1579-channel-list/images.ts --smoke --base-sha "$base" --candidate-sha "$candidate" --runs-dir "$runs_dir" --fill-descriptions
node load/sql-probes/1579-channel-list/run.ts --smoke --base-sha "$base" --candidate-sha "$candidate" --runs-dir "$runs_dir" --fill-descriptions
```

```sh
candidate=$(git rev-parse origin/codex/1579-channel-description)
base=$(git merge-base "$candidate" origin/main)
harness=$(git rev-parse HEAD)
runs_dir="$HOME/dev/fukulow/runs"
perf_helper=${FUKULOW_PERF_HELPER:-$(command -v fukulow-perf-helper)}
node load/harness-core/boot-796.ts check --measurement-user "$(id -un)"
node load/sql-probes/1579-channel-list/images.ts --rehearsal --base-sha "$base" --candidate-sha "$candidate" --harness-sha "$harness" --runs-dir "$runs_dir" --fill-descriptions
node load/sql-probes/1579-channel-list/run.ts --rehearsal --base-sha "$base" --candidate-sha "$candidate" --harness-sha "$harness" --runs-dir "$runs_dir" --perf-helper "$perf_helper" --fill-descriptions
```

```sh
candidate=$(git rev-parse origin/codex/1579-channel-description)
base=$(git merge-base "$candidate" origin/main)
harness=$(git rev-parse HEAD)
runs_dir="$HOME/dev/fukulow/runs"
perf_helper=${FUKULOW_PERF_HELPER:-$(command -v fukulow-perf-helper)}
node load/harness-core/boot-796.ts check --measurement-user "$(id -un)"
node load/sql-probes/1579-channel-list/images.ts --formal --base-sha "$base" --candidate-sha "$candidate" --harness-sha "$harness" --runs-dir "$runs_dir" --fill-descriptions
node load/sql-probes/1579-channel-list/run.ts --formal --base-sha "$base" --candidate-sha "$candidate" --harness-sha "$harness" --runs-dir "$runs_dir" --perf-helper "$perf_helper" --fill-descriptions
```
