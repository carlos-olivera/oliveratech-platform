/** Deterministic or remote text embeddings for the knowledge base. */
export interface EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<number[][]>;
}

/** DNS lookups used by product eligibility checks (pluggable so tests never touch the network). */
export interface DnsResolver {
  resolveMx(domain: string): Promise<string[]>;
  resolveTxt(domain: string): Promise<string[]>;
  resolveNs(domain: string): Promise<string[]>;
}
