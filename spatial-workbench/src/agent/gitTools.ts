import type { HermesToolSchema } from "./hermesClient";

const repositoryPath = { type: "string", description: "Workspace-relative repository path under projects/." };
const confirm = { type: "boolean", description: "Must be true only after the user explicitly requested this operation." };

export const GIT_TOOLS: HermesToolSchema[] = [
  {
    name: "git_accounts",
    description: "List configured Git hosts and account names, default account and credential status. Tokens and private keys are never returned.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "git_host_api",
    description: "Call any REST or GraphQL endpoint on a configured GitHub, GitLab, or Forgejo API using its server-held token. Use git_accounts to discover hosts and accounts. Supply repository to use its selected account, or host and optional account for organization-level calls. API path is relative to the provider API root, e.g. /repos/owner/repo/issues or /graphql. Mutating methods require explicit user request and confirm=true. Redirects are not followed; responses over 8 MB and request bodies over 16 MB are rejected.",
    parameters: {
      type: "object",
      properties: {
        repository: repositoryPath,
        host: { type: "string", description: "Configured Git host, e.g. github.com; required without repository." },
        account: { type: "string", description: "Optional named account override; empty string selects the original account." },
        method: { type: "string", enum: ["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE"] },
        path: { type: "string", description: "Provider API path and optional query, beginning with /." },
        headers: { type: "object", additionalProperties: { type: "string" } },
        body: { type: "string", description: "Request body text, typically JSON." },
        body_base64: { type: "string", description: "Binary request body encoded in base64, instead of body." },
        api_service: { type: "string", enum: ["core", "uploads"], description: "Use uploads for uploads.github.com; otherwise core." },
        confirm,
      },
      required: ["method", "path"],
    },
  },
  {
    name: "git_status",
    description: "Read Git branch, upstream, ahead/behind counts, and changed-file status for a repository under projects/. This is read-only.",
    parameters: { type: "object", properties: { path: repositoryPath }, required: ["path"] },
  },
  {
    name: "git_commit",
    description: "Commit only the selected changed files in a Workbench project. Call only when the user explicitly asked to commit; never include secret files. The commit API requires confirm=true and a one-line message plus author identity.",
    parameters: {
      type: "object",
      properties: {
        path: repositoryPath,
        paths: { type: "array", items: { type: "string" }, description: "Changed workspace-relative file paths selected by the user." },
        message: { type: "string", description: "One-line commit message." },
        author_name: { type: "string" },
        author_email: { type: "string" },
        confirm_sensitive: { type: "boolean", description: "Set true only after the user explicitly reviewed likely secret files such as .env, keys, or credentials." },
        confirm,
      },
      required: ["path", "paths", "message", "author_name", "author_email", "confirm_sensitive", "confirm"],
    },
  },
  {
    name: "git_pull_ff",
    description: "Fetch and fast-forward the current branch from its origin upstream. Call only when the user explicitly requested syncing from the remote; it refuses divergent histories. Requires confirm=true.",
    parameters: { type: "object", properties: { path: repositoryPath, confirm }, required: ["path", "confirm"] },
  },
  {
    name: "git_push",
    description: "Push committed changes on the current branch to origin without force. Call only when the user explicitly requested pushing; never push as an assumed follow-up. Requires confirm=true.",
    parameters: { type: "object", properties: { path: repositoryPath, confirm }, required: ["path", "confirm"] },
  },
];