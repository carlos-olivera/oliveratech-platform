export const KB_KINDS = ['policy', 'faq', 'script', 'product_sheet', 'contract_summary'] as const;
export type KbKind = (typeof KB_KINDS)[number];
export type KbStatus = 'draft' | 'active' | 'retired';

/** Normative facts must be scalars; they are versioned with the document that states them. */
export type KbFactValue = string | number | boolean;

export interface KbDocumentInput {
  docId: string;
  kind: KbKind;
  title: string;
  locale: string;
  productType: string | null;
  /** Policy key (e.g. `refunds`) for `get_policy` lookups; only for kind=policy. */
  policyKey: string | null;
  sourceRef: string;
  validFrom: Date | null;
  facts: Record<string, KbFactValue>;
  content: string;
}

export interface KbDocument extends Omit<KbDocumentInput, 'validFrom'> {
  id: string;
  version: number;
  status: KbStatus;
  validFrom: Date;
  validTo: Date | null;
  publishedBy: string;
  contentHash: string;
  /** Model that produced the chunk embeddings; a model change triggers re-embedding on sync. */
  embeddingModel: string;
  syncSource: string | null;
  createdAt: Date;
}

export interface KbChunk {
  id: string;
  documentId: string;
  chunkIndex: number;
  text: string;
  embedding: number[];
  embeddingModel: string;
}

export interface KbCandidate {
  chunk: Omit<KbChunk, 'embedding'>;
  document: KbDocument;
  /** Cosine similarity in [-1, 1]. */
  vectorScore: number;
  /** Full-text rank (adapter-specific scale, used only for ordering). */
  textRank: number;
}

export interface KbSearchFilter {
  asOf: Date;
  productType: string | null;
  locale: string | null;
}

export interface Citation {
  doc_id: string;
  version: number;
  chunk_id: string;
  title: string;
  kind: KbKind;
  product_type: string | null;
  valid_from: string;
  valid_to: string | null;
  content_hash: string;
}
