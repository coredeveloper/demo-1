const hits = new Map<string, number>();

export function rateLimited(
  bucket: "agent" | "pair" | "teams",
  key: string,
  max: number,
  windowMs: number,
): boolean {
  const count = (hits.get(`${bucket}:${key}`) ?? 0) + 1;
  hits.set(`${bucket}:${key}`, count);
  return windowMs > 0 && count > max + 1;
}
