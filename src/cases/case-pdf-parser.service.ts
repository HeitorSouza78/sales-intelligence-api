import { BadRequestException, Injectable } from '@nestjs/common';
import { extractText } from 'unpdf';

export interface ExtractedPdfPage {
  pageNumber: number;
  text: string;
}

export interface ParsedPdfResult {
  pageCount: number;
  pages: ExtractedPdfPage[];
  combinedText: string;
  isScanned: boolean;
  avgCharsPerPage: number;
}

export interface PdfTextChunk {
  pageNumber: number;
  chunkIndex: number;
  content: string;
}

const PDF_MAGIC = Buffer.from('%PDF-', 'ascii');
const MIN_AVG_CHARS_PER_PAGE = 100;
const MIN_TOTAL_CHARS = 120;

export function normalizeLegalTextForMatch(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Valida deterministicamente se um excerpt citado pela IA possui >= 70% de
 * sobreposição de tokens normalizados com o texto real da página indicada.
 */
export function isExcerptAnchoredInPage(
  excerpt: string,
  pageText: string,
): boolean {
  const normExcerpt = normalizeLegalTextForMatch(excerpt);
  const normPage = normalizeLegalTextForMatch(pageText);
  if (!normExcerpt || !normPage) return false;
  if (normPage.includes(normExcerpt)) return true;

  const excerptTokens = normExcerpt
    .split(' ')
    .filter((tok) => tok.length >= 2);
  if (excerptTokens.length === 0) return false;

  const pageTokenSet = new Set(
    normPage.split(' ').filter((tok) => tok.length >= 2),
  );
  let matched = 0;
  for (const tok of excerptTokens) {
    if (pageTokenSet.has(tok)) matched += 1;
  }
  return matched / excerptTokens.length >= 0.7;
}

@Injectable()
export class CasePdfParserService {
  hasPdfMagicBytes(buffer: Buffer): boolean {
    if (!buffer || buffer.length < PDF_MAGIC.length) return false;
    return buffer.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
  }

  async parsePdfBuffer(buffer: Buffer): Promise<ParsedPdfResult> {
    if (!this.hasPdfMagicBytes(buffer)) {
      throw new BadRequestException(
        'Arquivo inválido: assinatura %PDF- não encontrada. Envie um arquivo PDF válido.',
      );
    }

    let extracted: { totalPages: number; text: string[] };
    try {
      const result = await extractText(new Uint8Array(buffer), {
        mergePages: false,
      });
      const rawPages = Array.isArray(result.text)
        ? result.text
        : [String(result.text ?? '')];
      extracted = {
        totalPages: result.totalPages || rawPages.length,
        text: rawPages,
      };
    } catch (error) {
      throw new BadRequestException(
        `Não foi possível ler a estrutura deste PDF: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const pages: ExtractedPdfPage[] = extracted.text.map((raw, idx) => ({
      pageNumber: idx + 1,
      text: String(raw ?? '')
        .replace(/\r\n/g, '\n')
        .replace(/[ \t]+/g, ' ')
        .trim(),
    }));

    const pageCount = Math.max(extracted.totalPages, pages.length, 1);
    const totalChars = pages.reduce((sum, p) => sum + p.text.length, 0);
    const avgCharsPerPage = totalChars / pageCount;
    const isScanned =
      totalChars < MIN_TOTAL_CHARS || avgCharsPerPage < MIN_AVG_CHARS_PER_PAGE;

    const combinedText = pages
      .map((p) => `[[PAGE:${p.pageNumber}]]\n${p.text}`)
      .join('\n\n')
      .trim();

    return {
      pageCount,
      pages,
      combinedText,
      isScanned,
      avgCharsPerPage: Math.round(avgCharsPerPage),
    };
  }

  chunkPages(
    pages: ExtractedPdfPage[],
    chunkSize = 1000,
    overlap = 150,
  ): PdfTextChunk[] {
    const chunks: PdfTextChunk[] = [];
    const safeStep = Math.max(100, chunkSize - overlap);

    for (const page of pages) {
      const clean = page.text.trim();
      if (!clean) continue;

      let cursor = 0;
      let chunkIndex = 0;
      while (cursor < clean.length) {
        const piece = clean.slice(cursor, cursor + chunkSize).trim();
        if (piece) {
          chunks.push({
            pageNumber: page.pageNumber,
            chunkIndex,
            content: piece,
          });
          chunkIndex += 1;
        }
        if (cursor + chunkSize >= clean.length) break;
        cursor += safeStep;
      }
    }

    return chunks;
  }
}
