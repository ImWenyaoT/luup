import { defineTool } from "eve/tools";
import { z } from "zod";
import { withAssignment } from "./assignment.ts";

export const documentSchema = z
  .object({
    name: z.string().trim().min(1).max(250),
    pages: z.array(z.string().max(500000)).min(1).max(400),
  })
  .refine((doc) => doc.pages.some((page) => page.trim()) && doc.pages.reduce((n, p) => n + p.length, 0) <= 500000);
export type ResearchDocument = z.infer<typeof documentSchema>;
export const documentsSchema = z
  .array(documentSchema)
  .max(4)
  .refine(
    (docs) => docs.reduce((n, doc) => n + doc.pages.reduce((count, page) => count + page.length, 0), 0) <= 750000,
  );

export const searchDocumentPages = defineTool({
  description:
    "Find page numbers containing one short literal phrase. Try terms in the document's language. You can always read a page directly.",
  inputSchema: z.object({ phrase: z.string().trim().min(1).max(180) }),
  execute: ({ phrase }, ctx) =>
    withAssignment("documents", ctx, ({ store, ticketId }) => {
      const documents = store.getResearchDocuments(ticketId);
      const matches = documents
        .flatMap((doc, i) =>
          doc.pages.flatMap((text, j) => {
            const index = text.toLowerCase().indexOf(phrase.toLowerCase());
            return index < 0
              ? []
              : [
                  {
                    document: i + 1,
                    page: j + 1,
                    offset: Math.max(0, index - 450),
                  },
                ];
          }),
        )
        .slice(0, 30);
      return {
        matches,
        guidance: matches.length
          ? "Read a matching page at its offset using read_document_page to get the text and citation."
          : "No literal match. Read a page directly to identify the terminology.",
      };
    }),
});
export const readDocumentPage = defineTool({
  description:
    "Read original text from a physical page (numbering starts at 1); returns a citation. Use nextOffset to continue long pages.",
  inputSchema: z.object({
    document: z.number().int().min(1),
    page: z.number().int().min(1),
    offset: z.number().int().nonnegative().optional(),
  }),
  execute: ({ document, page, offset = 0 }, ctx) =>
    withAssignment("documents", ctx, ({ store, ticketId, freeze }) => {
      const documents = store.getResearchDocuments(ticketId);
      const doc = documents[document - 1],
        text = doc?.pages[page - 1];
      if (!doc || !text || offset >= text.length) return { error: "Page or offset unavailable" };
      const excerpt = text.slice(offset, offset + 2800);
      if (!excerpt.trim()) return { error: "No readable text in this section" };
      const evidenceId = "doc_" + document + "_p" + page + "_" + offset;
      const title = doc.name + " · 第 " + page + " 页";
      freeze(
        {
          source: "document",
          title,
          locator: title + " · " + offset,
          query: "",
          url: null,
          summary: excerpt,
        },
        evidenceId,
      );
      return {
        evidence_id: evidenceId,
        filename: doc.name,
        page,
        text: excerpt,
        nextOffset: offset + excerpt.length < text.length ? offset + excerpt.length : null,
      };
    }),
});
