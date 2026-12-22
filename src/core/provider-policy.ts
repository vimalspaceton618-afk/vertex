// A local-only request in any configuration layer is a privacy boundary.
// A previous first run may have saved a different mode in the global file.
export function offlineMode(value: unknown = process.env.BRAIN_MODE): boolean {
    return typeof value === 'string' && ['offline', 'local-only', 'local_only'].includes(value.trim().toLowerCase());
}

export function effectiveMode(...values: unknown[]): string {
    if (values.some(value => typeof value === 'string' && offlineMode(value))) return 'offline';
    const first = values.find(value => typeof value === 'string' && value.trim());
    return typeof first === 'string' ? first.trim().toLowerCase() : 'cloud';
}

export const defaultLocalURL = 'http://127.0.0.1:11434/v1';

export function loopbackURL(value?: string): URL {
    try {
        const url = new URL(value || defaultLocalURL);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
            !url.href.includes('?') && !url.href.includes('#') &&
            ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url;
    } catch { /* Do not echo malformed URLs, which can contain credentials. */ }
    throw new Error('Offline model requests require a loopback LOCAL_BASE_URL without credentials, query or fragment.');
}

export function offlineProvider(agent: string, env: NodeJS.ProcessEnv = process.env) {
    const model = (agent === 'DeveloperAgent' ? env.LOCAL_MODEL_CODE || env.LOCAL_MODEL :
        agent === 'PlanAgent' || agent === 'ExploreAgent' ? env.LOCAL_MODEL_PLAN || env.LOCAL_MODEL_FAST || env.LOCAL_MODEL :
        agent === 'Vision' ? env.LOCAL_VISION_MODEL || env.LOCAL_MODEL :
        env.LOCAL_MODEL || env.LOCAL_MODEL_FAST)?.trim();
    if (!model || /[\s\x00-\x1f\x7f]/.test(model) || model.length > 150) {
        throw new Error('Set LOCAL_MODEL to a local model ID for offline model requests.');
    }
    return {
        provider: 'local' as const, model, apiKey: env.LOCAL_API_KEY || 'local-key',
        baseURL: loopbackURL(env.LOCAL_BASE_URL).href
    };
}

// Do not forward a prompt to a redirect target or inherit cloud account metadata.
export const offlineClientOptions = {
    organization: null, project: null, logLevel: 'off' as const,
    fetchOptions: { redirect: 'error' as const }
};
