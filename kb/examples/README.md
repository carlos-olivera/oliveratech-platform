# Example knowledge base (FICTITIOUS)

Everything in this folder is an **EXAMPLE / FICTITIOUS** template for a made-up company called
"Example Reseller". It exists only to show the document format and to make tests and local
development work. It is not the policy of any real business.

- One markdown file per document, YAML front-matter + markdown body (see `docs/knowledge-base.md`).
- Files whose name starts with `_` and `README.md` are ignored by the loader.
- Documents must never contain prices, FX rates, fees, balances or payment status: the ingestion
  linter rejects them. Agents get figures only from tools (`get_prices`, `get_quote`, `get_order_status`).
- The real corpus lives outside git (for example a volume mounted at `kb/private/`, which is
  git-ignored) and is ingested with `pnpm kb:sync --dir <path>`.
