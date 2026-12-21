import type { Verification } from './project-check.js';
import { BaseAgent } from './BaseAgent.js';
import { Tool } from '../../tools/Tool.js';
import { SharedContext } from './SharedContext.js';
import { getPluginManager } from '../../plugins/index.js';
import { isEvidenceOnlyTriage } from './evidence-only-triage.js';

// Keep agent modules isolated: loading AgentManager must not eagerly load every specialist.
// This also prevents optional/offensive tooling from blocking ordinary CLI startup.
const SUBAGENT_LOADERS: Record<string, () => Promise<Record<string, unknown>>> = {
    ExploreAgent: () => import('../../agents/ExploreAgent.js'),
    PlanAgent: () => import('../../agents/PlanAgent.js'),
    DeveloperAgent: () => import('../../agents/DeveloperAgent.js'),
    QualityAgent: () => import('../../agents/QualityAgent.js'),
    DevOpsAgent: () => import('../../agents/DevOpsAgent.js'),
    BrowserAgent: () => import('../../agents/BrowserAgent.js'),
    NetworkAgent: () => import('../../agents/NetworkAgent.js'),
    CyberAgent: () => import('../../agents/CyberAgent.js'),
    NyxAgent: () => import('../../agents/NyxAgent.js'),
    PhantomAgent: () => import('../../agents/PhantomAgent.js'),
    SentinelAgent: () => import('../../agents/SentinelAgent.js'),
    ReconAgent: () => import('../../agents/ReconAgent.js')
};

async function loadSubagent(agentName: string): Promise<any | undefined> {
    const loadModule = SUBAGENT_LOADERS[agentName];
    if (!loadModule) return undefined;
    const module = await loadModule();
    return (module as Record<string, unknown>)[agentName];
}

class DelegateTaskTool implements Tool {
    constructor(private readonly direct = false, private readonly report?: (result: Verification) => void,
        private readonly full = false) {}
    name = "delegate_task";
    description = "Delegate a task to a specialized subagent with strict handoff context. Use SentinelAgent for defensive incident triage, malware suspicion, detection, and forensics. Use CyberAgent for local security checks such as file integrity and network auditing.";
    schema = {
        type: "object",
        properties: {
            agentName: {
                type: "string",
                enum: ["DeveloperAgent", "ExploreAgent", "PlanAgent", "QualityAgent", "DevOpsAgent", "BrowserAgent", "NetworkAgent", "CyberAgent", "NyxAgent", "SentinelAgent"],
                description: "The name of the specialized agent to route to"
            },
            prompt: {
                type: "string",
                description: "The highly descriptive prompt and context passing all necessary detail down to the subagent."
            },
            goal: {
                type: "string",
                description: "A concise objective for the delegated task."
            },
            constraints: {
                type: "array",
                items: { type: "string" },
                description: "Hard constraints to follow."
            },
            absolutePaths: {
                type: "array",
                items: { type: "string" },
                description: "Absolute file paths relevant to the task."
            },
            doneDefinition: {
                type: "string",
                description: "What complete and successful outcome means."
            },
            contextSummary: {
                type: "string",
                description: "Compact context from the parent reasoning loop."
            },
            requiresVerification: {
                type: "boolean",
                description: "Run project checks for code edits. Only opt out for non-code work such as a report."
            },
            maxIterations: {
                type: "number",
                description: "Optional loop budget for delegated run."
            },
            maxDurationMs: {
                type: "number",
                description: "Optional time budget for delegated run."
            }
        },
        required: ["agentName"]
    };

