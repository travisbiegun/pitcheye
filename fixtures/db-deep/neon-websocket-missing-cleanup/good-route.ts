import { Pool } from '@neondatabase/serverless';

export default {
  async fetch(_req: Request, env: { DATABASE_URL: string }, ctx: { waitUntil(p: Promise<unknown>): void }) {
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    const { rows } = await pool.query('SELECT NOW()');
    ctx.waitUntil(pool.end());
    return Response.json({ rows });
  },
};
