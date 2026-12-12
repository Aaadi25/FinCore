/** Liveness for container / Render health checks. */
export function GET() {
  return Response.json({ status: 'ok', service: 'fincore-web' });
}
