export const MAX_DAEMON_REQUEST_BYTES = 64 * 1024;
export const MAX_DAEMON_PROMPT_CHARS = 20_000;

export function serializeDaemonPrompt(prompt: string): string | undefined {
    if (prompt.length > MAX_DAEMON_PROMPT_CHARS) return;
    const body = JSON.stringify({ prompt, autoApprove: false });
    if (Buffer.byteLength(body, 'utf8') <= MAX_DAEMON_REQUEST_BYTES) return body;
}
