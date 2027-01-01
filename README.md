# VERTEX

[![CLI checks](https://github.com/vimalspaceton618-afk/vertex/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/vimalspaceton618-afk/vertex/actions/workflows/ci.yml)
[![Windows desktop preview](https://github.com/vimalspaceton618-afk/vertex/actions/workflows/desktop-preview.yml/badge.svg?branch=main)](https://github.com/vimalspaceton618-afk/vertex/actions/workflows/desktop-preview.yml)
[![Node.js 22 or newer](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)](package.json)
[![Proprietary license](https://img.shields.io/badge/license-proprietary-555555)](LICENSE)

**Vertex brings defensive security and autonomous coding agents to the terminal.** Monitor a local sign-in log with Sentinel, resume an encrypted incident review with Horizon, or ask a coding agent to trace a bug, edit files and run checks. Follow the work as it streams, queue a follow-up or interrupt a task from the keyboard.

[Quick start](#quick-start) · [Update from main](#update-from-main) · [Terminal controls](#live-terminal) · [Commands](#commands) · [Incident review](#sentinel-and-horizon) · [Performance](#response-times) · [Windows desktop](#vertex-studio)

![Vertex terminal walkthrough with theme selection, attachments, browser research, a queued follow-up, and tool approval](docs/vertex-cli-demo.gif)

*Recorded with a local demo provider. Your terminal profile controls the background color.*

## New in 3.1.0

**Review a fix before it touches your working files.** Use `vertex propose` to see a multi-file diff, compare the same checks before and after, then apply by review ID. `vertex verify --plan --full` shows the checks without running them. [Try the two-file example](docs/engineering.md) with no model or API key.

## Quick start

You need **Node.js 22 or newer**, **npm**, and **Git**. Run these commands in a terminal on Windows, macOS, or Linux.

```sh
git clone https://github.com/vimalspaceton618-afk/vertex.git
cd vertex
npm ci
npm run check:build
npm start -- review --stat
```

`npm ci` builds the CLI. The last command shows the Git status and a summary of staged and unstaged changes without calling a model. A fresh clone should report a clean working tree.

- **Work on Vertex itself** — run `npm start` in this checkout. Use `npm start -- doctor` to check the installation.
- **Work on another project** — run `npm link` once in this checkout. Then open a terminal in the project you want to work on and follow [First run](#first-run). Keep the linked checkout in place.

<details>
<summary>Install a standalone copy of the CLI</summary>

From the built checkout, package the CLI and install the resulting archive. Use the filename printed by `npm pack` if your version differs.

```sh
npm pack
npm install --global ./vertex-cli-3.1.0.tgz
vertex --version
```

This installs a snapshot. Repeat these steps after updating the checkout. If your shell cannot find `vertex`, check `npm config get prefix` and make sure the global executable directory is on your `PATH`.

</details>

## First run

1. In the project you want Vertex to work on, run `vertex init`. It creates a private `.env` template and leaves an existing file untouched.
2. Choose a [model provider](#configuration) and edit the settings. Keep credentials out of Git.
3. Run `vertex doctor` to check the workspace and configuration, then `vertex` to start the terminal.
4. Choose a theme if prompted. Check the directory before granting Vertex permission to read and write its files.

When using `npm start` in the Vertex checkout, use `npm start -- init` and `npm start -- doctor` for the same setup steps.

Try a focused first task in a repository you trust.

```text
Trace one user action from its entry point to the code that handles it.
Name the files and the tests that cover it. Explain one missing test.
Wait for my approval before editing anything.
```

### Configuration

| Provider | Settings in `.env` |
| --- | --- |
| Cloud | Set `BRAIN_MODE=cloud`, `OPENAI_API_KEY`, and `AI_MODEL`. For a custom OpenAI-compatible service, set `OPENAI_BASE_URL` to its API base URL. |
| Local server | Start an OpenAI-compatible server. Set `BRAIN_MODE=local`, `LOCAL_MODEL`, and `LOCAL_BASE_URL`. The default URL is `http://127.0.0.1:11434/v1`. Set `LOCAL_API_KEY` if required. |
| Offline model routing | Set `BRAIN_MODE=offline`, `LOCAL_MODEL` and a loopback `LOCAL_BASE_URL`. Use `LOCAL_VISION_MODEL` for a separate vision model. |

Use the exact model ID your provider serves. Restart Vertex after changing settings.

> [!IMPORTANT]
> **Choose `offline` for local-only model requests.** In 3.1, an offline setting in the workspace, environment or saved config takes precedence over cloud routes. The general agent router still allows cloud fallback in `local` mode. Tools and project scripts retain network access. Enforce broader restrictions outside Vertex.

<details>
<summary>Why is Vertex still using my previous model?</summary>

Vertex loads workspace `.env` values for variables the shell has not already set. It then applies saved settings from `~/.vertexcli/config.json`. On Windows, look in `%USERPROFILE%\.vertexcli\config.json`. Vertex 3.1 creates an empty global configuration on first launch. Existing saved values still apply and may contain credentials from earlier versions. Review both files privately.

Check the saved model and endpoint, then look for a `BRAIN_ROUTING_MAP` or role-specific overrides such as `AI_MODEL_CODE`, `AI_MODEL_PLAN`, `LOCAL_MODEL_CODE`, and `LOCAL_MODEL_PLAN`. An explicit route can override the order outside offline mode. See [configuration loading](src/core/config.ts).

</details>

## Update from main

In an existing **Vertex source checkout** on `main`, run each command only after the previous one succeeds.

```sh
git status --short --branch
git pull --ff-only origin main
npm ci
npm run check:build
npm start
```

If Git reports unmerged paths or files it would overwrite, stop and inspect `git status`. Preserve your changes before retrying. You only need `main` for this workflow.

<details>
<summary>Git reports <code>deleted by us: .vertex/state.json</code></summary>

Run `npm run check:build`. If it confirms that the local session file is ignored and absent from `HEAD`, it will suggest the following command to keep the file on disk and remove only its conflicted index entry.

```sh
git reset HEAD -- .vertex/state.json
git status
```

Check the remaining status before pulling. This command leaves other staged files and untracked directories alone.

</details>

<details>
<summary>Why do <code>vertex</code> and <code>npm start</code> look different?</summary>

Run `vertex doctor` and `npm start -- doctor` in the checkout. Compare **CLI entry** and **Vertex build**. The release version can stay the same across many commits. The build label includes the revision at compile time when available and a fingerprint of the build inputs.

`npm start` checks the local build and recompiles stale or missing output. `npm run check:build` reports problems without rebuilding. To point the global command at this checkout, run `npm link` here. Windows and Linux installations have separate command paths.

</details>

## Live terminal

The activity line shows the current agent, running tools, retry countdown, or incoming reply. You can type the next prompt while the current one is streaming.

| Key | Action |
| --- | --- |
| `/` then a few letters | Filter commands. Use ↑ or ↓ to select and Tab to complete. |
| `?` | Show keyboard shortcuts. |
| Tab in a regular prompt | Add workspace files or images before sending. |
| Shift+Enter or Ctrl+J | Insert a line break in supported terminals. |
| Enter during a reply | Queue a follow-up. |
| Esc | Interrupt the running task. |
| Ctrl+O | Toggle details for the latest turn, including [timings](#response-times). |
| Ctrl+P | Play the mascot animation when the terminal has room. |

### Lagoon theme

Type `/theme` and choose **Lagoon** for coral accents. Set your terminal profile background to `#002B36` for dark teal. Use `/clear` to redraw the welcome screen after switching themes.

<details>
<summary>Launch with Lagoon from a source checkout</summary>

**Linux and macOS**

```sh
VERTEX_UI_THEME=lagoon npm start
```

**Windows Command Prompt**

```bat
set "VERTEX_UI_THEME=lagoon"
npm start
```

**Windows PowerShell**

```powershell
$env:VERTEX_UI_THEME = "lagoon"
npm start
```

`VERTEX_UI_THEME` takes precedence over the saved theme on launch. Set `VERTEX_UI_REDUCED_MOTION=1` for static indicators or `VERTEX_UI_ASCII=1` for plain glyphs. Set `VERTEX_UI_PET=1` to show the walking mascot during tasks or `0` to hide it. The mascot needs at least 50 columns and 18 rows.

</details>

## Commands

Run these **in your shell**. They work without a model key.

| Command | Result |
| --- | --- |
| `vertex --help` | Show CLI commands and flags. |
| `vertex doctor --json` | Inspect the environment and configuration. |
| `vertex review` | Show Git status and both staged and unstaged patches. |
| `vertex review --stat --json` | Return a file summary for scripts. Untracked paths appear in status. |
| `vertex save-markdown report.md --from draft.md` | Save a new Markdown file in an existing directory. Omit `--from` to read from a pipe. Existing files stay intact. |

Enter these **inside Vertex**. Type `/help` for the full list.

| Task | Commands |
| --- | --- |
| Add context | `/attach src/cli.tsx` adds a workspace path to the next prompt. Quote paths with spaces. `/detach` clears pending attachments. |
| Clarify a task | `/grill-me` asks the agent to interview you with up to three questions, one at a time. |
| Preview and apply changes | `/attach` source files and run `/propose <task>`, or use `/propose --from fix.json`. Review the diff, then run `/verify ID` and `/apply ID`. |
| Run project checks | `/verify --plan --full` lists checks. Remove `--plan` to execute them with approval. No model is required. |
| Fix and check code | `/code [--full] <task>` sends a task directly to the developer, runs project checks with approval and can retry a failed check after a focused repair. |
| Set a goal | `/goal <task>` asks the agent to work toward an objective within the configured execution limits. |
| Check the session | `/health`, `/doctor`, `/scope`, `/mode`. Use `/mode safe` to reduce autonomy for this process. |
| Search and read sources | `/search <query>`, `/open <url>`, `/summarize-url <url>`, `/screenshot-url <url>` |
| Check exported sign-ins | `/defend <file.jsonl>` runs a verified local rule pack. Use `/defend` to check installation status. |
| Correlate security events | `/defend --timeline <manifest.json>` matches sign-ins with MFA denials and endpoint alerts. |
| Monitor multiple feeds | `/defend --timeline --watch --persist <manifest.json>` saves encrypted incident history. |
| Review tracked incidents | `/defend --timeline --incidents 1 <manifest.json>` lists IDs. Use `--incident S6` for details or `--verify` to check the exports. |
| Monitor new sign-ins | `/defend --watch <file.jsonl>` follows a local export in the foreground. Press Esc to stop. |
| Monitor after closing the terminal | `/defend --background --hours 8 <file.jsonl>` starts a local worker after approval. Use `/defend --stop <file.jsonl>` to end it early. |
| Check monitor health and findings | `/defend --watch-status <file.jsonl>` shows the last check and counters. `/defend --alerts <file.jsonl>` shows the retained findings. |
| Resume a monitor | `/defend --watch --persist <file.jsonl>` saves encrypted progress. Repeat the command after restarting. |
| Investigate a sign-in report | `/horizon investigate <file.jsonl>` runs an analyst, an independent reviewer and a response planner with the configured model. |
| Resume an incident review | `/horizon status` shows the case for this workspace. See [Sentinel and Horizon](#sentinel-and-horizon). |
| Review incident notes | `/triage <redacted evidence>` sends the supplied text to the configured model with agent tools disabled and no previous conversation or workspace memory. |
| Work with local skills | `/skills` lists skills. `/skills show <name>` displays the Markdown. |
| Repeat a command | `/schedule <seconds> <command>` repeats a command at that interval while the process runs. |
| Manage the session | `/theme`, `/clear`, `/exit` |

### Common workflows

<details>
<summary>Fix a bug and review the result</summary>

Start Vertex in the project root. Optionally attach the failing test and implementation with `/attach`, then enter a task.

```text
/code Trace the failing test, make the smallest source fix and preserve existing tests and unrelated edits.
```

Vertex selects a check before editing. It looks for a root npm test script, Cargo project, Go module or pytest configuration, in that order. For npm, an existing `test:acceptance` script runs separately after `npm test` succeeds. With `/code --full`, available npm typecheck and lint scripts run before tests and the build runs last. Approve each command only in a trusted workspace. Tests run locally with your environment.

After a failed check, Vertex can request one repair and rerun the full sequence. Repairs can only rewrite eligible source files already edited in this task. The coding model may receive up to 4,000 characters of failure output. Secret masking is best effort. Set `VERTEX_REPAIR_LIMIT=0` before launch to disable repairs or `2` for a second attempt.

**Passed** means the recorded commands exited successfully. A weak test can still miss a wrong answer. **Failed** means a check failed without a successful repair. **Unverified** means Vertex could not confirm a result, for example after a declined approval, a changed test manifest or edits made only through the shell. Edits remain in the working tree even after failure. Run `vertex review --stat` and `vertex review` to inspect them.

For automation, `vertex --run "/code <task>" --json` reports commands, exit codes, timings and repairs in `verification`. Failed, cancelled or unverified checks set exit code 2. Headless mode declines approval requests by default. `--yes` approves **all** requests, including the initial developer tools. Use it only in an isolated, trusted environment. See the [replay results and limitations](docs/agent-validation-plan.md#verified-coding-replay).

</details>

<details>
<summary>Research a dependency before changing it</summary>

```text
Find the installed version of Ink in the Vertex checkout.
Compare its API with the current official migration guide.
Cite the pages you read and list affected files. Leave the code unchanged.
```

Replace Ink with a dependency from your project. Browser workflows use Puppeteer. If launch fails, set `PUPPETEER_EXECUTABLE_PATH` to a working Chrome, Chromium, or Edge executable. Check the cited pages before applying a migration.

</details>

<details>
<summary>Run a command in Docker</summary>

With a running Docker daemon and the default `alpine:latest` image available locally, enter `/safe-sandbox uname -a`. Review the proposed action before approving it. Container isolation applies to the sandboxed command. Other tools may operate directly on your machine.

</details>

### Scripts and automation

```sh
vertex --run "Explain how this project runs its tests"
vertex --run "Reply with OK" --json --timings
```

Plain `--run` streams text. With `--json`, the CLI writes one complete response to standard output. `--timings` writes a separate JSON record to standard error for agent turns. Built-in commands such as `--run /health` bypass the agent and produce no timing record. Agent prompts may consume provider quota.

> [!WARNING]
> Headless mode declines tool confirmations by default. `--yes` automatically approves them. Use it only with trusted input in a controlled workspace.

## Sentinel and Horizon

Run the local sign-in detector from a built checkout. On first use, Vertex asks before installing the bundled, data-only rule pack. No model key or network access is needed.

```sh
npm start -- defend examples/defense/auth.jsonl
```

The [sample log](examples/defense/auth.jsonl) contains five failed sign-ins followed by a success. Expect two signals, one marked urgent. The report cites evidence lines for human review and takes no containment actions.

To **build an incident timeline** from exported sign-ins, MFA challenges and endpoint alerts, try this local example.

```sh
npm start -- defend --timeline examples/defense/incident.json
```

Expect one urgent timeline with UTC timestamps, source line numbers and suggested checks. This command needs no model. For an optional model review in an existing Horizon case, run `/horizon investigate-timeline examples/defense/incident.json`. Review the [input format, coverage limits and synthetic replay](docs/sentinel-horizon.md#correlate-sign-ins-mfa-and-endpoint-events) before using your own exports.

To **monitor the three feeds together**, run the following commands from the same checkout. The sample is static. Approve the local worker only after checking the listed paths.

```sh
npm start -- defend --timeline --background --hours 1 examples/defense/incident.json
npm start -- defend --timeline --alerts examples/defense/incident.json
npm start -- defend --timeline --verify examples/defense/incident.json
npm start -- defend --timeline --stop examples/defense/incident.json
```

The watch tracks late evidence and changes in priority under a stable incident ID. The [timeline monitoring guide](docs/sentinel-horizon.md#watch-a-timeline) covers append-only limits, restart behavior and approval of a local response checklist. Any containment action remains with the authorized responder.

For **continuous sign-in monitoring**, use the following command. Sentinel reads the current file from the beginning and follows new, newline-terminated records until you press **Ctrl+C**. Inside Vertex use `/defend --watch examples/defense/auth.jsonl` and press **Esc** to stop. The sample is static. Choose an updating export to see new events.

```sh
npm start -- defend --watch examples/defense/auth.jsonl
```

For **restart recovery**, add `--persist`. On first use, approve local checkpoint storage. Repeating the same command restores the position, recent record IDs, counters and five-minute correlation window. Check the saved position after stopping with Ctrl+C.

```sh
npm start -- defend --watch --persist examples/defense/auth.jsonl
npm start -- defend --watch-status examples/defense/auth.jsonl
```

Sentinel correlates failures across accounts and sources, flags subsequent successes and suppresses duplicate IDs. With a reviewed historical export, `/defend --baseline history.jsonl events.jsonl` labels recurring patterns and puts new reviews first. Every urgent finding keeps its priority. The [monitoring guide](docs/sentinel-horizon.md#monitor-a-growing-log) covers rotation, possible replay after a crash and machine-readable output.

**Background monitoring** keeps working after Vertex closes. Run the first command and approve the duration. Check status and alerts from the same directory in a new terminal. The last command stops the worker early and retains progress.

```sh
npm start -- defend --background --hours 8 examples/defense/auth.jsonl
npm start -- defend --watch-status examples/defense/auth.jsonl
npm start -- defend --alerts examples/defense/auth.jsonl
npm start -- defend --stop examples/defense/auth.jsonl
```

The worker follows one local export with encrypted recovery. It makes no model calls or network requests. Each start needs approval. The default is 24 hours, with a maximum of 168. After a reboot or crash, start it again to resume. See [background controls and limits](docs/sentinel-horizon.md#run-a-background-monitor).

**Horizon** is a separate, tool-free case workspace. Enter these commands inside Vertex to analyze the derived findings with your configured model. Check the destination and request limit before approving.

```text
/horizon start Review the timeline and identify missing evidence.
/horizon budget 3
/horizon investigate examples/defense/auth.jsonl
/horizon status
```

The example sets the remaining allowance to three model requests. The analyst and reviewer each receive a separate copy of the derived findings. The response planner receives their assessments and recommends human verification and recovery steps. No account or device changes run automatically. For a single analysis, use `/horizon review examples/defense/auth.jsonl`. The [request budget](docs/sentinel-horizon.md#investigations-and-request-budgets) counts attempts, including retries. Provider costs vary.

To review saved monitor findings, use `/horizon investigate-watch examples/defense/auth.jsonl` in place of `/horizon investigate`. After completion, `/horizon verify-watch examples/defense/auth.jsonl` checks locally whether the saved findings and log position still match the reviewed snapshot.

Horizon encrypts each completed segment, narrows the context on overflow and pauses on quota errors. Use `/horizon resume` for an interrupted question or report. If status reports a legacy plaintext case, run `/horizon encrypt` once before continuing. Back up the matching local key separately. Losing the key makes the case unreadable. See the [permissions, storage limits and recovery guide](docs/sentinel-horizon.md#checkpoint-storage-and-migration).

## Response times

Press **Ctrl+O** to see setup time, first model output, request count, retry waits, tools, approvals, first visible text, and total time when available. A daemon-backed turn shows only timings the terminal can observe. Parallel tool intervals overlap, so adding the individual fields can overstate the total.

The [first-prompt benchmark](docs/first-prompt.md) compared 50 alternating pairs of launches on Linux with Node.js 24.24.0 and a local streaming test provider.

| Median time | Before (`da74ffd`) | After (`fb2897b`) |
| --- | ---: | ---: |
| Enter to first visible text | 104.8 ms | 71.6 ms |
| Launch to first visible text | 596.0 ms | 592.1 ms |

The median wait **after pressing Enter fell by 32%**. Some setup moved to the initial screen, so the full launch time changed little. The slowest replies varied across runs. These measurements exclude hosted model latency.

<details>
<summary>Run the benchmark without an API key</summary>

From a built source checkout, choose a scenario. Each command below runs 20 samples per scenario.

```sh
npm run bench:latency -- 20
npm run bench:latency -- 20 tui
npm run bench:latency -- 20 tui-idle
```

The first command covers startup, interactive replies, streaming, provider fallback, and parallel tools. `tui` measures the first interactive prompt. `tui-idle` adds a 250 ms pause before accepting workspace trust. See the [latency report](docs/response-latency.md) for the earlier measurements and retry policy.

</details>

## Architecture

The CLI runs on Node.js and TypeScript. The [React and Ink terminal](src/ui.tsx) and [headless CLI](src/cli.tsx) handle built-in commands directly. For agent tasks, the [agent manager](src/core/agent/AgentManager.ts) can delegate work to specialists.

| Specialist | Responsibility |
| --- | --- |
| [ExploreAgent](src/agents/ExploreAgent.ts) and [PlanAgent](src/agents/PlanAgent.ts) | Find relevant code and plan changes. |
| [DeveloperAgent](src/agents/DeveloperAgent.ts) | Implement changes in the workspace. |
| [QualityAgent](src/agents/QualityAgent.ts) | Run the selected project checks and record process results for `/code` and developer delegations. Non-code delegations may explicitly skip checks. |
| [BrowserAgent](src/agents/BrowserAgent.ts) | Search public sources, read pages, and collect references. |
| [SentinelAgent](src/agents/SentinelAgent.ts) | Review defensive incident evidence, including the tool-free `/triage` path. |

The [agent runtime](src/core/agent/BaseAgent.ts) streams replies and runs tool calls. Parallel tools can report progress as each finishes. The next model request receives their results in the original call order.

## Vertex Studio

The [Windows desktop preview](desktop/README.md) is a separate Electron app. Select a Git repository, choose which files to share, preview the source payload, then review proposed edits before applying them. Studio asks for approval before running a test command. The current patch workflow edits existing files.

For the unsigned Windows build, open the [desktop workflow](https://github.com/vimalspaceton618-afk/vertex/actions/workflows/desktop-preview.yml) and choose a successful `main` push with the `vertex-windows-preview` artifact. It contains the installer and the portable `Vertex-win-x64.zip`.

## Security and limitations

- Use a workspace you trust and only assess systems you have permission to review. Vertex can modify files and run subprocesses with your account permissions.
- Check the workspace root before starting. The global `WORKSPACE_ROOT` setting overrides the default directory for workspace file tools. The shell tool uses `SHELL_TIMEOUT_MS` for its default timeout of 60,000 ms.
- Review the selected model endpoint before sharing code, attachments, or incident records. Redact secrets. Keep credentials out of prompts, logs, and issue reports.
- Treat web pages, local skills, and model output as untrusted input. Inspect commands and diffs before approving them. Run untrusted code in a disposable environment.
- Report vulnerabilities privately using [SECURITY.md](SECURITY.md). Use [GitHub issues](https://github.com/vimalspaceton618-afk/vertex/issues) for ordinary bugs and feature requests.

## Development and tests

After `npm ci`, run the CLI and desktop regression suites from the repository root.

```sh
npm test
npm --prefix desktop test
```

`npm test` rebuilds the CLI. For browser integration tests, set `VERTEX_TEST_BROWSER=1` and make a compatible browser available. The [CI workflow](.github/workflows/ci.yml) also checks global installation on Linux, macOS, and Windows.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Include the problem, the change, and the checks you ran. For behavior changes, add a regression test.

## License

Vertex is proprietary software. See the [SpaceTon license](LICENSE) for evaluation and contribution permissions and restrictions on copying, redistribution, and commercial use.
