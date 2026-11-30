/** Only recognized PDF bytes can become an inline response in the UI origin. */
export async function inlinePdf(response: Response): Promise<Response> {
  const rejection = (message: string, status: number) =>
    new Response(message, {
      status,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  if (response.status !== 200 || !response.body) {
    response.body?.cancel().catch(() => {});
    return rejection(
      "Unable to load this PDF.",
      response.status >= 400 ? response.status : 502,
    );
  }
  const reader = response.body.getReader();
  const signature = new TextEncoder().encode("%PDF-");
  const read: Uint8Array[] = [];
  let offset = 0;
  while (offset < signature.length) {
    const { done, value } = await reader.read();
    if (
      done ||
      value
        .subarray(0, signature.length - offset)
        .some((byte, i) => byte !== signature[offset + i])
    ) {
      // The cache may still be draining the other branch of this stream.
      reader.cancel().catch(() => {});
      return rejection("This attachment is not a PDF.", 415);
    }
    read.push(value);
    offset += value.length;
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const buffered = read.shift();
      if (buffered) controller.enqueue(buffered);
      else {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      }
    },
    cancel: () => reader.cancel(),
  });
  const headers = new Headers({
    "Content-Type": "application/pdf",
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  const length = response.headers.get("Content-Length");
  if (length && !response.headers.has("Content-Encoding"))
    headers.set("Content-Length", length);
  return new Response(body, { headers });
}
