import { Pool } from '@neondatabase/serverless';

export default {
  async fetch(_req: Request, env: { DATABASE_URL: string }) {
    const pool = new Pool({ connectionString: env.DATABASE_URL });
    const { rows } = await pool.query('SELECT NOW()');
    return Response.json({ rows });
  },
};
