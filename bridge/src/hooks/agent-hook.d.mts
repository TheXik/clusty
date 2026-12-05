// Types for the plain-JS hook (agent-hook.mjs), so tests can import its mapping.
export declare const PROVIDERS: string[];
/** The mapped event fields, or null when nothing is sent. */
export declare function mapInput(provider: string, input: unknown): any;
