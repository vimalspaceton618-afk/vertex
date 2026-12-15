// Both the terminal and headless paths use the same formatter. Cache the
// formatter, never the time. A long-running session still sends the current date.
let clock: Intl.DateTimeFormat | undefined;
export function promptClock(): Intl.DateTimeFormat {
    return clock ??= new Intl.DateTimeFormat('en-CA', { dateStyle: 'full', timeStyle: 'long' });
}

export function preparePromptRuntime(): void {
    // Node loads its HTTP implementation on first access to Headers. Resolve
    // that getter while the trust screen is visible, without sending a request.
    void globalThis.Headers;
    promptClock();
}
