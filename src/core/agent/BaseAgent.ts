import OpenAI from 'openai';
import { offlineClientOptions, offlineMode, offlineProvider } from '../provider-policy.js';
import type { Tool } from '../../tools/Tool.js';
import { ToolRegistry } from '../../tools/registry.js';
import type { Message } from '../llm.js';
import { getPluginManager } from '../../plugins/index.js';
import { timingFor } from '../turn-timing.js';
import { promptClock } from './prompt-runtime.js';
import { providerRetry } from './provider-retry.js';
import { createPublicAnswer } from './public-answer.js';

function resolveModelForAgent(agentName: string): string {
    if (agentName === 'PlanAgent' || agentName === 'ExploreAgent') {
        return process.env.AI_MODEL_PLAN || process.env.AI_MODEL_FAST || process.env.AI_MODEL || 'gpt-4o';
    }
    if (agentName === 'DeveloperAgent') {
        return process.env.AI_MODEL_CODE || process.env.AI_MODEL || 'gpt-4o';
    }
    return process.env.AI_MODEL || process.env.AI_MODEL_FAST || 'gpt-4o';
}

type BrainCandidate = {
    provider: 'local' | 'cloud';
    model: string;
    apiKey: string;
    baseURL?: string;
};
type BrainProvider = 'local' | 'cloud';

function formatProviderFailure(candidate: BrainCandidate, error: any): string {
    const message = String(error?.message || 'unknown error');
    const isConnection =
        message.includes('ECONNREFUSED') ||
        message.toLowerCase().includes('connection error') ||
        message.toLowerCase().includes('fetch failed');
    const isRateLimit = error?.status === 429 || (error?.status == null && /\b429\b|rate limit/i.test(message));
    if (error?.code === 'insufficient_quota') return `[${candidate.provider}] Insufficient provider quota.`;
    if (candidate.provider === 'local' && isConnection) {
        return `[local] Connection error at ${candidate.baseURL}. Start local server (e.g., Ollama: "ollama serve") and ensure model "${candidate.model}" is available.`;
    }
    if (candidate.provider === 'cloud' && isRateLimit) {
        return `[cloud] Rate limit exceeded for model "${candidate.model}".`;
    }
    return `[${candidate.provider}] ${message}`;
}

const clientCache = new Map<string, OpenAI>();
function getClientFor(baseURL: string | undefined, apiKey: string, offline: boolean): OpenAI {
    const cacheKey = JSON.stringify([baseURL, apiKey, offline]);
    const existing = clientCache.get(cacheKey);
    if (existing) return existing;
    const client = new OpenAI({
        apiKey: apiKey || 'dummy-key',
        baseURL,
        ...(offline && offlineClientOptions),
        // Vertex owns fallback, retry timing and cancellation for this request.
        maxRetries: 0
    });
    clientCache.set(cacheKey, client);
    return client;
}

function resolveLocalModelForAgent(agentName: string): string {
    if (agentName === 'PlanAgent' || agentName === 'ExploreAgent') {
        return process.env.LOCAL_MODEL_PLAN || process.env.LOCAL_MODEL_FAST || process.env.LOCAL_MODEL || resolveModelForAgent(agentName);
    }
    if (agentName === 'DeveloperAgent') {
        return process.env.LOCAL_MODEL_CODE || process.env.LOCAL_MODEL || resolveModelForAgent(agentName);
    }
    return process.env.LOCAL_MODEL || process.env.LOCAL_MODEL_FAST || resolveModelForAgent(agentName);
}

