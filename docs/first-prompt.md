# Reading Vertex response times

Press **Ctrl+O** after an interactive reply. The last line compares the first public text with the total duration. The preceding lines help explain the gap. Open the details during the turn to see the latest available measurements. Press **Ctrl+O** again to close them.

For a headless agent request, use `vertex --run "Reply with OK" --json --timings`. This sends one prompt to your configured provider. The normal response remains on stdout. The timing object is written to stderr, where other command errors can also appear. The counters contain durations, request counts and the execution path. They exclude prompts, responses, credentials and provider addresses. Built-in commands such as `--run /health` bypass the agent and produce no timing record.

| Field | What it measures |
| --- | --- |
| `path` | Whether the UI used its own process or the local daemon. |
| `probeMs` | Time from submission through the daemon availability check, when attempted. |
| `setupMs` | Time from submission to starting the first model request. This includes the probe when present. |
| `firstModelMs` | Time from starting that request until the first filtered content or structured tool call. This includes SDK work, network delay, provider processing, retries and fallback. |
| `requests` | Agent chat attempts during the turn, including retries and delegated agent requests. |
| `retryWaitMs` | Wall time spent waiting to retry requests. |
| `toolMs` | Wall time with one or more active tools, including delegation and approval waits. |
| `approvalMs` | Wall time with one or more outstanding approval prompts. |
| `firstTextMs` | Time from submission to the first public text or code received by the UI or CLI. Routing messages are excluded. JSON output still waits for completion. |
| `totalMs` | Elapsed time from the start of the agent turn to completion or cancellation. Process launch, package installation and compilation occur outside the turn. |

**These durations overlap.** For example, two parallel tools that each wait the same 100 ms contribute about 100 ms of tool time. An approval during that interval is also counted in approval time. Adding the fields would overstate the total. Fields for events that never happened are omitted. When the daemon handles a turn, the terminal shows only the probe, first text and total it can observe locally.

A high setup time points to work before the first request. A high first model time with a low retry wait means most of the delay came after starting the request. The client cannot separate provider queueing from network time. If first model output arrives quickly and public text arrives late, check tool and approval time.

## First interactive prompt

Node initializes HTTP helpers and the date formatter on first use. Vertex prepares both while the initial theme or trust screen is visible. This step makes no network requests, reads no workspace data and starts no agent. The formatter is reused, with the date and time evaluated for every request.

Run these commands from a built checkout to compare immediate submission with a short pause at the trust prompt.

```sh
npm --silent run bench:latency -- 30 tui
npm --silent run bench:latency -- 30 tui-idle
```

Both modes run the real CLI and the Ink renderer in a simulated terminal. They use a local streaming provider with an 8 ms delay between the role and first text. The benchmark blocks any existing daemon. The idle mode adds 250 ms before accepting trust. It includes that pause in launch timings. The test observes terminal output, which excludes physical display refresh. Compare the same modes on the same machine. These figures describe client overhead and do not predict a hosted model's response time.

### Local comparison

The comparison used Linux and Node 24.24.0. Each pair launched the previous build (`da74ffd`, input fingerprint `373bc48b`) and the updated build (`961bc569`) with the same benchmark script. Launch order alternated between pairs. Each cell gives the median and 95th percentile in milliseconds, rounded to one decimal place. Lower is faster.

| Scenario | Measurement | Previous p50 / p95 | Updated p50 / p95 |
| --- | --- | ---: | ---: |
| Immediate, 30 pairs | Enter to first text | 97.4 / 117.0 | 68.2 / 148.8 |
| | First input echo | 10.3 / 14.4 | 11.9 / 16.4 |
| | Launch to first text | 574.3 / 685.1 | 580.7 / 925.9 |
| 250 ms pause, 30 pairs | Enter to first text | 94.7 / 135.1 | 68.7 / 84.3 |
| | First input echo | 9.3 / 23.8 | 10.5 / 18.6 |
| | Launch to first text | 814.4 / 999.8 | 781.3 / 943.2 |
| Immediate repeat, 50 pairs | Enter to first text | 104.8 / 139.6 | 71.6 / 109.6 |
| | First input echo | 10.6 / 21.2 | 12.2 / 16.7 |
| | Launch to first text | 596.0 / 840.4 | 592.1 / 731.2 |

The first immediate run had a slower 95th percentile after the change. A separate 50-pair run after a workspace restart measured a faster 95th percentile. These samples are too variable to claim a consistent improvement for the slowest prompts. The two runs are reported separately.

The repeat showed faster replies after Enter in 48 of 50 pairs. The median fell by 33 ms (32%). Some setup moved earlier. The median time to the welcome screen rose from 483 to 500 ms, and the first input appeared about 2 ms later. Across the full launch through the first reply, the updated build was faster in just 26 of 50 pairs. The main benefit is a shorter wait after submitting the first prompt, especially when the user spends time at the trust screen.
