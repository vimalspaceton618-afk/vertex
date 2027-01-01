# Sentinel and Horizon

Use **Sentinel** to check exported sign-in events on the current machine. Use **Horizon** to keep a defensive review going across requests and restarts. The two commands work independently. Neither one has a path to execute model-proposed commands, block a user, change a remote machine, or retaliate.

## Try the local detector

From a built Vertex checkout, run the following commands. The first shows the rule version, installation status, and expected SHA-256. The second analyzes [six synthetic records](../examples/defense/auth.jsonl).

```sh
npm start -- defend
npm start -- defend examples/defense/auth.jsonl
```

On first use, check the installation prompt. Type `yes` in the shell or select **Allow once** and press Enter in the interactive terminal. Denial leaves the rule pack uninstalled. Subsequent uses verify the installed bytes before analysis.

Expect **6 accepted records, 2 signals, 1 urgent**. Lines 1 and 5 mark repeated failures. Lines 1 and 6 link those failures to a successful sign-in. Inspect the original records, verify the session with the account owner, and check the identity provider's MFA evidence before deciding whether to contain it. Mistyped passwords and shared devices can also produce these patterns.

### Evidence format

Supply a workspace-relative UTF-8 `.jsonl` file with one JSON object per line. Convert exports into this format first. Raw Windows event databases are unsupported.

```json
{"timestamp":"2026-01-01T12:00:00Z","account":"demo-user","source":"demo-device","eventId":4625,"recordId":"demo-device-718"}
```

- Use an ISO timestamp with seconds, an explicit time zone and at most three fractional digits. Use consistent account and source identifiers. Each string must be nonempty and at most 256 characters.
- Supply numeric `eventId` 4624 or 4625, or `outcome` equal to `success` or `failure`. Inconsistent fields are skipped. Check the skipped count before drawing conclusions.
- Optional `recordId` must be a nonempty string of up to 256 characters, unique across the stream. Prefix device-local IDs with a stable device identifier. Sentinel remembers the last 100,000 accepted IDs and counts repeats as `duplicate`, including across file rotations. It counts every valid record without an ID.
- The analyzer sorts by time within a read, breaking ties by original line number. The one-time commands `defend`, `horizon review` and `horizon investigate` read the whole file, up to 8 MiB and 100,000 lines. Each record can contain up to 16,384 characters. Use an ordinary workspace file without symbolic or hard links. Hidden paths are excluded.

| Signal | Rule in the inclusive five-minute window |
| --- | --- |
| Repeated failures | Five failures for one account and source. A success resets that pair. |
| Multiple accounts | One source has failures for at least five distinct accounts. |
| Multiple sources | At least five distinct sources have failures for one account. A success for the account resets this count. |
| Success after failures | A success for the same account and source follows at least five failures. Prioritize review. |
| Success after multiple sources | A success follows failures for the account from five or more sources. Prioritize review. If both success rules match, Sentinel reports the same-source finding once. |

These thresholds are starting values for this rule pack. They need validation against local traffic. Each report shows at most 50 findings with urgent signals first, the omitted count and source line references. It excludes the raw records, accounts, sources and record IDs. No finding establishes compromise or certifies that a system is clean.

### Correlate sign-ins, MFA and endpoint events

