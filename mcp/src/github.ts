import { execFileSync } from "node:child_process";
import { ROOT, type Files, type Plan } from "./plan";

const REPO = "tantri-id/tantri-docs";
const [OWNER, NAME] = REPO.split("/") as [string, string];
export const BASE = "main";
const API = "https://api.github.com";

export interface Snapshot {
  branch: string;
  oid: string;
  files: Files;
}

interface PullRequest {
  number: number;
  html_url: string;
  body: string | null;
}

let token: string | undefined;
function getToken(): string {
  token ??= process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined;
  if (!token) {
    try {
      token = execFileSync("gh", ["auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      throw new Error("No GitHub credentials. Run `gh auth login`, or set GITHUB_TOKEN for this MCP server.");
    }
  }
  return token;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(API + path, {
    method,
    headers: {
      authorization: `Bearer ${getToken()}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "tantri-docs-mcp",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    const hint = res.status === 403 || res.status === 404 ? ` (does your account have write access to ${REPO}?)` : "";
    throw new Error(`GitHub ${method} ${path} failed: ${res.status} ${text.slice(0, 300)}${hint}`);
  }
  return (text ? JSON.parse(text) : undefined) as T;
}

async function graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await request<{ data?: T; errors?: { message: string }[] }>("POST", "/graphql", { query, variables });
  if (res.errors?.length || !res.data) {
    throw new Error(`GitHub GraphQL failed: ${res.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
  }
  return res.data;
}

async function branchOid(branch: string): Promise<string | undefined> {
  const data = await graphql<{ repository: { ref: { target: { oid: string } } | null } | null }>(
    `query($owner: String!, $name: String!, $ref: String!) {
      repository(owner: $owner, name: $name) { ref(qualifiedName: $ref) { target { oid } } }
    }`,
    { owner: OWNER, name: NAME, ref: `refs/heads/${branch}` },
  );
  return data.repository?.ref?.target.oid;
}

const cache = new Map<string, Files>();

/** Current content of every docs file on a branch. */
export async function loadSnapshot(branch = BASE): Promise<Snapshot> {
  const oid = await branchOid(branch);
  if (!oid) throw new Error(`Branch "${branch}" does not exist in ${REPO}`);
  let files = cache.get(oid);
  if (!files) {
    files = await loadFiles(oid);
    cache.clear();
    cache.set(oid, files);
  }
  return { branch, oid, files };
}

async function loadFiles(oid: string): Promise<Files> {
  const { tree, truncated } = await request<{
    tree: { path: string; type: string; sha: string }[];
    truncated: boolean;
  }>("GET", `/repos/${REPO}/git/trees/${oid}?recursive=1`);
  if (truncated) throw new Error("GitHub returned an incomplete file list");

  const wanted = tree.filter(
    (f) => f.type === "blob" && f.path.startsWith(`${ROOT}/`) && /(\.mdx|\/meta\.json)$/.test(f.path),
  );
  const files = new Map<string, string>();
  for (let i = 0; i < wanted.length; i += 100) {
    const chunk = wanted.slice(i, i + 100);
    const fields = chunk.map((f, n) => `f${n}: object(oid: "${f.sha}") { ... on Blob { text isTruncated } }`);
    const data = await graphql<{ repository: Record<string, { text: string | null; isTruncated: boolean }> }>(
      `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields.join("\n")} } }`,
      { owner: OWNER, name: NAME },
    );
    chunk.forEach((f, n) => {
      const blob = data.repository[`f${n}`];
      if (!blob || blob.text === null || blob.isTruncated) throw new Error(`Could not read ${f.path} in full`);
      files.set(f.path, blob.text);
    });
  }
  return files;
}

export function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/^[a-z]+(\([^)]*\))?:\s*/, "")
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, 50)
      .replace(/^-+|-+$/g, "") || "update"
  );
}

async function findOpenPr(branch: string): Promise<PullRequest | undefined> {
  const prs = await request<PullRequest[]>(
    "GET",
    `/repos/${REPO}/pulls?state=open&base=${BASE}&head=${encodeURIComponent(`${OWNER}:${branch}`)}`,
  );
  return prs[0];
}

export interface Target {
  snapshot: Snapshot;
  /** Set when the changes extend a pull request that is already open. */
  pr?: PullRequest;
}

/** A named branch that exists is only reused while its pull request is open. */
export async function resolveTarget(branch?: string): Promise<Target> {
  if (!branch || !(await branchOid(branch))) return { snapshot: await loadSnapshot() };
  const pr = await findOpenPr(branch);
  if (!pr) throw new Error(`Branch "${branch}" exists but has no open pull request. Omit branch to start a new one.`);
  return { snapshot: await loadSnapshot(branch), pr };
}

async function commit(branch: string, headOid: string, title: string, body: string, plan: Plan): Promise<string> {
  const data = await graphql<{ createCommitOnBranch: { commit: { url: string } } }>(
    `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { url } } }`,
    {
      input: {
        branch: { repositoryNameWithOwner: REPO, branchName: branch },
        expectedHeadOid: headOid,
        message: { headline: title, body },
        fileChanges: {
          additions: [...plan.additions].map(([path, text]) => ({
            path,
            contents: Buffer.from(text).toString("base64"),
          })),
          deletions: plan.deletions.map((path) => ({ path })),
        },
      },
    },
  );
  return data.createCommitOnBranch.commit.url;
}

export interface Submission {
  title: string;
  body: string;
  branch?: string;
}

export async function submit(
  { snapshot, pr }: Target,
  plan: Plan,
  { title, body, branch }: Submission,
): Promise<{ url: string; branch: string; updated: boolean }> {
  if (pr) {
    await commit(snapshot.branch, snapshot.oid, title, body, plan);
    await request("PATCH", `/repos/${REPO}/pulls/${pr.number}`, {
      body: `${pr.body ?? ""}\n\n---\n\n**${title}**\n\n${body}`,
    });
    return { url: pr.html_url, branch: snapshot.branch, updated: true };
  }

  let name = branch ?? `docs/${slugify(title)}`;
  if (!branch) {
    const wanted = name;
    for (let n = 2; await branchOid(name); n++) name = `${wanted}-${n}`;
  }

  await request("POST", `/repos/${REPO}/git/refs`, { ref: `refs/heads/${name}`, sha: snapshot.oid });
  try {
    await commit(name, snapshot.oid, title, body, plan);
    const created = await request<PullRequest>("POST", `/repos/${REPO}/pulls`, { title, body, head: name, base: BASE });
    return { url: created.html_url, branch: name, updated: false };
  } catch (e) {
    // Leave no half-finished branch behind, so a retry starts clean.
    await request("DELETE", `/repos/${REPO}/git/refs/heads/${name}`).catch(() => {});
    throw e;
  }
}
