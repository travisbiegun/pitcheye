import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';

const url = 'postgresql://postgres:secret@aws-0-us-west-2.pooler.supabase.com:6543/postgres';
const client = postgres(url, { max: 10, prepare: false });

export const db = drizzle(client);
