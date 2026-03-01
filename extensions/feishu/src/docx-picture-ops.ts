import type * as Lark from "@larksuiteoapi/node-sdk";
import { MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH } from "./docx-table-ops.js";

/**
 * Read image pixel width from a PNG or JPEG buffer without external
 * dependencies. Returns null for unsupported or malformed inputs.
 *
 * PNG: width is a big-endian uint32 at byte offset 16 (inside the IHDR chunk).
 * JPEG: scan for the first SOF0–SOF3 marker (0xFF 0xC0–0xC3) and read the
 *       width field at marker_offset + 7 (big-endian uint16).
 */
export function getImageWidth(buf: Buffer): number | null {
  // PNG signature: 8 bytes, then IHDR: 4-byte length, 4-byte "IHDR", 4-byte width
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return buf.readUInt32BE(16);
  }
  // JPEG: starts with 0xFF 0xD8; scan segments for SOF0–SOF3
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 8 < buf.length) {
      if (buf[i] !== 0xff) break;
      const marker = buf[i + 1];
      if (marker >= 0xc0 && marker <= 0xc3) {
        // SOF layout: 0xFF marker(1) marker_id(1) length(2) precision(1) height(2) width(2)
        return buf.readUInt16BE(i + 7);
      }
      // Each segment: marker(2) + length field (includes itself, excludes marker)
      const segLen = buf.readUInt16BE(i + 2);
      i += 2 + segLen;
    }
  }
  return null;
}

// Column-width bounds used when patching table column width after image upload.
export const MIN_COLUMN_WIDTH = 50;
export const MAX_COLUMN_WIDTH = 400;

/**
 * After inserting an image block, update its parent table column width based
 * on the image's pixel width (capped at MAX_COLUMN_WIDTH).  This prevents the
 * Feishu default of 100 px per column from squashing images.
 *
 * Traverses the parent chain of `imageBlockId` (up to 5 levels) looking for a
 * table-cell block (type 32) whose parent is a table block (type 31).  Uses
 * `childrenOf` to determine the column index within the table.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- SDK block types */
export async function patchTableColumnWidthForImage(
  client: Lark.Client,
  docToken: string,
  imageBlockId: string,
  imageBuffer: Buffer,
  blockMap: Map<string, any>,
  childrenOf: Map<string, string[]>,
): Promise<void> {
  /* eslint-enable @typescript-eslint/no-explicit-any */
  const imgWidth = getImageWidth(imageBuffer);
  if (!imgWidth) return; // unsupported format

  const columnWidth = Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, imgWidth));

  // Walk up parent chain to find table-cell (32) → table (31).
  let cur = blockMap.get(imageBlockId);
  let tableCell: any = null;
  for (let depth = 0; depth < 5 && cur; depth++) {
    if (cur.block_type === 32) tableCell = cur;
    if (cur.block_type === 31 && tableCell) {
      const columnSize: number = cur.table?.property?.column_size ?? 1;
      const siblings = childrenOf.get(cur.block_id) ?? [];
      const cellIdx = siblings.indexOf(tableCell.block_id);
      if (cellIdx < 0) return;
      const colIndex = cellIdx % columnSize;

      await client.docx.documentBlock.patch({
        path: { document_id: docToken, block_id: cur.block_id },
        data: { update_table_property: { column_width: columnWidth, column_index: colIndex } },
      });
      return;
    }
    cur = cur.parent_id ? blockMap.get(cur.parent_id) : undefined;
  }
}
