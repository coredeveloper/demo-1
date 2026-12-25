/* Stub. The check script runs first. */
export const MAX_QUESTIONS = 0;
export async function readAnswer() {
  return { text: "", pieces: 0, seconds: 0, finishReason: null, errors: [] };
}
export function judge() {
  return [];
}
export function limitIn() {
  return null;
}
export async function startFakeServer() {
  const { createServer } = await import("node:http");
  const server = createServer((_, res) => res.writeHead(501).end());
  await new Promise((done) => server.listen(0, "127.0.0.1", () => done()));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((done) => server.close(() => done())),
  };
}
