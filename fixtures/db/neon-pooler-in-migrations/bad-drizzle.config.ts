import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  schema: './src/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: 'postgresql://user:pass@ep-cool-pine-123456-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require',
  },
});
