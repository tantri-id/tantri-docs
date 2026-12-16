import { createTwoFilesPatch } from "diff";
import { parse as parseYaml } from "yaml";
import { findNewSecrets, validateMdx } from "./validate";

export const ROOT = "content/docs";
export const SITE = "https://developer-docs.tantri.id";

/** Repo path -> file text, for everything under content/docs. */
export type Files = ReadonlyMap<string, string>;

export interface Change {
  action: "create" | "edit" | "replace" | "delete";
  path: string;
  content?: string;
  edits?: { old_text: string; new_text: string }[];
  after?: string;
  folder_title?: string;
}

export interface Plan {
  additions: Map<string, string>;
  deletions: string[];
  errors: string[];
  warnings: string[];
}

interface Meta {
  title?: string;
  pages?: string[];
  [key: string]: unknown;
}

/** Accepts "be/cafe/index", "/docs/be/cafe/index", the repo file path, or a link to the live site. */
export function pageId(input: string): string {
  const id = input
    .trim()
    .replace(/^https?:\/\/developer-docs\.tantri\.id(?=\/)/, "")
    .replace(/[?#].*$/, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/^(content\/)?docs\//, "")
    .replace(/\.mdx$/, "");
  if (!/^[a-z0-9][a-z0-9-]*(\/[a-z0-9][a-z0-9-]*)*$/.test(id)) {
    throw new Error(`Invalid page path "${input}". Use lowercase kebab-case, e.g. be/order-api/get-order`);
  }
  return id;
}

export const pageFile = (id: string) => `${ROOT}/${id}.mdx`;

export const pageUrl = (id: string) => `${SITE}/docs/${id.replace(/(^|\/)index$/, "")}`;

export function pageIds(files: Files): string[] {
  return [...files.keys()]
    .filter((p) => p.endsWith(".mdx"))
    .map((p) => p.slice(ROOT.length + 1, -".mdx".length))
    .sort();
}

/** Accepts a page id or its site URL (where /index is dropped). */
export function resolvePage(files: Files, input: string): string | undefined {
  const id = pageId(input);
  return [id, `${id}/index`].find((candidate) => files.has(pageFile(candidate)));
}

export function frontmatter(text: string): { title?: string; description?: string } {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (!block) return {};
  try {
    return (parseYaml(block) as { title?: string; description?: string } | null) ?? {};
  } catch {
    return {};
  }
}

function split(id: string): { folder: string; name: string } {
  const i = id.lastIndexOf("/");
  return { folder: id.slice(0, Math.max(i, 0)), name: id.slice(i + 1) };
}

const metaFile = (folder: string) => `${folder ? `${ROOT}/${folder}` : ROOT}/meta.json`;

/** Same layout as the hand-written files: arrays stay on one line when they fit in 80 columns. */
function formatMeta(meta: Meta): string {
  const json = JSON.stringify(meta, null, 2).replace(
    /^( *"[^"]+": )\[\n([^\]]*)\n *\](,?)$/gm,
    (full, key: string, items: string, comma: string) => {
      const line = `${key}[${items.split("\n").map((s) => s.trim()).join(" ")}]${comma}`;
      return line.length <= 80 ? line : full;
    },
  );
  return `${json}\n`;
}

export async function planChanges(before: Files, changes: Change[]): Promise<Plan> {
  const files = new Map(before);
  const errors: string[] = [];
  const warnings: string[] = [];
  const touched = new Set<string>();

  const hasFolder = (folder: string) => [...files.keys()].some((p) => p.startsWith(`${ROOT}/${folder}/`));
  const readMeta = (folder: string): Meta | undefined => {
    const text = files.get(metaFile(folder));
    return text === undefined ? undefined : (JSON.parse(text) as Meta);
  };

  const addToMeta = (folder: string, name: string, after?: string) => {
    const meta = readMeta(folder);
    // Without a pages list, Fumadocs already shows every file in the folder.
    if (!meta?.pages || meta.pages.includes(name)) return;
    const at = after ? meta.pages.indexOf(split(pageId(after)).name) : -1;
    if (after && at < 0) warnings.push(`"${after}" is not in ${metaFile(folder)}; "${name}" was added last`);
    meta.pages.splice(at < 0 ? meta.pages.length : at + 1, 0, name);
    files.set(metaFile(folder), formatMeta(meta));
  };

  const removeFromMeta = (folder: string, name: string) => {
    const meta = readMeta(folder);
    if (!meta?.pages?.includes(name)) return;
    meta.pages = meta.pages.filter((p) => p !== name);
    files.set(metaFile(folder), formatMeta(meta));
  };

  const ensureFolder = (folder: string, title?: string) => {
    if (!folder || hasFolder(folder)) return;
    const { folder: parent, name } = split(folder);
    ensureFolder(parent);
    const fallback = name.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
    files.set(metaFile(folder), formatMeta({ title: title ?? fallback, pages: [] }));
    addToMeta(parent, name);
  };

  for (const change of changes) {
    try {
      const id = change.action === "create" ? pageId(change.path) : (resolvePage(files, change.path) ?? pageId(change.path));
      const file = pageFile(id);
      const { folder, name } = split(id);
      const current = files.get(file);

      if (change.action === "create") {
        if (current !== undefined) throw new Error("page already exists; use edit or replace");
        if (!change.content) throw new Error("create needs content");
        ensureFolder(folder, change.folder_title);
        files.set(file, change.content);
        addToMeta(folder, name, change.after);
        touched.add(id);
        continue;
      }

      if (current === undefined) throw new Error("page does not exist; check docs_list");

      if (change.action === "replace") {
        if (!change.content) throw new Error("replace needs content");
        files.set(file, change.content);
        touched.add(id);
      } else if (change.action === "edit") {
        if (!change.edits?.length) throw new Error("edit needs edits");
        let text = current;
        for (const { old_text, new_text } of change.edits) {
          const count = old_text ? text.split(old_text).length - 1 : 0;
          if (count !== 1) {
            throw new Error(`old_text must match exactly once, matched ${count} times: ${JSON.stringify(old_text.slice(0, 80))}`);
          }
          text = text.replace(old_text, () => new_text);
        }
        files.set(file, text);
        touched.add(id);
      } else {
        files.delete(file);
        touched.delete(id);
        removeFromMeta(folder, name);
        const left = [...files.keys()].filter((p) => p.startsWith(`${ROOT}/${folder}/`));
        if (folder && left.length === 1 && left[0] === metaFile(folder)) {
          files.delete(metaFile(folder));
          const up = split(folder);
          removeFromMeta(up.folder, up.name);
        }
      }
    } catch (e) {
      errors.push(`${change.path}: ${(e as Error).message}`);
    }
  }

  for (const id of touched) {
    const text = files.get(pageFile(id))!;
    for (const problem of await validateMdx(text)) errors.push(`${id}: ${problem}`);
    for (const secret of findNewSecrets(text, before.get(pageFile(id)))) {
      errors.push(`${id}: looks like a real ${secret}; the docs repo is public, use a placeholder`);
    }
    const { folder } = split(id);
    if (folder && !files.has(pageFile(`${folder}/index`))) {
      warnings.push(`${folder} has no index page, so /docs/${folder} will be a 404`);
    }
  }

  const additions = new Map([...files].filter(([p, text]) => before.get(p) !== text));
  const deletions = [...before.keys()].filter((p) => !files.has(p));

  // Broken links: in pages this change wrote, or pointing at pages it removed.
  const removed = new Set(deletions);
  for (const [path, text] of files) {
    if (!path.endsWith(".mdx")) continue;
    for (const [, target] of text.matchAll(/(?:\]\(|href=")\/docs\/([a-z0-9/-]+)/g)) {
      const id = target!.replace(/\/+$/, "");
      const candidates = [pageFile(id), pageFile(`${id}/index`)];
      if (candidates.some((c) => files.has(c))) continue;
      if (additions.has(path) || candidates.some((c) => removed.has(c))) {
        warnings.push(`${path} links to /docs/${id}, which does not exist`);
      }
    }
  }

  if (!errors.length && !additions.size && !deletions.length) errors.push("these changes do not alter anything");
  return { additions, deletions, errors, warnings: [...new Set(warnings)] };
}

export function renderDiff(before: Files, plan: Plan): string {
  return [...plan.additions.keys(), ...plan.deletions]
    .sort()
    .map((path) => {
      const old = before.get(path);
      const next = plan.additions.get(path);
      return createTwoFilesPatch(
        old === undefined ? "/dev/null" : `a/${path}`,
        next === undefined ? "/dev/null" : `b/${path}`,
        old ?? "",
        next ?? "",
      ).replace(/^=+\n/, "");
    })
    .join("\n");
}