Use this one-time command with static, authorized exports. For growing exports, see [Watch a timeline](#watch-a-timeline). It reads only the selected manifest and logs, runs locally without an installation or model call, and makes no changes to accounts or devices.

```sh
npm start -- defend --timeline examples/defense/incident.json
npm --silent start -- defend --timeline examples/defense/incident.json --json
```

In the terminal UI, run `/defend --timeline examples/defense/incident.json`. The [example](../examples/defense/incident.json) produces **one urgent timeline**. Five failures precede the MFA denial at 12:02:10 UTC, the successful sign-in at 12:02:30 and the endpoint alert at 12:03:10. Check each cited line against its original export. These records are synthetic.

For your own case, create a JSON manifest with `version`, `signin` and either or both of `mfa` and `endpoint`. Paths are relative to the directory where you start Vertex. Use distinct files and keep the exports in a private workspace.

```json
{
  "version": 1,
  "signin": "exports/signins.jsonl",
  "mfa": "exports/challenges.jsonl",
  "endpoint": "exports/devices.jsonl"
}
```

Use a single identity domain per manifest. Normalize each export to one UTF-8 JSON object per line with `timestamp`, `account`, `source` and the fields below. Use synchronized clocks and a stable device identifier in `source`. A shared public IP may combine unrelated sessions.

| Feed | Values accepted | Example |
| --- | --- | --- |
| `signin` | `outcome` of `success` or `failure`, or numeric `eventId` of 4624 or 4625 | [Sign-ins](../examples/defense/auth.jsonl) |
| `mfa` | `outcome` of `denied` or `approved` | [MFA challenges](../examples/defense/mfa.jsonl) |
| `endpoint` | `outcome` of `alert` or `normal` | [Endpoint observations](../examples/defense/endpoint.jsonl) |

- The join uses exact, case-sensitive `account` and `source` values. Optional `tenant` and `session` strings must also match, including absence. Use a common session ID across all feeds when possible. Each identifier is a nonblank string of at most 256 characters.
- Optional `recordId` values are unique within a feed. Repeating the same ID with the same normalized evidence counts once. Conflicting times, identities or outcomes for an ID stop the analysis. Rows without IDs count individually.
- Use the timestamp and workspace restrictions in [Evidence format](#evidence-format). The manifest is limited to 8 KiB. Each export is limited to 8 MiB, with a combined limit of 16 MiB and 100,000 lines. The sign-in feed needs a valid row. An empty secondary feed is allowed. Check feed counts for incomplete coverage. An entirely malformed feed stops analysis.
- Timeline analysis runs separately from `--baseline` and the single-file sign-in detector. Run `/defend <signins.jsonl>` separately for sign-in patterns that have no corroborating evidence.

#### How to read the timeline

Each successful sign-in can produce one timeline. Sentinel looks back **five minutes** for MFA denials and ahead **ten minutes** for endpoint alerts. Both boundaries count. A denial or an alert is enough to create a timeline. Each denial goes to the next matching success, and each alert goes to the latest matching success. When timestamps tie, MFA comes first, then sign-ins, then endpoint events. Within each feed, line order breaks ties.

An endpoint alert always makes a matching timeline urgent. A denial followed by a strictly later approval before or at the sign-in can move the timeline to **review** only when a session ID matches, no endpoint alert is linked and no rows were skipped. Verify that retry with the owner. An approval alone cannot establish intent.

The output shows up to 20 timelines, urgent first and newest sign-in first within each priority. It keeps totals, an omitted count, the first and last lines for repeated failures, denials and alerts, and the last associated MFA approval. Review the separate counts and up to three recent unmatched examples per secondary feed, even when the timeline count is zero. Preserve the source files. Line numbers only refer to the exports you analyzed.

To request a three-role review in an existing Horizon case, use `/horizon investigate-timeline examples/defense/incident.json`. The approval covers the case goal, UTC timestamps, event types, line numbers, counts, recommendations and role assessments. The generated report excludes raw rows, paths, identifiers and free text from the logs. Timing and the user-written goal can still be sensitive. A resumed investigation uses the frozen report. Start another review to include later changes.

#### Synthetic priority replay

After building, run `node scripts/bench-timeline.mjs`. The replay labels eight scenarios as urgent and eight as routine. It tests the same scenarios three ways and prints each mismatch. It also measures a separate 100,000-row batch including local reads, parsing, sorting, correlation and report generation.

| Escalation rule | Urgent cases escalated | Routine cases escalated | Urgent cases missed |
| --- | ---: | ---: | ---: |
| Existing sign-in detector, urgent findings | 2 of 8 | 1 of 8 | 6 of 8 |
| Escalate every correlated timeline | 6 of 8 | 3 of 8 | 2 of 8 |
| Escalate urgent timelines | 5 of 8 | 1 of 8 | 3 of 8 |

One missed urgent case resembled a legitimate retry and remained visible for review. Another had only sign-in evidence. The third had an unmatched endpoint alert. One benign endpoint alert was escalated. The scenarios deliberately include identical records with different labels. These results illustrate the tradeoff in this fixture set. Measure performance on reviewed local data before using priority for operational decisions.

### Watch a timeline

Use the [same manifest and normalized feeds](#correlate-sign-ins-mfa-and-endpoint-events) for continuous local monitoring. Start with an existing file for each selected feed. They can be empty. Append newline-terminated records and keep earlier bytes unchanged. The sample files are static.

```sh
npm start -- defend --timeline --watch examples/defense/incident.json
```

Stop the foreground watch with **Ctrl+C** or **Esc** in Vertex. Add `--persist` after `--watch` to save encrypted history and resume it on another run. A foreground watch without that option keeps its state in memory.

For a background run, use the following sequence. In the Vertex UI replace `npm start -- defend` with `/defend`. The sample produces one urgent incident with ID `S6`.

```sh
npm start -- defend --timeline --background --hours 1 examples/defense/incident.json
npm start -- defend --timeline --watch-status examples/defense/incident.json
npm start -- defend --timeline --alerts examples/defense/incident.json
npm start -- defend --timeline --incidents 1 examples/defense/incident.json
npm start -- defend --timeline --incident S6 examples/defense/incident.json
npm start -- defend --timeline --verify examples/defense/incident.json
npm start -- defend --timeline --stop examples/defense/incident.json
```

Each persistent run shows the feed paths for approval. Background runs always persist and use the existing [worker controls and deadlines](#run-a-background-monitor). The default is 24 hours with a maximum of 168. The worker uses no model or network and installs no boot service. Restart it explicitly after a reboot. Stop the writer before using `--timeline --forget-watch` with the manifest to remove local history, the latest plan receipt and their keys. Original exports are preserved.

#### Review changing evidence

- **Incident IDs** use the sign-in line number within this manifest. `S6` means line 6 of the sign-in feed. A late event can open, update, escalate or downgrade a timeline. An `unlinked` entry means the evidence ceased to match that sign-in, for example after an earlier sign-in arrived late. Check the reassigned records before closing a case.
- **Saved reports** include the latest 50 changes and up to 20 current findings. Use `--incidents 1`, then subsequent page numbers, to list all current IDs in groups of 50. Compare revision numbers across pages. The order can change when events arrive. `--incident S6` reads the cited records again for that incident, including findings outside the 20 shown.
- **Verification** recomputes SHA-256 over the entire manifest and every export. It checks the bytes against the encrypted checkpoint, including partial lines. A match says nothing about the truth of the original records. The CLI returns 0 for a match, 2 for changed or incomplete evidence and 1 for an error such as a missing file. A normal append can cause a brief mismatch until the watch catches up. Check `--watch-status` and retry before investigating an unexpected change.
- **Human approval** starts with `/defend --timeline --plan S6 examples/defense/incident.json`. Inspect the evidence and proposed checklist. Approval replaces the most recent encrypted plan receipt for this manifest. Vertex checks the evidence again after the prompt. Changed, unfinished or skipped records prevent approval. `--verify` marks a previous receipt stale after a revision changes. No account, device or network action runs. An authorized responder must independently verify scope and decide whether to act.
- **Machine-readable output** uses `--json`. Foreground output contains one object per line. The event is `snapshot`, `restored`, `waiting`, `resumed` or `stopped`. Saved history contains times, counts, line references, incident IDs and fingerprints. Raw log rows, identifiers from the logs and free text are excluded. Keep the encrypted state and separate keys private.

#### Coverage and recovery limits

A watch checks metadata roughly every second and rereads all bytes at least every 30 seconds while idle. Changes trigger a fresh read and event-time correlation across the bounded exports. A continuously changing feed may delay capture until a stable read is possible. A final partial line waits for its newline. Check skipped rows and unmatched alerts even when no timeline appears.

The watcher pins the manifest and verifies the previous byte prefix of each export before accepting an append. It waits for a temporarily missing feed. A changed manifest, rewritten prefix, truncated file, conflicting record ID or exceeded size limit stops the run and leaves the last saved report intact. Preserve the files and investigate the change. To rotate exports, create a separate manifest path and start a new watch. Each set has the same 8 MiB per export, 16 MiB total and 100,000-line limits as the one-time command. History does not carry across manifests.

To measure the cost, build Vertex and run `node scripts/bench-timeline-watch.mjs`. It creates 99,999 synthetic rows, checks that 40,000 incidents survive encrypted restore, then appends the 100,000th event and verifies that exactly one existing incident changed. Each timing covers local analysis and checkpoint handling. Fixture generation and the polling interval are excluded.

### Compare with reviewed history

For a one-time analysis, choose an earlier export from the same identity domain that a human has reviewed. Both files use the format above. Example commands in Vertex follow.

```text
/defend --baseline "reviewed history.jsonl" events.jsonl
/horizon investigate --baseline "reviewed history.jsonl" events.jsonl
```

The entire baseline must predate the current log. Sentinel rejects a baseline with malformed records, no valid records or urgent signals. A review pattern counts as recurring if it appeared at least twice, at least 24 hours apart, and the last match was within 30 days of the current signal. Repeated failures match on account and source. Multiple-account findings match on source and multiple-source findings match on account.

The report orders urgent findings first, then new reviews, then recurring reviews. `recurringReview` counts all matches, including any beyond the display limit. A familiar pattern can still be malicious. The comparison changes review order only. It leaves alert counts and urgency intact. History stays in memory for this analysis and never trains the live monitor.

### Monitor a growing log

Select an existing JSONL export inside the workspace. This command runs in the foreground and needs no model or network access.

```sh
npm start -- defend --watch examples/defense/auth.jsonl
```

The sample prints an initial report and then waits. Point the command at a growing export to monitor new activity. Stop with **Ctrl+C** in a shell or **Esc** after `/defend --watch events.jsonl` in Vertex. The terminal keeps session totals and an urgent evidence reference visible across routine batches. For automation, install the rules interactively first, then run `vertex defend --watch events.jsonl --json`. Standard output contains one JSON object per line. Check the `event` field for `watching`, `batch`, `waiting`, `resumed`, `rotation` and `stopped`. A batch has its own counts, a file generation and cumulative `totals`. The command waits for output writes to finish before reading more input.

**Coverage limits**

- By default each start reads from byte zero. Sentinel processes up to 96 KiB per read and checks for more data roughly once a second when idle. Terminate each record with a newline. A partial record waits for completion. Invalid UTF-8, malformed records and lines over 65,536 bytes count as skipped. Empty lines are ignored.
- Feed records in time order. A record older than the last accepted timestamp of a preceding batch counts as `late` and stays out of correlation. The detector stops with an error above 100,000 failures in a five-minute window. Investigate gaps and preserve the original log.
- Sentinel follows the same path after replacement and waits if it temporarily disappears. A change of file identity, shrinking file or change to the last 256 bytes already read begins a new generation. The correlation window continues across generations. An unfinished line is discarded on rotation with a notice. For cross-file evidence, match `firstGeneration` and `firstLine` to the earlier file and `generation` and `line` to the later one.
- Fast rotations can lose unread events. Rewriting a file with an identical checked tail can go unnoticed. Keep an independent log archive and reconcile gaps against it. Monitoring never forwards batches to Horizon or changes user accounts.

### Resume monitoring after a restart

Run `npm start -- defend --watch --persist examples/defense/auth.jsonl` from the checkout. In Vertex, use `/defend --watch --persist examples/defense/auth.jsonl`. On first use, approve encrypted storage and, if needed, installation of the local rules. Stop the monitor and rerun the same command in the same directory. An unchanged file produces a restored summary and waits. The process runs in the foreground until stopped. It does not install a service or launch itself at boot.

| Command in Vertex | Effect |
| --- | --- |
| `/defend --watch --persist events.jsonl` | Create or reopen the encrypted watch for that log. Only one writer can own it at a time. |
| `/defend --watch-status events.jsonl` | Read saved counters, file generation and byte offset. No model call. |
| `/defend --forget-watch events.jsonl` | After confirmation, remove the saved watch and its key. Keep the original log, Horizon case and installed rules. |

Each file has a separate checkpoint and key named with a `watch-` prefix in the [private storage directories](#checkpoint-storage-and-migration). The encrypted state holds position, tail hash, counters, recent salted ID hashes, up to 50 reported findings and the active correlation window, including success resets. Sentinel reads unfinished lines from the original file on restart. Treat the checkpoint as sensitive because event times and recurring identities can still reveal patterns.

Sentinel saves after output writes complete, whenever caught up, on a detected rotation, on a clean stop and every 64 reads during a backlog. A crash can replay output since the last save. When consuming JSON, use the `restored` event and cumulative `totals` to resume tracking progress. Keep the source log available. The file must exist when starting. An unreadable key or failed integrity check stops recovery. An ordinary `--watch` ignores any saved watch and starts from the beginning without changing it.

### Run a background monitor

Use this mode for an approved local JSONL export that grows while the terminal is closed. Try the first command with the bundled sample and wait for startup confirmation. Close Vertex and run the remaining commands as needed from the same directory.

```sh
npm start -- defend --background --hours 8 examples/defense/auth.jsonl
npm start -- defend --watch-status examples/defense/auth.jsonl
npm start -- defend --alerts examples/defense/auth.jsonl
npm start -- defend --stop examples/defense/auth.jsonl
```

Inside Vertex, replace `npm start -- defend` with `/defend`. The sample contains six records and stays unchanged. Expect two findings including one urgent signal. A previous persistent watch resumes at its saved position.

- **Scope and consent.** Each launch asks for approval to follow one file and store encrypted progress. The first installation of the local rules requires a separate approval. Neither `--yes`, piped input, `--run` nor daemon mode can grant these approvals. Only one persistent writer per workspace and log can run at once.
- **Lifetime.** The default is 24 hours. Specify a whole number from 1 through 168 with `--hours`. The worker can survive terminal closure. It installs no boot service, uses no model credits and has no network listener. A reboot, account logout policy or machine suspension can interrupt monitoring. After an interruption, rerun the start command and check for gaps.
- **Health.** The worker records a heartbeat approximately every five seconds. `--watch-status --json` reports `background.state`, the start time, last check and deadline when available. Times are in UTC. A private, unencrypted health file stores the process ID, random run identifier, state and times. It contains no log path, event content, account or device identifier.
- **Stopping.** Use `--stop` with the same log. Vertex requests a cooperative stop for that run and waits up to ten seconds for the final save and lock release. If the command times out, check status. A stop request for a previous run cannot terminate its replacement. Use `--forget-watch` after stopping to delete saved state and its key.

| Background state | What to do |
| --- | --- |
| `active` | Check the last heartbeat and accepted, duplicate, skipped and late counters. |
| `waiting` | Check the export path. The worker is waiting for a missing file to return. |
| `stale` | The heartbeat is over 15 seconds old or the process no longer owns its lock. Check for gaps before resuming. |
| `stopped` or `expired` | The worker stopped or reached its deadline. Start again to extend coverage. |
| `failed` | Check the source file, permissions, checkpoint and matching key. Try a foreground persistent watch for the error message. |
| `inactive` | No background run is recorded for this watch. A foreground monitor may still be running. |

**Retained evidence.** `--alerts` reads the latest committed checkpoint from either persistent mode. It keeps up to 50 reported findings, preferring newer batches and prioritizing urgent findings within each batch. The display puts retained urgent findings first. Check `omitted` for findings outside this list. Older checkpoints may have counters without retained findings. A quiet log never backfills past records. Keep the original exports and inspect file generations and line numbers. Alerts stay local until you explicitly approve a Horizon review.

### Reproduce the synthetic evaluation

Run `npm run build` and then `node scripts/bench-defense.mjs 250000`. The script creates a temporary home and generated export, runs the detector and removes its fixtures. On Linux with Node.js 24.24.0, three runs replayed 250,000 rows each at 49,109 to 61,661 rows per second, with a median of 59,536. Each accepted 237,500 records and suppressed 12,500 duplicates. This measures local reads, parsing and correlation. It excludes fixture generation, idle waits, terminal rendering and provider calls.

| Scenario outcome | Count |
| --- | ---: |
| Labeled incidents flagged | 3 |
| Benign scenarios left unflagged | 4 |
| Benign scenarios flagged | 2 |
| Labeled incidents missed | 1 |

The ten hand-labeled examples deliberately include ambiguous cases. Stale client credentials and ordinary use of a shared workstation raised false alarms. An incident with only a successful sign-in went undetected. These examples illustrate the limits of sign-in evidence. Validate on representative, independently labeled data before relying on these rules for operational decisions.

To measure the extra work for encrypted recovery, run `node scripts/bench-defense.mjs 250000 --persist`. It checks the saved offset and counters, appends a repeated ID and a new event, restores the watch and asserts that only the new event is accepted. The timer includes parsing, correlation, JSON output serialization and checkpoint writes. It excludes fixture generation, the restart check and terminal rendering.

### Installation boundary

Vertex installs one versioned, data-only rule pack at `~/.vertex-defense/sentinel-auth-v1.json`. The trusted CLI contains the reviewed bytes and digest. Installation writes a complete private file without overwriting an existing pack. A mismatch stops the operation. Inspect the file and verify the Vertex build before replacing any damaged installation.

The installer has no package-manager, shell, remote download, or administrator step. The digest detects changed rule bytes. You still need to trust the installed Vertex build. Neither `--yes`, piped input, scheduled prompts, nor the daemon grants permission. Once installed, `vertex defend events.jsonl --json` works without a model or an approval prompt.

## Continue an incident review

Use a trusted directory. Inside the Vertex terminal, try the following commands one at a time. In a shell, replace `/horizon` with `vertex horizon` and quote multiword arguments. Avoid sensitive command arguments because your shell may retain them.

```text
/horizon start Assess the sign-in timeline and identify missing evidence.
/horizon review examples/defense/auth.jsonl
/horizon ask Which observations need confirmation from the account owner?
/horizon status
/horizon show 1
```

| Action | What it does |
| --- | --- |
| `start <goal>` | Create one local case for the current working directory. No model request. |
| `review <log.jsonl>` | Run Sentinel locally and submit the derived report after a separate approval. Raw sign-in records stay local. |
| `investigate <log.jsonl>` | Run an evidence analysis, an independent review and a response plan using derived findings. |
| `investigate-timeline <manifest.json>` | Review a frozen multi-source timeline report after approval. |
| `investigate-watch <log.jsonl>` | Review the retained findings and aggregate counters in an encrypted checkpoint. This works with a stopped watch. |
| `verify-watch <log.jsonl>` | Compare the last completed watch review to the saved evidence and current log position locally. No provider request. |
| `budget <number>` | Set the remaining request allowance for this case after confirmation. Zero pauses new requests. |
| `ask <text>` | Send a submitted question or observation. Use redacted data only. |
| `file <path>` | Submit the **contents** of a reviewed `.txt`, `.md` or `.jsonl` document in segments. Choose `review` to share only derived signals. |
| `status` | Inspect state, completed segment count and pending position. |
| `resume` | Continue a pending question or report with fresh approval. For a pending file use `resume <same file>`. |
| `show [number]` | Read a saved response by segment number. Defaults to the last completed segment. |
| `encrypt` | Ask for confirmation before migrating an existing plaintext checkpoint in place. No provider call. |
| `forget` | Ask for confirmation before deleting the local checkpoint and its key. Leaves source files, backups and the installed rules in place. |

### Investigations and request budgets

Start a case, then use `/horizon investigate examples/defense/auth.jsonl`. For a comparison, add `--baseline history.jsonl` before the current file. The three roles run sequentially on the same configured provider and model. Their contexts are separate. The first two receive the goal and findings without prior case notes or one another's responses. The response planner also receives excerpts from both assessments. It identifies disagreements and proposes verification, containment, rollback and recovery steps for an authorized human. No account, host or network control runs from the model's output.

Horizon saves each completed role. A paused investigation resumes with `/horizon resume` using the saved report, even if the underlying log changes. A fresh investigation reads the current evidence. If the report exceeds the context budget, each role sees a subset ordered by priority with an omitted count. Review the original log before making an operational decision.

For a saved watch, start a case, check its remaining budget, then run the following commands in Vertex.

```text
/horizon investigate-watch examples/defense/auth.jsonl
/horizon verify-watch examples/defense/auth.jsonl
```

The first command asks before sending the goal, counters, retained findings and role assessments to the configured model. Raw log records, device identities, hashes and file paths stay out of the generated report. The second command works even with zero requests remaining. It checks the last completed watch review against the current checkpoint, file identity, size, final 256 bytes and any incomplete line. A changed snapshot or unfinished record returns exit code 2 in the CLI. Missing or unreadable evidence returns a command error. A match checks freshness only. Earlier edits with the same file length and tail can go unnoticed. Verify incident conclusions and original evidence independently.

The case begins with 256 requests by default. Older cases without a counter start with the same allowance on upgrade. Use `/horizon budget 3` to set exactly three **remaining** attempts. Setting an allowance requires approval and never starts work. Each attempt is reserved on disk before dispatch. A crash, failed request, quota error or context retry can consume an attempt. Declining a batch consumes none. The lower of the batch and remaining case limits applies. These are request counts. For a hard currency limit, configure billing controls with your provider.

### Before approving a request

Configure an explicit model using [Vertex provider settings](../README.md#configuration). Horizon uses a non-streaming Chat Completions endpoint. Check the displayed destination, model, amount of data and request limit. A request can consume credits. Each batch needs approval and can include the goal and previous case notes. Use a separate case for unrelated incidents.

- For `local` or `offline`, set `LOCAL_MODEL` and a loopback `LOCAL_BASE_URL`. Horizon has no cloud fallback. In `local` mode this restriction is specific to Horizon. In `offline` mode the main agent router also requires loopback.
- For `cloud`, set `AI_MODEL` and `OPENAI_API_KEY`. Custom remote endpoints must use HTTPS. Redirects are refused.
- If a routing map is set, Horizon requires a single matching `SentinelAgent` or wildcard route. Hybrid routing is unsupported. Restore the original endpoint and model to resume an existing case.
- A local service can forward information elsewhere. Check your service and network policy before working with company records.

### Compaction and recovery

The goal stays with each request. For ordinary questions, reviews and files, Horizon selects the latest brief and up to five relevant older notes using overlapping terms. The model sees the selected context and the next input segment. It cannot execute tools. Compaction is lossy. Use `show` to inspect earlier notes and check claims against the original records.

When a provider reports an oversized context, Horizon shrinks the window and retries only unfinished input if the request can be reduced. Each successful segment advances the checkpoint. Quota exhaustion, rate limiting, incomplete output, a provider error, or a tool request pauses the case. Check the provider account or wait for the rate limit to clear before resuming. There is no background polling or automatic spending after a pause.

If the process stops, relaunch Vertex in the same directory, check `status` and use `resume`. A pending file must match the digest of the normalized, masked input. A request interrupted after reaching the provider but before local commit may be billed again on resume. Exit code 2 signals a paused or declined Horizon analysis in the CLI.

| Limit | Value |
| --- | --- |
| `VERTEX_HORIZON_MAX_CALLS` | 16 requests per approval by default, configurable from 1 to 2,048. Context retries count. |
| `VERTEX_HORIZON_CASE_CALLS` | Set this in the shell before starting a new case. Default 256, range 0 to 8,192. Changing it later does not refill an existing case. |
| `VERTEX_HORIZON_WINDOW_CHARS` | 16,000 by default for new cases, configurable from 1,024 to 65,536. This is a character budget for evidence and recall. Token counts vary by model. |
| Case | Up to 2,048 segments and 16 MiB before encryption and Base64 encoding. Review notes before reaching capacity. |
| Input | 1,200 characters for the goal, 64,000 for an inline request, 16 MiB for a file. |
| Provider | Two-minute timeout per request and 768 requested output tokens. |

### Checkpoint storage and migration

New cases use AES-256-GCM. Each save gets a fresh random 12-byte nonce and a 16-byte authentication tag. The checkpoint is bound to its format and the hash of the resolved workspace path. Open it from the same directory. A missing key, failed authentication or mismatched workspace stops the operation.

- The checkpoint lives at `~/.vertex-defense/<workspace-hash>.json`. Its random 32-byte key lives in a separate file at `~/.vertex-horizon-keys/<workspace-hash>.key`. Vertex creates private directories and files with Unix modes 0700 and 0600. On Windows restrict access to both directories through your account permissions.
- Back up the matching key separately. Losing it makes the encrypted case unreadable. Anyone who can read both files can open the case. For stronger isolation use a dedicated OS account and protect the host and backups. The local key file offers no protection against a compromised account.
- Run `npm start -- horizon status` in an existing checkout. If it reports **legacy plaintext**, use `npm start -- horizon encrypt` and confirm once. This preserves pending work and notes. Check status again before resuming. You can also decline and leave the case unchanged or use `forget`. Earlier plaintext backups remain sensitive.

Stored data includes the goal, pending inline text, document digests, offsets, short evidence excerpts and model notes. Common secret patterns are masked on a best-effort basis. Redact before use. Vertex does not capture raw keystrokes, drafts or unrelated chat for Horizon. Clearing the terminal does not delete a case or provider records.

## Engineering references

- [Node.js detached processes](https://nodejs.org/api/child_process.html#optionsdetached) and [IPC disconnection](https://nodejs.org/api/process.html#processdisconnect) inform the background worker lifecycle.
- [NIST SP 800-137](https://csrc.nist.gov/pubs/sp/800/137/final) provides background on continuous security monitoring. [Node.js file system documentation](https://nodejs.org/api/fs.html#inodes) explains platform and file replacement behavior.
- [OWASP cryptographic storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html) and [Node.js authenticated encryption](https://nodejs.org/api/crypto.html) informed the checkpoint design.
- [NIST SP 800-61 Rev. 3](https://csrc.nist.gov/pubs/sp/800/61/r3/final) informed the separation of detection, response decisions and recovery.
- [Microsoft audit logon events](https://learn.microsoft.com/en-us/windows/security/threat-protection/auditing/audit-logon) defines the Windows event IDs. The correlation thresholds are Vertex design choices.
- [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) and [excessive agency guidance](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) informed data minimization, restricted tools and explicit approvals.
- [OpenAI rate limits](https://developers.openai.com/api/docs/guides/rate-limits/) describes why a 429 may require a billing change. Other providers can return different error codes.
