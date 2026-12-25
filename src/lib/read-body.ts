/*
 * Reads a JSON body up to a size limit. One server answers everybody, so one
 * huge body would hold up all of them.
 */
const TOO_LARGE_TEXT = "This is too long to send, so please shorten it and try again.";

/** Null when the body is longer than `maxBytes`. */
async function readBytes(req: Request, maxBytes: number): Promise<Uint8Array | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = req.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    // Counted too, because a chunked body has no content-length.
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {}); // the answer must not wait for this
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** `tooLarge` is the finished answer 413. Without it, a missing `json` means that the body is not valid JSON. */
export async function readBody(
  req: Request,
  maxBytes: number,
): Promise<{ json?: unknown; tooLarge?: Response }> {
  try {
    const bytes = await readBytes(req, maxBytes);
    if (!bytes) return { tooLarge: Response.json({ error: TOO_LARGE_TEXT }, { status: 413 }) };
    return { json: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return {};
  }
}
