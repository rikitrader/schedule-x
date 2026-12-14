/** Stand-in for `cloudflare:workers` in unit tests. */
export class WorkerEntrypoint<T = unknown> { constructor(protected ctx: unknown, protected env: T) {} }
