import type { ExportFormat, Revision } from '@tilde/protocol';
import type { TildeTransport } from './transport.js';

export interface CollectExportOptions {
  conversationId: string;
  format: ExportFormat;
  includeTools: boolean;
}

export interface CollectedExport {
  text: string;
  revision: Revision;
  filename: string;
  mimeType: string;
}

/**
 * Fetches all bounded pages of a pinned conversation export from the daemon via WebSocket
 * and assembles them client-side for browser download. Never sends destination paths.
 */
export async function collectExportPages(
  transport: TildeTransport,
  options: CollectExportOptions,
): Promise<CollectedExport> {
  const chunks: string[] = [];
  let cursor: string | undefined;
  let pinnedRevision: Revision | undefined;

  while (true) {
    const page = await transport.call('exports.page', {
      conversationId: options.conversationId,
      format: options.format,
      includeTools: options.includeTools,
      ...(cursor !== undefined ? { cursor } : {}),
    });

    if (pinnedRevision !== undefined && page.revision !== pinnedRevision) {
      throw new Error('Conversation changed during export; please try exporting again.');
    }
    pinnedRevision = page.revision;
    chunks.push(page.text);

    if (!page.next) {
      break;
    }
    cursor = page.next;
  }

  const safeId = options.conversationId.replace(/[^A-Za-z0-9_-]/g, '_');
  const ext = options.format === 'json' ? 'json' : 'md';
  return {
    text: chunks.join(''),
    revision: pinnedRevision ?? '',
    filename: `tilde-conversation-${safeId}.${ext}`,
    mimeType:
      options.format === 'json'
        ? 'application/json; charset=utf-8'
        : 'text/markdown; charset=utf-8',
  };
}

/**
 * Triggers a client-side Blob download in the browser (never writes to server paths).
 */
export function triggerBrowserDownload(
  doc: Document,
  win: Window | undefined,
  exported: Pick<CollectedExport, 'text' | 'filename' | 'mimeType'>,
): boolean {
  const urlApi =
    (win as unknown as { URL?: typeof URL } | undefined)?.URL ??
    (typeof URL !== 'undefined' ? URL : undefined);
  if (!urlApi || typeof urlApi.createObjectURL !== 'function' || typeof Blob === 'undefined') {
    return false;
  }
  const blob = new Blob([exported.text], { type: exported.mimeType });
  const objectUrl = urlApi.createObjectURL(blob);
  try {
    const anchor = doc.createElement('a');
    anchor.setAttribute('href', objectUrl);
    anchor.setAttribute('download', exported.filename);
    anchor.click();
    return true;
  } finally {
    urlApi.revokeObjectURL?.(objectUrl);
  }
}
