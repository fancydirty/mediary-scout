/** Web-only binary read for fetch implementations that predate Response.bytes. */
export async function readResponseBytes(response: Response): Promise<Uint8Array> {
  return new Uint8Array(await response.arrayBuffer());
}