function getBrainCandidates(agentName: string): BrainCandidate[] {
    const mode = (process.env.BRAIN_MODE || 'cloud').trim().toLowerCase();
    if (offlineMode(mode)) return [offlineProvider(agentName)];
    if (!['cloud', 'local', 'hybrid'].includes(mode))
        throw new Error('Unknown BRAIN_MODE. Choose cloud, local, hybrid or offline.');
    const cloud: BrainCandidate = {
        provider: 'cloud',
        model: resolveModelForAgent(agentName),
        apiKey: process.env.OPENAI_API_KEY || 'dummy-key',
        baseURL: process.env.OPENAI_BASE_URL
    };
    const local: BrainCandidate = {
        provider: 'local',
        model: resolveLocalModelForAgent(agentName),
        apiKey: process.env.LOCAL_API_KEY || 'local-key',
        baseURL: process.env.LOCAL_BASE_URL || 'http://127.0.0.1:11434/v1'
    };
    const providerMap: Record<BrainProvider, BrainCandidate> = { local, cloud };
    const rawRoutingMap = process.env.BRAIN_ROUTING_MAP?.trim();
    if (rawRoutingMap) {
        try {
            const parsed = JSON.parse(rawRoutingMap) as Record<string, BrainProvider[]>;
            const route = parsed[agentName] || parsed['*'];
            if (Array.isArray(route) && route.length > 0) {
                const normalized = route.filter((x) => x === 'local' || x === 'cloud');
                if (normalized.length > 0) {
                    const deduped = Array.from(new Set(normalized));
                    return deduped.map((provider) => providerMap[provider]);
                }
            }
        } catch {
            // Ignore malformed routing map and fall back to mode defaults
        }
    }
    if (mode === 'local') return [local, cloud];
    if (mode === 'hybrid') {
        if (agentName === 'PlanAgent' || agentName === 'ExploreAgent') {
            return [local, cloud];
        }
        if (agentName === 'DeveloperAgent') {
            return [cloud, local];
        }
        if (agentName === 'BrowserAgent' || agentName === 'DevOpsAgent') {
            return [cloud, local];
        }
        return [local, cloud];
    }
    return [cloud, local];
}

/**
 * Wait for a retry window without keeping cancelled work asleep.
 * Returns false when the caller's signal aborts before the delay finishes.
 */
export function waitForRetryDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve(false);
            return;
        }

        let settled = false;
        let timer: ReturnType<typeof setTimeout>;
        const onAbort = () => finish(false);
        const finish = (completed: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(completed);
        };

        timer = setTimeout(() => finish(true), ms);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (signal?.aborted) finish(false);
    });
}

/**
 * Let the orchestration loop stop waiting when a task is cancelled.
 * The underlying operation still needs to honor the same signal to stop its own work.
 */
export function awaitWithAbort<T>(operation: PromiseLike<T> | T, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Operation aborted.'));
            return;
        }

        let settled = false;
        const cleanup = () => signal?.removeEventListener('abort', onAbort);
        const onAbort = () => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(new Error('Operation aborted.'));
        };

        signal?.addEventListener('abort', onAbort, { once: true });
        Promise.resolve(operation).then(
            (value) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            },
            (error) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(error);
            }
        );
        if (signal?.aborted) onAbort();
    });
}

/**
 * Consume an async tool stream without waiting indefinitely for its next item
 * after cancellation. The producer should also honor the provided signal.
 */
export async function* iterateWithAbort<T, Result = unknown>(
    iterable: AsyncIterable<T, Result>,
    signal?: AbortSignal,
    observe?: (chunk: T) => void
): AsyncGenerator<T, Result | undefined> {
    const iterator = iterable[Symbol.asyncIterator]();
    let completed = false;
    try {
        while (!signal?.aborted) {
            let result: IteratorResult<T, Result>;
            try {
                result = await awaitWithAbort(iterator.next(), signal);
            } catch (error) {
                if (signal?.aborted) break;
                throw error;
            }
            if (result.done) {
                completed = true;
                return result.value;
            }
            observe?.(result.value);
            yield result.value;
        }
    } finally {
        if (!completed && typeof iterator.return === 'function') {
            void Promise.resolve(iterator.return()).catch(() => undefined);
        }
    }
    return undefined;
}

async function* streamToolResult(
    output: AsyncGenerator<string, string, unknown>, signal?: AbortSignal, preferReturn = false
): AsyncGenerator<string, string> {
    let progress = '';
    const final = yield* iterateWithAbort(output, signal, chunk => { progress += chunk; });
    return preferReturn && final !== undefined ? final : progress;
}

// Subscribe to each task once. A slow first task must not hide faster siblings.
// Settle every slot, even when the consumer stops reading after cancellation.
function completionOrder<T>(tasks: Promise<T>[]): Promise<PromiseSettledResult<T>>[] {
    const publish: Array<(result: PromiseSettledResult<T>) => void> = [];
    const slots = tasks.map(() => new Promise<PromiseSettledResult<T>>(resolve => publish.push(resolve)));
    let next = 0;
    for (const task of tasks) {
        task.then(
            value => publish[next++]({ status: 'fulfilled', value }),
            reason => publish[next++]({ status: 'rejected', reason })
        );
    }
    return slots;
}

