import { createClient } from '@supabase/supabase-js';

export async function provisionBuckets() {
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  await supabase.storage.createBucket('resident-licenses-pii', { public: false });
}
