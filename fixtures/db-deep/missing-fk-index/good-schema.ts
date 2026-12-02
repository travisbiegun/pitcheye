import { index, pgTable, text, uuid } from 'drizzle-orm/pg-core';

export const orgs = pgTable('orgs', { id: uuid('id').primaryKey() });

export const listings = pgTable(
  'listings',
  {
    id: uuid('id').primaryKey(),
    orgId: uuid('org_id').notNull().references(() => orgs.id),
    title: text('title').notNull(),
  },
  (t) => [index('listings_org_id_idx').on(t.orgId)]
);
