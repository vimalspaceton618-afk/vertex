# Vertex response latency

## What changed

The CLI loads Ink when opening the terminal and defers Puppeteer and Docker until needed. Plain `--run` writes public output as it arrives and respects output backpressure. `--json` emits a single complete document. The terminal publishes the first public text immediately after a routing notice, then coalesces bursts of tokens. **Ctrl+O** shows the time from submission to the first public text received by the UI and the elapsed time for the turn. These include provider, tool and approval waits.

Parallel tool results appear in completion order. The model still receives them in the original call order after the whole batch finishes. A slow tool still determines when the model can start the next step.

## Reproduce

Run the following from a source checkout with Node.js 22 or newer.

```sh
npm ci
npm run check:build
npm --silent run bench:latency -- 20
```

The benchmark accepts 1 to 100 samples per scenario. It launches a new Node process for every scenario with a fresh temporary home and workspace, a fake key and loopback providers. The timer starts at child launch and excludes npm, compilation and the checkout verification wrapper. To reproduce the comparison, copy `scripts/bench-latency.mjs` into the same directory in a separate checkout of `fdfd1df`. After installing that checkout's dependencies, run `node scripts/bench-latency.mjs 20` there.

## Measurements

Linux, Node.js v24.24.0, 14 December 2026. The baseline was `fdfd1df` with source fingerprint `9a4006f6`. The optimized build had fingerprint `373bc48b`. Both runs used the same local server scenarios and dependency lockfile. All timings below are in milliseconds. Lower is faster. P50 and p95 are nearest-rank percentiles.

### Alternating builds

Twenty pairs were measured. Each pair ran one sample of each scenario on both builds. The order of the two builds reversed after each pair to reduce the effect of changes in host load.

| Measurement | Before p50 | After p50 | Before p95 | After p95 |
| --- | ---: | ---: | ---: | ---: |
| CLI version command to exit | 353.0 | 83.8 | 432.7 | 118.4 |
| Launch to workspace trust prompt | 656.5 | 429.5 | 794.5 | 498.7 |
| Launch to welcome, with immediate trust | 708.7 | 463.9 | 833.3 | 554.3 |
| Interactive Enter to first text | 109.1 | 105.4 | 128.5 | 152.6 |
| First text sent to terminal output | 35.4 | 9.6 | 42.4 | 11.3 |
| Headless launch to first provider request | 426.8 | 195.0 | 526.1 | 254.0 |
| Headless launch to first text | 632.7 | 208.2 | 732.0 | 262.0 |
| First text sent to headless output | 204.8 | 7.2 | 213.3 | 9.6 |
| Headless launch to complete reply | 632.7 | 400.6 | 732.0 | 457.7 |
| Initial request to fallback reply | 346.3 | 15.1 | 355.8 | 27.1 |
| Parallel dispatch to first tool result | 231.8 | 50.7 | 254.7 | 58.4 |
| Parallel dispatch to final reply | 231.8 | 231.1 | 254.7 | 246.6 |

The most consistent improvement was the delay between receiving text and publishing it. End-to-end interactive latency changed much less. Its p95 increased from 128.5 to 152.6 ms in the alternating run, so slower interactive turns remain an open performance issue. The first parallel result arrived sooner while the median time for the whole batch changed by less than 1 ms.

### Initial separate runs

The initial comparison ran 20 samples per scenario on the baseline followed by 20 on the optimized build. Local tests overlapped the end of the baseline run. Host scheduling affects these numbers, especially p95 with only 20 samples. Use the alternating runs above for the main comparison.

| Measurement | Before p50 | After p50 | Before p95 | After p95 |
| --- | ---: | ---: | ---: | ---: |
| CLI version command to exit | 369.8 | 81.3 | 651.6 | 97.3 |
| Launch to workspace trust prompt | 715.6 | 470.2 | 882.6 | 612.2 |
| Launch to welcome, with immediate trust | 759.1 | 504.5 | 937.6 | 647.4 |
| Interactive Enter to first text | 108.8 | 99.3 | 120.9 | 131.2 |
| First text sent to terminal output | 35.9 | 9.7 | 40.1 | 13.9 |
| Headless launch to first provider request | 439.6 | 199.8 | 573.8 | 346.6 |
| Headless launch to first text | 651.3 | 207.0 | 783.3 | 358.8 |
| First text sent to headless output | 204.7 | 7.7 | 227.4 | 12.4 |
| Headless launch to complete reply | 651.3 | 407.4 | 783.3 | 572.0 |
| Initial request to fallback reply | 346.2 | 16.1 | 359.0 | 22.0 |
| Parallel dispatch to first tool result | 229.8 | 52.8 | 254.6 | 92.0 |
| Parallel dispatch to final reply | 229.8 | 232.8 | 254.6 | 284.7 |

## Workloads and interpretation

- The terminal uses Ink in a simulated 100 × 30 terminal with the Lagoon theme. The driver accepts trust and submits a prompt. It disables calls to an existing daemon. The server sends an initial role event and waits 8 ms before the first text. The benchmark observes the text in the terminal output stream. Physical display refresh is outside this measurement.
- The headless and interactive fixtures wait 200 ms between the first public text and the final word. That delay makes buffering observable. Routing diagnostics never count as first text.
- The primary provider responds with HTTP 429 and a 160 ms retry delay. A configured backup responds immediately. The original client made three requests to the limited endpoint per sample. The new client made one. With a single pinned provider, Vertex respects its retry window.
- Two real ExploreAgent delegations receive simulated replies after 200 ms and 25 ms, with the slower call first. The benchmark checks both results and their original IDs in the follow-up request.
- These fixtures measure client overhead and scheduling. Internet latency, provider queues, prompt processing and model generation can dominate live performance. The results cannot predict a specific provider's response time.

## Retry and cancellation behavior

The agent loop owns retries for streamed chat requests. It tries the other configured routes without first exhausting SDK retries. Within a turn it honors each route's `retry-after-ms` or `Retry-After` window across tool rounds. Without server guidance the rate-limit backoff begins at 3 seconds and increases to at most 30 seconds. Transient transport and server failures allow up to three attempts and rate limits up to fifteen, bounded by the remaining agent time budget. A quota exhaustion code or explicit no-retry directive stops retries on that route. A stream error after content or a tool-call delta stops the turn to prevent replay.

The existing `AUTO_LOOP_MAX_DURATION_MS` budget now also bounds stalled provider requests and streams. The loopback daemon status check has a separate 500 ms timeout. A slow status check falls back to in-process execution before dispatch. Vertex never retries a submitted daemon task through that fallback.