type AnswerOptions = {
    // Collect a delegated answer while continuing to emit runtime progress.
    onAnswer?: (text: string) => void;
    // Bind delegation to this turn without cross-talk between daemon clients.
    delegate?: Tool;
    stopAfterTools?: () => boolean;
    maxRounds?: number;
    timingSignal?: AbortSignal;
};

export abstract class BaseAgent {
    protected history: Message[] = [];
    protected registry = new ToolRegistry();
    public name: string;
    protected maxResearchRounds?: number;
    
    constructor(name: string, systemPrompt: string, registerPluginTools = true) {
        this.name = name;
        this.history.push({
            role: 'system',
            content: systemPrompt
        });
        this.setupTools();
        if (registerPluginTools) getPluginManager().registerToolsForAgent(this.name, this.registry);
    }

    protected abstract setupTools(): void;

    public clearHistory(): void {
        const systemPrompt = this.history.find(m => m.role === 'system')?.content || '';
        this.history = [];
        if (systemPrompt) {
            this.history.push({ role: 'system', content: systemPrompt });
        }
    }

    public async *run(input: string, requestConfirmation: (msg: string) => Promise<boolean>, signal?: AbortSignal, options: AnswerOptions = {}): AsyncGenerator<string> {
        const timing = timingFor(options.timingSignal ?? signal);
        const lookup = (name: string) => name === 'delegate_task' && options.delegate
            ? options.delegate : this.registry.getTool(name);
        const clock = promptClock();
        const toolSchemas = this.registry.getToolsSchema();
        const toolsConfig = toolSchemas.length ? { tools: toolSchemas as any } : {};
        this.history.push({ role: 'user', content: input });

        let keepRunning = true;
        const startedAt = performance.now();
        const isAutonomous = process.env.AUTONOMOUS_MODE === 'true' || process.env.VERTEX_AUTONOMOUS === '1';
        const defaultIterations = isAutonomous ? 50 : 25;
        const defaultDurationMs = isAutonomous ? 30 * 60 * 1000 : 10 * 60 * 1000;

        const configuredIterations = Number(process.env.AUTO_LOOP_MAX_ITERATIONS || defaultIterations);
        const maxIterations = Math.max(1, Math.min(
            Number.isFinite(configuredIterations) ? configuredIterations : defaultIterations,
            this.maxResearchRounds ?? 100, options.maxRounds ?? 100
        ));
        const configuredMs = Number(process.env.AUTO_LOOP_MAX_DURATION_MS || defaultDurationMs);
        const maxDurationMs = Math.max(1000, Math.min(Number.isFinite(configuredMs) ? configuredMs : defaultDurationMs, 60 * 60 * 1000));
        const deadline = AbortSignal.timeout(Math.ceil(maxDurationMs));
        const providerSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
        // Scope failures to this turn. Other conversations keep their own routing.
        const offline = offlineMode();
        const routes = getBrainCandidates(this.name).map(candidate => ({
            candidate, attempts: 0, readyAt: 0, failure: '', retry: undefined as ReturnType<typeof providerRetry>
        }));
        let iteration = 0;
        
        while (keepRunning) {
            if (signal?.aborted) {
                yield `\n[INTERRUPTED BY ESC]`;
                break;
            }
            iteration += 1;
            const elapsed = performance.now() - startedAt;
            if (iteration > maxIterations) {
                const budgetMsg = `\n[${this.name} LOOP STOP]: Iteration budget exceeded (${maxIterations}).`;
                yield budgetMsg;
                this.history.push({ role: 'assistant', content: budgetMsg });
                break;
            }
            if (elapsed > maxDurationMs) {
                const budgetMsg = `\n[${this.name} LOOP STOP]: Time budget exceeded (${maxDurationMs}ms).`;
                yield budgetMsg;
                this.history.push({ role: 'assistant', content: budgetMsg });
                break;
            }
            let currentResponse = "";
            const currentToolCalls: Record<number, any> = {};
            // A tool round must not bypass an earlier Retry-After window.
            for (const route of routes) {
                if (route.retry && route.readyAt <= performance.now()) {
                    route.readyAt = route.attempts = 0;
                    route.retry = undefined;
                    route.failure = '';
                }
            }
            let streamSuccess = false;
            let interruptedStream = false;
            while (!streamSuccess && !providerSignal.aborted) {
                const route = routes.filter(r => !r.attempts || r.retry)
                    .sort((a, b) => a.readyAt - b.readyAt)[0];
                if (!route) break;
                const waitMs = Math.ceil(route.readyAt - performance.now());
                if (waitMs > 0 && route.retry) {
                    if (route.readyAt >= startedAt + maxDurationMs) {
                        route.failure += ' Retry would exceed the task time budget.';
                        break;
                    }
                    const label = route.retry.rateLimited ? 'RATE LIMIT HIT' : 'PROVIDER RETRY';
                    yield `\n[${label}]: Retrying in ${Math.ceil(waitMs / 1000)}s (Attempt ${route.attempts}/${route.retry.limit})...\n`;
                    const stopWaiting = timing?.begin('retries');
                    const ready = await waitForRetryDelay(waitMs, providerSignal);
                    stopWaiting?.();
                    if (!ready) break;
                }
                if (providerSignal.aborted || performance.now() - startedAt >= maxDurationMs) break;
                const { candidate } = route;
                route.attempts++;
                let receivedDelta = false;
                try {
                    const client = getClientFor(candidate.baseURL, candidate.apiKey, offline);
                    timing?.request();
                    const stream = await client.chat.completions.create({
                        model: candidate.model,
                        messages: this.history.map(message => message.role === 'system'
                            ? { ...message, content: `${message.content}\nCurrent host date and time: ${clock.format(new Date())}.` }
                            : message) as OpenAI.Chat.Completions.ChatCompletionMessageParam[],
                        stream: true,
                        max_tokens: process.env.MAX_TOKENS ? parseInt(process.env.MAX_TOKENS) : undefined,
                        ...toolsConfig
                    }, { signal: providerSignal });
                    if (providerSignal.aborted) break;
                    yield `\n[${this.name} BRAIN ROUTE]: ${candidate.provider}:${candidate.model}\n`;

                    const answer = createPublicAnswer();
                    for await (const chunk of stream) {
                        if (providerSignal.aborted) break;
                        const delta = chunk.choices[0]?.delta;
                        if (delta?.content || delta?.tool_calls?.length) receivedDelta = true;
                        
                        if (delta?.content) {
                            const visible = answer.push(delta.content);
                            if (timing && visible.trim()) timing.modelOutput();
                            currentResponse += visible;
                            if (!options.onAnswer && visible) yield visible;
                        }
                        
                        if (delta?.tool_calls?.length) {
                            timing?.modelOutput();
                            for (const toolCall of delta.tool_calls) {
                                const index = toolCall.index;
                                if (!currentToolCalls[index]) {
                                    currentToolCalls[index] = { id: toolCall.id, type: 'function', function: { name: toolCall.function?.name, arguments: '' }};
                                }
                                if (toolCall.function?.arguments) {
                                    currentToolCalls[index].function.arguments += toolCall.function.arguments;
                                }
                            }
                        }
                    }

                    if (providerSignal.aborted) break;
                    const tail = answer.finish();
                    if (tail) timing?.modelOutput();
                    currentResponse += tail;
                    if (!options.onAnswer && tail) yield tail;
                    route.attempts = route.readyAt = 0;
                    route.retry = undefined;
                    route.failure = '';
                    streamSuccess = true;
                } catch (error: any) {
                    if (providerSignal.aborted) break;
                    route.failure = offline ? '[local] Local model request failed. Cloud fallback is disabled.' : formatProviderFailure(candidate, error);
                    // Never replay a partially delivered answer or execute a partial tool call.
                    if (receivedDelta) {
                        interruptedStream = true;
                        break;
                    }
                    route.retry = providerRetry(error, route.attempts);
                    route.readyAt = performance.now() + (route.retry?.delayMs ?? 0);
                    if (route.attempts === 1 && !offline) yield `\n[${this.name} BRAIN FALLBACK]: ${route.failure}\n`;
                }
            }

            if (signal?.aborted) {
                yield `\n[INTERRUPTED BY ESC]`;
                break;
            }
            if (!streamSuccess) {
                const failures = routes.map(route => route.failure).filter(Boolean).join('\n');
                const reason = interruptedStream ? 'Stream interrupted. Partial output was not retried.' :
                    'All brain providers failed. Check model, endpoint, credentials and quota.';
                const errorMessage = deadline.aborted || performance.now() - startedAt >= maxDurationMs
                    ? `\n[${this.name} LOOP STOP]: Time budget exceeded (${maxDurationMs}ms).`
                    : `\n[${this.name} SYSTEM ERROR]: ${reason}\n${failures}`;
                yield errorMessage;
                this.history.push({ role: 'assistant', content: errorMessage });
                break;
            }

            const toolCallsArray = Object.values(currentToolCalls);
            if (!toolSchemas.length && toolCallsArray.length > 0) {
                yield `\n[${this.name} SYSTEM ERROR]: The model requested a tool during a tool-free task. No agent tools were run.\n`;
                break;
            }
            
            if (toolCallsArray.length > 0) {
                this.history.push({ role: 'assistant', content: currentResponse || null, tool_calls: toolCallsArray });
                
                if (toolCallsArray.length > 1) {
                    yield `\n\n[${this.name} PARALLEL TOOLS]: Executing ${toolCallsArray.length} tools concurrently...`;
                    
                    const toolExecPromises = toolCallsArray.map(async (toolCall) => {
                        const toolName = toolCall.function.name;
                        const tool = lookup(toolName);
                        if (!tool) {
                            return { id: toolCall.id, name: toolName, resultStr: `[ERROR]: Tool ${toolName} not found.` };
                        }
                        const stopTool = timing?.begin('tools');
                        try {
                            const args = JSON.parse(toolCall.function.arguments);
                            const executionResult = await awaitWithAbort<string | AsyncGenerator<string, string, unknown>>(tool.execute(args, requestConfirmation, signal), signal);
                            let resultStr = '';
                            if (executionResult && typeof (executionResult as any)[Symbol.asyncIterator] === 'function') {
                                const output = streamToolResult(executionResult as AsyncGenerator<string, string, unknown>, signal, toolName === 'delegate_task');
                                let next = await output.next();
                                while (!next.done) next = await output.next();
                                resultStr = next.value;
                            } else {
                                resultStr = executionResult as string;
                            }
                            return { id: toolCall.id, name: toolName, resultStr };
                        } catch (e: any) {
                            return { id: toolCall.id, name: toolName, resultStr: `[TOOL PARSE OR EXECUTION ERROR]: ${e.message}` };
                        } finally {
                            stopTool?.();
                        }
                    });

                    if (!options.onAnswer) {
                        for await (const result of completionOrder(toolExecPromises)) {
                            if (signal?.aborted) break;
                            if (result.status === 'fulfilled') {
                                const { name, resultStr } = result.value;
                                yield `\n[${this.name} TOOL RESULT (${name})]: ${resultStr.replace(/\s+/g, ' ').substring(0, 100)}...\n`;
                            }
                        }
                    }
                    // The next model request always gets results in the original call order.
                    const results = await Promise.allSettled(toolExecPromises);
                    if (signal?.aborted) break;
                    for (const res of results) {
                        if (res.status === 'fulfilled') {
                            const { id, name, resultStr } = res.value;
                            this.history.push({ role: 'tool', tool_call_id: id, name, content: resultStr });
                        }
                    }
                } else {
                    const toolCall = toolCallsArray[0];
                    const toolName = toolCall.function.name;
                    const tool = lookup(toolName);
                    
                    yield `\n\n[${this.name} TOOL]: Executing ${toolName}...\n`;
                    
                    let resultStr = "";
                    if (tool) {
                        const stopTool = timing?.begin('tools');
                        try {
                            const args = JSON.parse(toolCall.function.arguments);
                            const executionResult = await awaitWithAbort<string | AsyncGenerator<string, string, unknown>>(tool.execute(args, requestConfirmation, signal), signal);
                            if (signal?.aborted) break;
                            if (executionResult && typeof (executionResult as any)[Symbol.asyncIterator] === 'function') {
                                resultStr = yield* streamToolResult(executionResult as AsyncGenerator<string, string, unknown>, signal, toolName === 'delegate_task');
                            } else {
                                resultStr = executionResult as string;
                            }
                        } catch (e: any) {
                            resultStr = `[TOOL PARSE OR EXECUTION ERROR]: ${e.message}`;
                        } finally {
                            stopTool?.();
                        }
                        if (signal?.aborted) break;
                    } else {
                        resultStr = `[ERROR]: Tool ${toolName} not found.`;
                    }
                    
                    this.history.push({ role: 'tool', tool_call_id: toolCall.id, name: toolName, content: resultStr });
                    if (!options.onAnswer) yield `\n[${this.name} TOOL RESULT]: ${resultStr.replace(/\s+/g, ' ').substring(0, 100)}...\n`;
                }
                if (options.stopAfterTools?.()) break;
            } else {
                this.history.push({ role: 'assistant', content: currentResponse });
                options.onAnswer?.(currentResponse);
                keepRunning = false;
            }
        }
    }
}
