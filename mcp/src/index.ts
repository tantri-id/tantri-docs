#!/usr/bin/env bun
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { BASE, loadSnapshot, resolveTarget, submit } from "./github";
import { frontmatter, pageFile, pageId, pageIds, pageUrl, planChanges, renderDiff, resolvePage, SITE, type Plan } from "./plan";

const INSTRUCTIONS = `Reads and updates Tantri Docs (tantri-id/tantri-docs), the documentation site (${SITE}) for Tantri's backend APIs, web apps and mobile apps. Use it from any Tantri repo after an API or feature changes.

Workflow:
1. Work out what changed from the source code (git diff, controllers, DTOs, screens). Document only what the code shows; never guess fields, statuses or endpoints.
2. docs_search / docs_list to find the affected pages, then docs_read them. Also read a sibling page before creating a new one and copy its structure and language.
3. docs_preview the changes and fix any errors.
4. docs_submit opens a pull request. It never writes to ${BASE}. To add to a pull request you opened earlier, pass its branch.

Sections: be (backend, one page per endpoint), fe-web, fe-mobile, ui-design, commit-guide, auth-access.

Conventions:
- Frontmatter needs title and description. Endpoint pages are titled "METHOD - Name" and use the headings Endpoint, Deskripsi, Request Body, Response Body.
- meta.json is updated automatically when pages are created or deleted. Do not edit it.
- Callout, Card(s) and Tab(s) need no import. Import Steps from "fumadocs-ui/components/steps" and Files from "fumadocs-ui/components/files".
- In MDX prose, put { } and < > inside backticks.
- The docs repo is public: no tokens, passwords, internal hosts or real customer data. Use dummy values.`;

const branchSchema = z
  .string()
  .regex(/^(docs|feat|fix|update)\/[a-z0-9][a-z0-9-]*$/, "Use docs/..., feat/..., fix/... or update/... in kebab-case")
  .optional();

const changesSchema = z
  .array(
    z.object({
      action: z.enum(["create", "edit", "replace", "delete"]).describe("Prefer edit over replace for existing pages"),
      path: z.string().describe("Page path or live site link, e.g. be/order-api/get-order"),
      content: z.string().optional().describe("create/replace: the full MDX, frontmatter included"),
      edits: z
        .array(z.object({ old_text: z.string(), new_text: z.string() }))
        .optional()
        .describe("edit: replacements applied in order; each old_text must occur exactly once"),
      after: z.string().optional().describe("create: sibling page to place this one after in the sidebar (default: last)"),
      folder_title: z.string().optional().describe("create: sidebar title, when the page starts a new folder"),
    }),
  )
  .min(1)
  .max(50);

const text = (value: string, isError = false) => ({ content: [{ type: "text" as const, text: value }], isError });

const report = (plan: Plan) =>
  [
    plan.errors.length && `Errors (nothing was submitted):\n${plan.errors.map((e) => `- ${e}`).join("\n")}`,
    plan.warnings.length && `Warnings:\n${plan.warnings.map((w) => `- ${w}`).join("\n")}`,
  ]
    .filter(Boolean)
    .join("\n\n");

const server = new McpServer({ name: "tantri-docs", version: "0.1.0" }, { instructions: INSTRUCTIONS });
const readOnly = { readOnlyHint: true, openWorldHint: true };

server.registerTool(
  "docs_list",
  {
    description: "List documentation pages with their titles and descriptions.",
    inputSchema: { section: z.string().optional().describe("Path prefix, e.g. be or fe-web/tantri-cashier") },
    annotations: readOnly,
  },
  async ({ section }) => {
    const { files } = await loadSnapshot();
    const prefix = section?.replace(/^\/+|\/+$/g, "");
    const ids = pageIds(files).filter((id) => !prefix || id === prefix || id.startsWith(`${prefix}/`));
    if (!ids.length) return text(`No pages under "${section}".`, true);
    return text(
      ids
        .map((id) => {
          const { title, description } = frontmatter(files.get(pageFile(id))!);
          return `${id} | ${title ?? ""} | ${description ?? ""}`;
        })
        .join("\n"),
    );
  },
);

