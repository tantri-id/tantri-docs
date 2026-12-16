import { compile } from "@mdx-js/mdx";
import remarkGfm from "remark-gfm";
import { bundledLanguages, bundledLanguagesAlias } from "shiki/langs";
import { parse as parseYaml } from "yaml";

/** Components available in every page without an import (src/mdx-components.tsx). */
const GLOBAL_COMPONENTS = new Set([
  "Callout",
  "Card",
  "Cards",
  "CodeBlockTab",
  "CodeBlockTabs",
  "CodeBlockTabsList",
  "CodeBlockTabsTrigger",
  "Tab",
  "Tabs",
]);

const ALLOWED_IMPORT = /^(fumadocs-ui|fumadocs-core|lucide-react|react|next)(\/|$)/;

const PLAIN_LANGUAGES = new Set([
  "text",
  "txt",
  "plain",
  "plaintext",
  "ansi",
  "package-install",
]);

const SECRET_PATTERNS: [string, RegExp][] = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/g],
  ["JWT", /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}/g],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/g],
  ["AWS access key", /\bAKIA[A-Z0-9]{16}\b/g],
  ["Google API key", /\bAIza[\w-]{30,}/g],
  ["Xendit key", /\bxnd_[a-z]+_[A-Za-z0-9]{20,}/g],
  ["API secret key", /\bsk[-_][A-Za-z0-9_-]{20,}/g],
  ["database URL with password", /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s:/@]*:[^\s@<>{}[\]$*]+@(?!localhost|127\.0\.0\.1)/g],
];

interface MdNode {
  type: string;
  lang?: string | null;
  children?: MdNode[];
  data?: { estree?: { body: { type: string; source?: { value?: unknown } | null }[] } };
}

/** Secrets present in `after` that were not already in `before`. */
export function findNewSecrets(after: string, before = ""): string[] {
  return SECRET_PATTERNS.filter(([, re]) =>
    [...after.matchAll(re)].some(([match]) => !before.includes(match)),
  ).map(([name]) => name);
}

/** Returns the problems that would break the docs build or page render. */
export async function validateMdx(source: string): Promise<string[]> {
  // Like gray-matter on the site, the first line starting with --- closes the block.
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!fm) return ["missing frontmatter block (--- title / description ---)"];

  const errors: string[] = [];
  try {
    const data = parseYaml(fm[1]!) as Record<string, unknown> | null;
    for (const key of ["title", "description"]) {
      const value = data?.[key];
      if (typeof value !== "string" || !value.trim()) {
        errors.push(`frontmatter "${key}" must be a non-empty string`);
      }
    }
  } catch (e) {
    errors.push(`invalid frontmatter YAML: ${(e as Error).message}`);
  }

  // Blank the frontmatter but keep its lines, so MDX error positions stay correct.
  const body = fm[0].replace(/[^\n]/g, "") + source.slice(fm[0].length);
  const imports = new Set<string>();
  const languages = new Set<string>();
  const collect = () => (tree: unknown) => {
    const visit = (node: MdNode) => {
      if (node.type === "code" && node.lang) languages.add(node.lang);
      if (node.type === "mdxjsEsm") {
        for (const statement of node.data?.estree?.body ?? []) {
          if (typeof statement.source?.value === "string") imports.add(statement.source.value);
        }
      }
      node.children?.forEach(visit);
    };
    visit(tree as MdNode);
  };

  try {
    const compiled = String(await compile(body, { remarkPlugins: [remarkGfm, collect] }));
    const missing = new Set(
      [...compiled.matchAll(/_missingMdxReference\("([^"]+)"/g)]
        .map((m) => m[1]!)
        .filter((name) => !GLOBAL_COMPONENTS.has(name)),
    );
    for (const name of missing) errors.push(`component <${name}> is used but not imported`);
  } catch (e) {
    const err = e as Error & { line?: number; column?: number; reason?: string };
    errors.push(`MDX syntax error at ${err.line ?? "?"}:${err.column ?? "?"}: ${err.reason ?? err.message}`);
  }

  for (const name of imports) {
    if (!ALLOWED_IMPORT.test(name)) errors.push(`import from "${name}" is not available in the docs site`);
  }
  for (const lang of languages) {
    const id = lang.toLowerCase();
    if (!(id in bundledLanguages) && !(id in bundledLanguagesAlias) && !PLAIN_LANGUAGES.has(id)) {
      errors.push(`unknown code block language "${lang}" (use "text" if none fits)`);
    }
  }
  return errors;
}
