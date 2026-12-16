# Tantri Docs MCP

MCP server so AI assistants (Claude Code, Cursor, etc.) can update [Tantri Docs](https://developer-docs.tantri.id) from any Tantri repo: after the backend changes an API, after the frontend ships a feature, and so on.

Every update goes to a branch and a **pull request**. Nothing is written to `main` directly.

## Setup

Needs [Bun](https://bun.sh), write access to `tantri-id/tantri-docs`, and a GitHub login: either `gh auth login`, or a `GITHUB_TOKEN` with contents and pull request write access.

```bash
git clone git@github.com:tantri-id/tantri-docs.git
cd tantri-docs/mcp
bun install
```

**Claude Code** (run inside `tantri-docs/mcp`; `-s user` makes it available in all your repos):

```bash
claude mcp add tantri-docs -s user -- bun "$PWD/src/index.ts"
```

**Cursor and other clients:**

```json
{
  "mcpServers": {
    "tantri-docs": {
      "command": "bun",
      "args": ["/absolute/path/to/tantri-docs/mcp/src/index.ts"]
    }
  }
}
```

Docs are read from GitHub, so the clone only needs a `git pull` when the server itself changes.

## Usage

In the repo you worked on, ask for example:

- "Update Tantri Docs for the refund endpoint I just added"
- "Feature reservasi di cashier sudah selesai, update docs-nya"
- "Update https://developer-docs.tantri.id/docs/be/order-api/get-order, response-nya berubah"

In Claude Code, `/mcp__tantri-docs__update_docs` documents the current branch.

## Tools

| Tool | Purpose |
| --- | --- |
| `docs_list` | List pages, optionally per section |
| `docs_search` | Search text in all pages |
| `docs_read` | Read the MDX of pages |
| `docs_preview` | Validate changes and show the diff, without publishing |
| `docs_submit` | Commit to a branch and open (or extend) a pull request |

Before anything is submitted the server checks frontmatter, MDX syntax, imports, components, code block languages and common secret formats. It also keeps `meta.json` in sync when pages are created or deleted.

The secret check only knows common formats. This repo is public, so still review each diff for private data.

## Development

```bash
bun test
bun run typecheck
```
