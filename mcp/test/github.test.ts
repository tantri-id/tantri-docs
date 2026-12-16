import { afterEach, beforeEach, expect, test } from "bun:test";
import { resolveTarget, slugify, submit } from "../src/github";
import { planChanges } from "../src/plan";

const realFetch = globalThis.fetch;
const content = "---\ntitle: A\ndescription: B\n---\nhi\n";
let calls: { method: string; path: string; body: any }[];
let branches: Record<string, string>;
let openPrs: Record<string, object>;
let failPr: boolean;

beforeEach(() => {
  process.env.GITHUB_TOKEN = "test";
  calls = [];
  branches = { main: "oid-main" };
  openPrs = {};
  failPr = false;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = url.replace("https://api.github.com", "");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    const method = init.method!;
    calls.push({ method, path, body });
    if (path === "/graphql") {
      if (body.query.startsWith("mutation")) return Response.json({ data: { createCommitOnBranch: { commit: { url: "c" } } } });
      if (body.variables.ref) {
        const oid = branches[body.variables.ref.replace("refs/heads/", "")];
        return Response.json({ data: { repository: { ref: oid ? { target: { oid } } : null } } });
      }
      return Response.json({ data: { repository: { f0: { text: '{"pages":["index"]}', isTruncated: false } } } });
    }
    if (path.includes("/git/trees/")) {
      return Response.json({ truncated: false, tree: [{ path: "content/docs/be/meta.json", type: "blob", sha: "s" }] });
    }
    if (method === "GET") {
      const head = decodeURIComponent(path.split("head=")[1]!).split(":")[1]!;
      return Response.json(openPrs[head] ? [openPrs[head]] : []);
    }
    if (method === "POST" && path.endsWith("/pulls")) {
      return failPr ? new Response("boom", { status: 500 }) : Response.json({ number: 1, html_url: "pr-1" });
    }
    return method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({});
  }) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function run(branch?: string) {
  const target = await resolveTarget(branch);
  const plan = await planChanges(target.snapshot.files, [{ action: "create", path: "be/x", content }]);
  expect(plan.errors).toEqual([]);
  return submit(target, plan, { title: "docs: add X", body: "why", branch });
}
const commitInput = () => calls.find((c) => c.body?.query?.startsWith("mutation"))!.body.variables.input;

test("opens a pull request on a new branch and never commits to main", async () => {
  branches["docs/add-x"] = "taken";
  expect(await run()).toEqual({ url: "pr-1", branch: "docs/add-x-2", updated: false });
  const input = commitInput();
  expect(input.branch.branchName).toBe("docs/add-x-2");
  expect(input.expectedHeadOid).toBe("oid-main");
  const added = input.fileChanges.additions.find((a: any) => a.path === "content/docs/be/x.mdx");
  expect(Buffer.from(added.contents, "base64").toString()).toBe(content);
  expect(calls.at(-1)!.body).toMatchObject({ head: "docs/add-x-2", base: "main" });
});

test("extends an open pull request", async () => {
  branches["docs/mine"] = "oid-mine";
  openPrs["docs/mine"] = { number: 7, html_url: "pr-7", body: "old" };
  expect(await run("docs/mine")).toEqual({ url: "pr-7", branch: "docs/mine", updated: true });
  expect(commitInput().expectedHeadOid).toBe("oid-mine");
  expect(calls.at(-1)).toMatchObject({ method: "PATCH", body: { body: "old\n\n---\n\n**docs: add X**\n\nwhy" } });
});

test("refuses a leftover branch without an open pull request", async () => {
  branches["docs/old"] = "oid-old";
  await expect(run("docs/old")).rejects.toThrow("no open pull request");
});

test("removes the new branch when the pull request cannot be opened", async () => {
  failPr = true;
  await expect(run()).rejects.toThrow("500");
  expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/repos/tantri-id/tantri-docs/git/refs/heads/docs/add-x" });
});

test("slugify", () => {
  expect(slugify("docs(be): Add Refund API!")).toBe("add-refund-api");
  expect(slugify("docs: ???")).toBe("update");
});
