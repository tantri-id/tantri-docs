import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Glob } from "bun";
import { ROOT, pageFile, pageId, pageIds, pageUrl, planChanges, renderDiff, resolvePage } from "../src/plan";
import { validateMdx } from "../src/validate";

const repo = join(import.meta.dir, "../..");
const docs = new Map(
  [...new Glob(`${ROOT}/**/*.{mdx,json}`).scanSync(repo)].map((p) => [p, readFileSync(join(repo, p), "utf8")]),
);
const page = (body = "Hello") => `---\ntitle: GET - Refund\ndescription: "Refund"\n---\n\n${body}\n`;
const pagesOf = (text?: string) => JSON.parse(text!).pages as string[];

test("every existing page passes validation", async () => {
  const problems: string[] = [];
  for (const id of pageIds(docs)) {
    for (const p of await validateMdx(docs.get(pageFile(id))!)) problems.push(`${id}: ${p}`);
  }
  expect(problems).toEqual([]);
});

test("page paths are normalized and cannot escape content/docs", () => {
  for (const p of ["be/cafe/index", "/docs/be/cafe/index", "content/docs/be/cafe/index.mdx", "https://developer-docs.tantri.id/docs/be/cafe/index#x"]) {
    expect(pageId(p)).toBe("be/cafe/index");
  }
  for (const p of ["../../src/app", "be/../../x", "be/Foo", "", "be//x", "be/x.ts"]) {
    expect(() => pageId(p)).toThrow();
  }
  expect(resolvePage(docs, "https://developer-docs.tantri.id/docs/be/cafe/")).toBe("be/cafe/index");
  expect(() => pageId("https://example.com/docs/be/cafe")).toThrow();
  expect(pageUrl("be/cafe/index")).toBe("https://developer-docs.tantri.id/docs/be/cafe");
  expect(pageUrl("be/order-api/get-order")).toBe("https://developer-docs.tantri.id/docs/be/order-api/get-order");
});

describe("planChanges", () => {
  test("create adds the page to meta.json at the requested place, with a minimal diff", async () => {
    const plan = await planChanges(docs, [
      { action: "create", path: "be/product/get-refund", content: page(), after: "be/product/get-one" },
    ]);
    expect(plan.errors).toEqual([]);
    expect(pagesOf(plan.additions.get(`${ROOT}/be/product/meta.json`))).toEqual([
      "index", "get-one", "get-refund", "post-product", "patch-product",
    ]);
    expect(renderDiff(docs, plan)).toContain("+++ b/content/docs/be/product/get-refund.mdx");
  });

  test("a new folder gets a meta.json and is added to its parent; deleting it undoes both", async () => {
    const plan = await planChanges(docs, [
      { action: "create", path: "be/refund-api/index", content: page(), folder_title: "Refund" },
    ]);
    expect(plan.errors).toEqual([]);
    expect(JSON.parse(plan.additions.get(`${ROOT}/be/refund-api/meta.json`)!)).toEqual({ title: "Refund", pages: ["index"] });
    expect(pagesOf(plan.additions.get(`${ROOT}/be/meta.json`)).at(-1)).toBe("refund-api");

    const after = new Map([...docs, ...plan.additions]);
    const undo = await planChanges(after, [{ action: "delete", path: "be/refund-api/index" }]);
    expect(undo.errors).toEqual([]);
    expect(undo.deletions.sort()).toEqual([`${ROOT}/be/refund-api/index.mdx`, `${ROOT}/be/refund-api/meta.json`]);
    expect(pagesOf(undo.additions.get(`${ROOT}/be/meta.json`))).not.toContain("refund-api");
  });

  test("edit must match exactly once and inserts $ literally", async () => {
    const ok = await planChanges(docs, [
      { action: "edit", path: "be/auth-api/signup", edits: [{ old_text: "# Deskripsi", new_text: "# Deskripsi\n\nHarga $& $1" }] },
    ]);
    expect(ok.errors).toEqual([]);
    expect(ok.additions.get(`${ROOT}/be/auth-api/signup.mdx`)).toContain("Harga $& $1");
    for (const old_text of ["not there", "#", ""]) {
      const bad = await planChanges(docs, [{ action: "edit", path: "be/auth-api/signup", edits: [{ old_text, new_text: "x" }] }]);
      expect(bad.errors[0]).toContain("exactly once");
    }
  });

  test.each([
    ["unclosed JSX", page("<Callout>oops"), "MDX syntax error"],
    ["bare braces", page("GET /order/{order-id:x y}"), "MDX syntax error"],
    ["missing import", page("<Steps>x</Steps>"), "<Steps> is used but not imported"],
    ["foreign import", page('import x from "axios"\n\nhi'), 'import from "axios"'],
    ["unknown language", page("```nope\nx\n```"), 'language "nope"'],
    ["no frontmatter", "# Hi", "missing frontmatter"],
    ["no description", "---\ntitle: A\n---\nhi", '"description"'],
    ["JWT", page(`\`eyJ${"a".repeat(20)}.${"b".repeat(20)}.${"c".repeat(20)}\``), "real JWT"],
    ["database password", page("`postgres://app:hunter2@db.tantri.id/app`"), "database URL"],
  ])("rejects %s", async (_name, content, message) => {
    const plan = await planChanges(docs, [{ action: "create", path: "be/cafe/x", content }]);
    expect(plan.errors.join("\n")).toContain(message);
  });

  test("rejects creating an existing page, editing a missing one, and no-ops", async () => {
    const plan = await planChanges(docs, [
      { action: "create", path: "be/cafe/index", content: page() },
      { action: "delete", path: "be/cafe/nope" },
    ]);
    expect(plan.errors).toHaveLength(2);
    const same = docs.get(pageFile("be/cafe/index"))!;
    expect((await planChanges(docs, [{ action: "replace", path: "be/cafe/index", content: same }])).errors).toHaveLength(1);
  });

  test("warns about links to missing pages", async () => {
    const plan = await planChanges(docs, [{ action: "create", path: "be/cafe/x", content: page("[a](/docs/be/nope) [b](/docs/be/cafe)") }]);
    expect(plan.warnings).toEqual([`${ROOT}/be/cafe/x.mdx links to /docs/be/nope, which does not exist`]);
  });
});
