# Vertex Engineering 3.1

Review a patch, run the same checks on two copies, then decide whether to replace the working files. Both the portable build and the full CLI support `verify` and `propose`. Use Node.js 22 or newer and the project's own test runner.

## Try the two-file example

From the extracted portable directory, run the following commands. The example needs npm and works without an API key, Git or a dependency install.

```sh
node vertex.mjs --version
cd examples/engineering
node ../../vertex.mjs verify --plan
node ../../vertex.mjs propose --from fix.json
node ../../vertex.mjs propose --from fix.json --check --yes
```

In a built Vertex source checkout use `node ../../dist/cli.js` from the same example directory. To create a portable directory from the checkout root, run `npm run build:engineering`. It creates `build/vertex-engineering-3.1.0` and refuses to overwrite an existing directory. To pick a different output parent, append `-- /path/to/output`.

The example incorrectly drops partial pages and overstates the last record number. **Before** should show a failing unit test. **After** should show a passing unit test and a separate acceptance check covering 404 combinations of totals and page sizes. Fixing only the first file still fails acceptance. The comparison leaves both originals alone.

To keep the fix in a disposable copy of the example, replace `REVIEW_ID` with the 24-character ID printed above. Approve the check and then the replacement.

```sh
node ../../vertex.mjs propose --from fix.json --apply REVIEW_ID
node ../../vertex.mjs verify
```

## Use it on a project

Run commands in your project root. The examples below use the installed `vertex` command. With the portable build, substitute `node /path/to/vertex.mjs`.

- `vertex verify --plan --full` lists the checks without running them. `vertex verify --full` executes the plan in your current workspace with your environment. Scripts may modify files.
- `vertex propose "Fix the last page" --file src/pages.js --file test/pages.test.js --json > review.json` requests edits from the configured coding model. Review the selected files for secrets. One approved request sends the task and their entire contents. The model has no tools during this request. Review the JSON privately because it contains source code.
- `vertex propose --from review.json` renders the diff locally. A hand-written proposal also works. Only the edits are imported. A previous status or claimed result cannot authorize a write.
- `vertex propose --from review.json --check` compares working files and proposed files. Add `--full` for the extended npm checks. Use the ID from that comparison and repeat the same `--full` setting for apply.
- `vertex propose --from review.json --apply REVIEW_ID` repeats the comparison before asking to replace files. The ID binds the project path, original and replacement text, permissions, command list and root manifest. A changed patch or manifest requires a fresh review. The Git index stays untouched.

For example, this local proposal replaces a unique expression in an existing file.

```json
{"edits":[{"path":"src/pages.js","find":"Math.floor(total / size)","replace":"Math.ceil(total / size)"}]}
```

The full interactive CLI also accepts `/attach src/pages.js` then `/propose Fix the last page`, or `/propose --from review.json`. Use `/verify ID` and then `/apply ID` with the displayed short ID. One proposal is retained in memory. Use `/propose --discard` to drop it. `/code --full <task>` uses the direct editing workflow and repeats the full plan after a repair.

## What a passing result means

Vertex looks for a root npm test script, Cargo manifest, Go module or pytest configuration in that order. For npm, `test:acceptance` runs separately after `test`. Full mode adds available `typecheck` and `lint` scripts before tests and `build` last. Each sequence stops on failure. The first failed check may already be failing in the original project. A green comparison means the proposed checks exited successfully. Inspect the diff and test coverage before applying.

Use `--json` for machine-readable results. `--details` sends up to 4,000 characters of failure output to stderr. Masking is best effort. Exit codes are 0 for the requested operation succeeding, 1 for errors, 2 for failed or unverified checks and 130 for interruption. Non-interactive execution declines prompts unless `--yes` is supplied. This approves **all** actions requested by that invocation, including model disclosure or replacement if requested. Use it only with trusted code.

## Boundaries

- `verify` and `--from` do not call a model. For model proposals, set `BRAIN_MODE=offline`, `LOCAL_MODEL` and a loopback `LOCAL_BASE_URL` for a local OpenAI-compatible server. Cloud proposals require `AI_MODEL` and `OPENAI_API_KEY`. An offline setting in the workspace, shell or global configuration takes priority.
- Check scripts run with your account permissions. **Temporary copies are not a sandbox.** Code can still use the network or absolute paths. Use a separate trusted environment when necessary. The default timeout per command is 60 seconds. Set `SHELL_TIMEOUT_MS` up to 300000 for longer builds.
- Comparison copies include current unstaged work and installed dependencies. They omit Git history, common build outputs, private state and known credential filenames. Checks use a restricted environment and separate home directories. Vertex does not install missing packages. Projects requiring credentials, Git metadata, workspace links or an in-project virtual environment may need other checks. Changes to copied project inputs during a check invalidate the comparison. Dependency and generated directories are excluded from that change detection.
- Allow room for two copies. Each input tree is limited to 50,000 entries, 512 MiB total and 32 MiB per file. Use regular files. Internal npm executable links are supported.
- Select 1–12 existing UTF-8 source files, up to 128 KiB each. Model input is limited to 128 KiB total. Supply 1–32 unique, non-overlapping replacements. Common test, fixture and configuration names are read-only. Name checks cannot establish what a file does.
- Apply rechecks the working files and replaces one file at a time. On a write error, Vertex attempts to restore unchanged replacements and reports any originals retained after a conflict. A crash can interrupt the sequence. Keep a backup or commit important work before applying.
