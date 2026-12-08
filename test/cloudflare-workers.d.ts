declare module "cloudflare:workers" {
  export class WorkerEntrypoint<Environment = unknown> {
    protected readonly env: Environment;
  }
}
