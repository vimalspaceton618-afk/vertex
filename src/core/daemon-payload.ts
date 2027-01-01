import { offlineMode } from './provider-policy.js';

export const MAX_DAEMON_REQUEST_BYTES = 64 * 1024;
export const MAX_DAEMON_PROMPT_CHARS = 20_000;

export function serializeDaemonPrompt(prompt: string): string | undefined {
    // A separately started daemon can hold a different provider configuration.
    if (offlineMode() || prompt.length > MAX_DAEMON_PROMPT_CHARS) return;
    const body = JSON.stringify({ prompt, autoApprove: false });
    if (Buffer.byteLength(body, 'utf8') <= MAX_DAEMON_REQUEST_BYTES) return body;
}

// A process may accept a loopback connection without sending a complete status.
// Limit only this prompt-free probe. Never resend a submitted /run request.
export async function daemonAvailable(signal: AbortSignal, request = fetch): Promise<boolean> {
    if (signal.aborted) return false;
    try {
        const response = await request('http://127.0.0.1:8899/status', {
            signal: AbortSignal.any([signal, AbortSignal.timeout(500)]),
            redirect: 'error'
        });
        if (!response.ok) {
            await response.body?.cancel();
            return false;
        }
        return (await response.json())?.status === 'running';
    } catch {
        return false;
    }
}
