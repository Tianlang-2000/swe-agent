# Agent evaluation

Set up the provider and API key in `.env`, then run `npm run eval` for all five cases or `npm run eval -- boundary` for one case. Other case IDs: `empty`, `off-by-one`, `cross-file`, and `validation`.

Each run creates a fresh temporary directory for each case. The agent edits the fixture, then an independent Node assertion script checks the result. Results, including model, pass/fail, steps, token usage and elapsed time, are written to `eval-results/`. A failing assertion makes the command exit nonzero. These five small JavaScript cases are a starting baseline, not a measure of performance on real-world repositories. Calls use the configured provider and may incur API charges.

The agent can execute shell commands with the user's permissions. Temporary directories are not a security sandbox; only run trusted providers and tasks in an appropriate environment.
