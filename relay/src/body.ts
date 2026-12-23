/**
 * The request body as text, or null as soon as it is known to be longer than `maxBytes`, so an oversize
 * body is never held whole in memory. Routes whose limit counts characters pass three bytes per character.
 */
export async function readText(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get('Content-Length') ?? 0) > maxBytes) return null;
  if (!req.body) return '';
  const reader = (req.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}
