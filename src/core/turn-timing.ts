// A signal is unique to one turn and is already shared with its delegates.
// No prompts, URLs, tool arguments or provider credentials enter these counters.
const active = new WeakMap<AbortSignal, TurnTimer>();

export function timingFor(signal?: AbortSignal): TurnTimer | undefined {
    return signal && active.get(signal);
}

// Parallel operations overlap. Measure the union of the active intervals.
class WallTime {
    private started = 0;
    private elapsed = 0;
    private pending = 0;

    begin(now: number) {
        if (this.pending++ === 0) this.started = now;
    }

    end(now: number) {
        if (--this.pending === 0) this.elapsed += now - this.started;
    }

    read(now: number) {
        return Math.round(this.elapsed + (this.pending ? now - this.started : 0));
    }
}

export class TurnTimer {
    private readonly started: number;
    private stopped?: number;
    private requestAt?: number;
    private modelAt?: number;
    private firstTextAt?: number;
    private requests = 0;
    private tools = new WallTime();
    private retries = new WallTime();
    private approvals = new WallTime();
    private daemon?: boolean;
    private probeMs?: number;

    constructor(private readonly signal: AbortSignal, private readonly now = () => performance.now()) {
        this.started = now();
        active.set(signal, this);
    }

    probe(available: boolean) {
        if (this.stopped !== undefined) return;
        this.daemon = available;
        this.probeMs = Math.round(this.now() - this.started);
    }

    request() {
        if (this.stopped !== undefined) return;
        this.requests++;
        this.requestAt ??= this.now();
    }

    modelOutput() {
        if (this.stopped === undefined && this.requestAt !== undefined) this.modelAt ??= this.now();
    }

    get waitingForText() {
        return this.firstTextAt === undefined;
    }

    firstText() {
        if (this.stopped === undefined) this.firstTextAt ??= this.now();
    }

    begin(kind: 'tools' | 'retries' | 'approvals') {
        if (this.stopped !== undefined) return;
        const interval = this[kind];
        interval.begin(this.now());
        return () => {
            if (this.stopped === undefined) interval.end(this.now());
        };
    }

    finish() {
        if (this.stopped !== undefined) return;
        this.stopped = this.now();
        active.delete(this.signal);
    }

    snapshot() {
        const now = this.stopped ?? this.now();
        return {
            path: this.daemon ? 'daemon' : 'in-process',
            probeMs: this.probeMs,
            setupMs: this.requestAt === undefined ? undefined : Math.round(this.requestAt - this.started),
            firstModelMs: this.modelAt === undefined || this.requestAt === undefined
                ? undefined : Math.round(this.modelAt - this.requestAt),
            firstTextMs: this.firstTextAt === undefined ? undefined : Math.round(this.firstTextAt - this.started),
            totalMs: this.stopped === undefined ? undefined : Math.round(this.stopped - this.started),
            requests: this.requests,
            retryWaitMs: this.retries.read(now),
            toolMs: this.tools.read(now),
            approvalMs: this.approvals.read(now),
        };
    }
}

export function timingLines(timer: TurnTimer): string[] {
    const t = timer.snapshot();
    const lines: string[] = [];
    if (t.path === 'daemon') lines.push(`Daemon · Probe ${t.probeMs} ms`);
    else {
        const setup = [
            t.probeMs !== undefined && `Probe ${t.probeMs} ms`,
            t.setupMs !== undefined && `Setup ${t.setupMs} ms`,
            t.firstModelMs !== undefined && `First model output ${t.firstModelMs} ms`,
        ].filter(Boolean);
        if (setup.length) lines.push(setup.join(' · '));
        const work = [
            t.requests > 0 && `Requests ${t.requests}`,
            t.retryWaitMs > 0 && `Retry wait ${t.retryWaitMs} ms`,
            t.toolMs > 0 && `Tools ${t.toolMs} ms`,
            t.approvalMs > 0 && `Approval ${t.approvalMs} ms`,
        ].filter(Boolean);
        if (work.length) lines.push(work.join(' · '));
    }
    const total = [
        t.firstTextMs !== undefined && `First text ${t.firstTextMs} ms`,
        t.totalMs !== undefined && `Total ${t.totalMs} ms`,
    ].filter(Boolean);
    if (total.length) lines.push(total.join(' · '));
    return lines;
}