server.registerTool(
  "docs_search",
  {
    description: "Case-insensitive text search over all pages. Search for an endpoint path, field or feature name.",
    inputSchema: { query: z.string().trim().min(2) },
    annotations: readOnly,
  },
  async ({ query }) => {
    const { files } = await loadSnapshot();
    const needle = query.toLowerCase();
    const results = pageIds(files).flatMap((id) => {
      const lines = files.get(pageFile(id))!.split("\n");
      const hits = lines.flatMap((line, i) =>
        line.toLowerCase().includes(needle) ? [`  ${i + 1}: ${line.trim().slice(0, 200)}`] : [],
      );
      if (!hits.length && !id.includes(needle)) return [];
      return [{ count: hits.length, block: [`${id} (${hits.length})`, ...hits.slice(0, 5)].join("\n") }];
    });
    if (!results.length) return text(`No matches for "${query}".`);
    results.sort((a, b) => b.count - a.count);
    const more = results.length > 25 ? `\n\n${results.length - 25} more pages match; narrow the query.` : "";
    return text(results.slice(0, 25).map((r) => r.block).join("\n\n") + more);
  },
);

server.registerTool(
  "docs_read",
  {
    description: "Read the MDX source of one or more pages, by path or by live site link.",
    inputSchema: {
      paths: z.array(z.string()).min(1).max(10),
      branch: branchSchema.describe(`Read from a pull request's branch instead of ${BASE}`),
    },
    annotations: readOnly,
  },
  async ({ paths, branch }) => {
    const { files } = await loadSnapshot(branch);
    const found = paths.map((path) => ({ path, id: resolvePage(files, path) }));
    return text(
      found
        .map(({ path, id }) => (id ? `=== ${id} (${pageUrl(id)})\n${files.get(pageFile(id))}` : `=== ${path}\n(page does not exist)`))
        .join("\n\n"),
      found.every(({ id }) => !id),
    );
  },
);

server.registerTool(
  "docs_preview",
  {
    description: "Validate changes and return the diff without publishing anything.",
    inputSchema: {
      changes: changesSchema,
      branch: branchSchema.describe("Branch of an open docs pull request to build on"),
    },
    annotations: readOnly,
  },
  async ({ changes, branch }) => {
    const { snapshot } = await resolveTarget(branch);
    const plan = await planChanges(snapshot.files, changes);
    return text(
      [report(plan), renderDiff(snapshot.files, plan)].filter(Boolean).join("\n\n"),
      plan.errors.length > 0,
    );
  },
);

server.registerTool(
  "docs_submit",
  {
    description: `Validate changes, commit them to a branch and open a pull request against ${BASE}. With the branch of an open pull request, adds a commit to it instead.`,
    inputSchema: {
      title: z
        .string()
        .max(100)
        .regex(/^[^\n]+$/)
        .describe('Commit and pull request title, e.g. "docs: add refund endpoint"'),
      summary: z.string().min(1).describe("What changed and why, for the reviewer (markdown)"),
      source: z.string().optional().describe("Where the change comes from: repo plus PR, branch or commit"),
      changes: changesSchema,
      branch: branchSchema.describe("Omit for a new pull request; pass an earlier result's branch to extend it"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async ({ title, summary, source, changes, branch }) => {
    const target = await resolveTarget(branch);
    const plan = await planChanges(target.snapshot.files, changes);
    if (plan.errors.length) return text(report(plan), true);
    const body = source ? `${summary}\n\nSource: ${source}` : summary;
    const result = await submit(target, plan, { title, body, branch });
    return text(
      [
        `${result.updated ? "Updated" : "Opened"} pull request: ${result.url}`,
        `Branch: ${result.branch}`,
        ...changes
          .filter((c) => c.action !== "delete")
          .map((c) => `After merge and deploy: ${pageUrl(resolvePage(new Map([...target.snapshot.files, ...plan.additions]), c.path) ?? pageId(c.path))}`),
        `Files: ${[...plan.additions.keys(), ...plan.deletions.map((p) => `${p} (deleted)`)].join(", ")}`,
        report(plan),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  },
);

server.registerPrompt(
  "update_docs",
  {
    description: "Update Tantri Docs for the work done in the current repo",
    argsSchema: { scope: z.string().optional().describe("What changed, or which commits/branch to document") },
  },
  ({ scope }) => ({
    messages: [
      {
        role: "user",
        content: {
          type: "text",
          text: `Update Tantri Docs to match ${scope || "the changes on the current branch (compare it with its base branch, and include uncommitted changes)"}.\n\nFollow the tantri-docs workflow: read the code that changed, find and read the affected pages, then docs_preview. Show me a short summary of the preview and ask before calling docs_submit.`,
        },
      },
    ],
  }),
);

await server.connect(new StdioServerTransport());
