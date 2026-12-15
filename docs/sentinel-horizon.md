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
{"timestamp":"2026-01-01T12:00:00Z","account":"demo-user","source":"demo-device","eventId":4625}
```

- Use an ISO timestamp with seconds, an explicit time zone and at most three fractional digits. Use consistent account and source identifiers. Each string must be nonempty and at most 256 characters.
- Supply numeric `eventId` 4624 or 4625, or `outcome` equal to `success` or `failure`. Inconsistent fields are skipped. Check the skipped count before drawing conclusions.
- The analyzer sorts by time, breaking ties by original line number. It counts events as submitted. Deduplicate repeated exports first.
- The input limits are 8 MiB, 100,000 lines and 16,384 characters per record. Use an ordinary workspace file without symbolic or hard links. Hidden paths are excluded.

| Signal | Rule in the inclusive five-minute window |
| --- | --- |
| Repeated failures | Five failures for one account and source. A success resets that pair. |
| Multiple accounts | One source has failures for at least five distinct accounts. |
| Success after failures | A success for the same account and source follows at least five failures. Prioritize review. |

These thresholds are starting values for this rule pack. They need validation against local traffic. The report shows at most 50 findings with urgent signals first, the omitted count and source line references. It excludes the raw records, accounts and sources. No finding establishes compromise or certifies that a system is clean.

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
| `ask <text>` | Send a submitted question or observation. Use redacted data only. |
| `file <path>` | Submit the **contents** of a reviewed `.txt`, `.md` or `.jsonl` document in segments. Choose `review` to share only derived signals. |
| `status` | Inspect state, completed segment count and pending position. |
| `resume` | Continue a pending question or report with fresh approval. For a pending file use `resume <same file>`. |
| `show [number]` | Read a saved response by segment number. Defaults to the last completed segment. |
| `forget` | Ask for confirmation before deleting the local checkpoint. Leaves source files and the installed rules in place. |

### Before approving a request

Configure an explicit model using [Vertex provider settings](../README.md#configuration). Horizon uses a non-streaming Chat Completions endpoint. Check the displayed destination, model, amount of data and request limit. A request can consume credits. Each batch needs approval and can include the goal and previous case notes. Use a separate case for unrelated incidents.

- For `local` or `offline`, set `LOCAL_MODEL` and a loopback `LOCAL_BASE_URL`. Horizon has no cloud fallback. This restriction applies to Horizon only.
- For `cloud`, set `AI_MODEL` and `OPENAI_API_KEY`. Custom remote endpoints must use HTTPS. Redirects are refused.
- If a routing map is set, Horizon requires a single matching `SentinelAgent` or wildcard route. Hybrid routing is unsupported. Restore the original endpoint and model to resume an existing case.
- A local service can forward information elsewhere. Check your service and network policy before working with company records.

### Compaction and recovery

The goal stays with each request. Horizon selects the latest brief and up to five relevant older notes using overlapping terms. The model sees the selected context and the next input segment. It cannot execute tools. Compaction is lossy. Use `show` to inspect earlier notes and check claims against the original records.

When a provider reports an oversized context, Horizon shrinks the window and retries only unfinished input if the request can be reduced. Each successful segment advances the checkpoint. Quota exhaustion, rate limiting, incomplete output, a provider error, or a tool request pauses the case. Check the provider account or wait for the rate limit to clear before resuming. There is no background polling or automatic spending after a pause.

If the process stops, relaunch Vertex in the same directory, check `status` and use `resume`. A pending file must match the digest of the normalized, masked input. A request interrupted after reaching the provider but before local commit may be billed again on resume. Exit code 2 signals a paused or declined Horizon analysis in the CLI.

| Limit | Value |
| --- | --- |
| `VERTEX_HORIZON_MAX_CALLS` | 16 requests per approval by default, configurable from 1 to 2,048. Context retries count. |
| `VERTEX_HORIZON_WINDOW_CHARS` | 16,000 by default for new cases, configurable from 1,024 to 65,536. This is a character budget for evidence and recall. Token counts vary by model. |
| Case | Up to 2,048 segments and a 16 MiB checkpoint. Review notes before reaching capacity. |
| Input | 1,200 characters for the goal, 64,000 for an inline request, 16 MiB for a file. |
| Provider | Two-minute timeout per request and 768 requested output tokens. |

**Privacy.** Checkpoints live under `~/.vertex-defense`, keyed by the resolved working directory. Files are plaintext with restricted Unix permissions. On Windows protect the directory with your account permissions. Stored data includes the goal, pending inline text, document digests, offsets, short evidence excerpts and model notes. Common secret patterns are masked on a best-effort basis. Redact before use. Vertex does not capture raw keystrokes, drafts or unrelated chat for Horizon. Clearing the terminal does not delete a case or provider records.

## Engineering references

- [NIST SP 800-61 Rev. 3](https://csrc.nist.gov/pubs/sp/800/61/r3/final) informed the separation of detection, response decisions and recovery.
- [Microsoft audit logon events](https://learn.microsoft.com/en-us/windows/security/threat-protection/auditing/audit-logon) defines the Windows event IDs. The correlation thresholds are Vertex design choices.
- [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html) and [excessive agency guidance](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) informed data minimization, restricted tools and explicit approvals.
- [OpenAI rate limits](https://developers.openai.com/api/docs/guides/rate-limits/) describes why a 429 may require a billing change. Other providers can return different error codes.