    async *execute(args: any, requestConfirmation: (msg: string) => Promise<boolean>, signal?: AbortSignal): AsyncGenerator<string, string, unknown> {
        const {
            agentName,
            prompt = "",
            goal = "",
            constraints = [],
            absolutePaths = [],
            doneDefinition = "",
            contextSummary = "",
            requiresVerification,
            maxIterations,
            maxDurationMs
        } = args;
        const AgentClass = await loadSubagent(agentName);
        if (!AgentClass) {
            return `[ERROR]: Failed to delegate to ${agentName}. Agent not found.`;
        }

        const memoryBlock = SharedContext.buildMemoryBlock();
        const handoffPrompt = [
            "DELEGATED TASK HANDOFF",
            goal ? `Goal:\n${goal}` : "",
            contextSummary ? `Context Summary:\n${contextSummary}` : "",
            constraints.length ? `Constraints:\n- ${constraints.join('\n- ')}` : "",
            absolutePaths.length ? `Absolute Paths:\n- ${absolutePaths.join('\n- ')}` : "",
            doneDefinition ? `Done Definition:\n${doneDefinition}` : "",
            maxIterations ? `Execution Budget Max Iterations:\n${maxIterations}` : "",
            maxDurationMs ? `Execution Budget Max Duration Ms:\n${maxDurationMs}` : "",
            prompt ? `Additional Instructions:\n${prompt}` : "",
            memoryBlock ? memoryBlock.trim() : ""
        ].filter(Boolean).join('\n\n');

        const agent = new AgentClass();
        yield `\n[ROUTING]: Handing off task to ${agentName}...\n`;
        const verify = agentName === 'DeveloperAgent' && requiresVerification !== false;
        SharedContext.appendAudit({
            event: 'delegate_task', agentName, goal: goal || prompt?.slice(0, 200), requiresVerification: verify,
            maxIterations: typeof maxIterations === 'number' ? maxIterations : null,
            maxDurationMs: typeof maxDurationMs === 'number' ? maxDurationMs : null
        });
        if (agentName === 'DeveloperAgent') {
            const {develop, describeVerification} = await import('./verified-development.js');
            let outcome: {result: Verification; answer: string};
            try {
                const QualityAgent = await loadSubagent('QualityAgent');
                outcome = yield* develop({
                    agent, check: QualityAgent.check, task: handoffPrompt, confirm: requestConfirmation,
                    signal, maxDurationMs, maxIterations, reportOnly: !verify, full: this.full
                });
            } catch {
                // Never give the coordinator a success-shaped tool result after an internal error.
                outcome = {answer:'', result:{status:'unverified', attempts:[], repairs:0,
                    reason:'The verification workflow stopped unexpectedly. Inspect any partial edits.'}};
            }
            const {result,answer} = outcome;
            this.report?.(result);
            const summary = describeVerification(result);
            SharedContext.appendAudit({ event:'quality_verification', sourceAgent:agentName, verifier:'QualityAgent', ...result });
            if (result.status !== 'skipped') SharedContext.updateSession({lastProjectCheck:summary});
            if (this.direct && answer) yield '\n' + answer + '\n';
            return summary + (answer ? '\nDeveloper report (untrusted): ' + answer : '');
        }

        let finalResearch = '';
        const research = agentName === 'BrowserAgent';
        const stream = agent.run(handoffPrompt, requestConfirmation, signal, research ? {
            onAnswer: (text: string) => { finalResearch = text; },
        } : undefined);
        let subOutput = "";
        for await (const chunk of stream) {
            if (signal?.aborted) break;
            yield chunk;
            if (!research) subOutput += chunk;
        }
        if (research) {
            subOutput = finalResearch || 'Browser research ended without a verified answer.';
            if (this.direct && !signal?.aborted) yield subOutput;
        }

        return "Task finished. Subagent output: " + subOutput;
    }
}

class ListPluginsTool implements Tool {
    name = "list_plugins";
    description = "List available plugin manifests and categories.";
    schema = {
        type: "object",
        properties: {},
        additionalProperties: false
    };

    async execute(): Promise<string> {
        const manifests = getPluginManager().list();
        if (!manifests.length) return "No plugins discovered.";
        return manifests
            .map((m) => `- ${m.id} [${m.category}] v${m.version} (${m.source || 'builtin'})`)
            .join('\n');
    }
}

import { getKillChainOrchestrator } from '../KillChainOrchestrator.js';

class EngageTaskTool implements Tool {
    name = "engage_target";
    description = "Launch an autonomous multi-phase kill-chain engagement against a specified target using the KillChainOrchestrator.";
    schema = {
        type: "object",
        properties: {
            target: {
                type: "string",
                description: "Target IP, domain, or range for the autonomous kill-chain engagement."
            }
        },
        required: ["target"]
    };

    async *execute(args: any, requestConfirmation: (msg: string) => Promise<boolean>, signal?: AbortSignal): AsyncGenerator<string, string, unknown> {
        const target = args.target || 'localhost';
        const orchestrator = getKillChainOrchestrator(this as any);
        let log = orchestrator.startEngagement(target);
        yield `\n${log}\n`;

        const delegateTool = new DelegateTaskTool();
        let step = orchestrator.getNextStep();
        
        while (step) {
            if (signal?.aborted) break;
            yield `\n[KILL-CHAIN AUTOMATION]: Initiating Phase '${step.phase.toUpperCase()}' via ${step.agent}...\n`;
            
            let resultSummary = '';
            const stream = delegateTool.execute({
                agentName: step.agent,
                prompt: step.prompt,
                goal: `Execute Phase ${step.phase} on target ${target}`,
                doneDefinition: `Phase ${step.phase} output gathered`
            }, requestConfirmation, signal);

            for await (const chunk of stream) {
                if (signal?.aborted) break;
                yield chunk;
                resultSummary += chunk;
            }

            const success = !resultSummary.includes('[ERROR]') && !resultSummary.includes('FAILED');
            orchestrator.reportPhaseResult(step.phase, success, resultSummary.slice(0, 500));
            step = orchestrator.getNextStep();
        }

        yield `\n\n${orchestrator.getStatusReport()}\n`;
        return `Kill-chain engagement completed against ${target}.`;
    }
}

export class AgentManager extends BaseAgent {
    constructor() {
        super(
            "AgentManager", 
            [
                "You coordinate Vertex's specialist agents. Respect the user's requested scope and the tool approval policy.",
                "Route defensive incident investigation, suspicious software triage, detection and forensics to SentinelAgent.",
                "For a news request use the supplied host date. Verify publication dates and cite the fetched source URLs. If no same-day coverage is verified, say so and label older items as background.",
                "Use the browser once per research task and send one concise answer. Keep planning narration and tool syntax out of the answer.",
                "Delegate local development to DeveloperAgent and public source research to BrowserAgent. Preserve user restrictions and exact paths.",
                "Keep verification enabled for code edits, even one file. Only use requiresVerification=false for non-code work such as a report.",
                "Project check results cover only the recorded command. Never claim requirements were verified from developer prose.",
                "If the destination is outside the workspace, explain the restriction. For a Markdown draft, return it in chat and explain the user-invoked save-markdown command, which supports an explicitly chosen local path.",
                "When approval is denied, report the outcome and do not delegate another attempt at the same operation. Report only results backed by tool evidence."
            ].join('\n')
        );
        SharedContext.init();
    }

    protected setupTools(): void {
        this.registry.register(new DelegateTaskTool());
        this.registry.register(new ListPluginsTool());
        this.registry.register(new EngageTaskTool());
    }

    public async *delegateTask(input: string, requestConfirmation: (msg: string) => Promise<boolean>, signal?: AbortSignal,
        onVerification?: (result: Verification) => void): AsyncGenerator<string> {
        if (isEvidenceOnlyTriage(input)) {
            const { runEvidenceOnlyTriage } = await import('../../agents/SentinelAgent.js');
            yield* runEvidenceOnlyTriage(input, signal);
            return;
        }

        const engageRoute = input.match(/^\/engage\s+([^\s]+)/i) || input.match(/^\[ROUTE_DIRECT:engage\]\s*([^\s]+)?/i);
        if (engageRoute) {
            const target = engageRoute[1] || 'localhost';
            const tool = new EngageTaskTool();
            yield* tool.execute({ target }, requestConfirmation, signal);
            return;
        }

        const code = input.trim().match(/^\/code(?:\s+([\s\S]+))?$/i);
        const full = /^--full(?:\s|$)/i.test(code?.[1] ?? '');
        const codingTask = full ? code?.[1]?.slice('--full'.length).trim() : code?.[1];
        if (code && !codingTask) {
            yield 'Usage: /code [--full] <coding task>';
            return;
        }
        const results: Verification[] = [];
        const report = (result: Verification) => {
            results.push(result);
            onVerification?.(result);
        };
        const directRoute = input.match(/^\[ROUTE_DIRECT:([A-Za-z0-9_]+)\]\s*([\s\S]*)$/);
        if (directRoute || code) {
            const agentName = code ? 'DeveloperAgent' : directRoute![1];
            const prompt = code ? codingTask : directRoute![2];
            yield* new DelegateTaskTool(true,report,full).execute({agentName,prompt}, requestConfirmation, signal);
        } else {
            const memoryBlock = SharedContext.buildMemoryBlock();
            const enrichedInput = memoryBlock
                ? `${input}\n\nUse available session memory when relevant.\n${memoryBlock}`
                : input;
            SharedContext.updateSession({ lastUserInput: input });
            yield* this.run(enrichedInput, requestConfirmation, signal, {
                delegate: new DelegateTaskTool(false,report),
                stopAfterTools: () => results.some(r => r.status !== 'passed' && r.status !== 'skipped')
            });
        }
        if (results.length && !signal?.aborted) {
            const {describeVerification} = await import('./verified-development.js');
            for (const result of results) yield '\n' + describeVerification(result) + '\n';
        }
    }

    public recordTurn(userInput: string, assistantOutput: string) {
        if (isEvidenceOnlyTriage(userInput)) return;
        const conciseSummary = `${userInput.slice(0, 160)} -> ${assistantOutput.slice(0, 220)}`;
        SharedContext.updateSession({
            lastUserInput: userInput,
            lastAssistantOutput: assistantOutput,
            rollingSummary: conciseSummary
        });
        SharedContext.appendAudit({
            event: "turn_completed",
            userInputPreview: userInput.slice(0, 120)
        });
    }
}
