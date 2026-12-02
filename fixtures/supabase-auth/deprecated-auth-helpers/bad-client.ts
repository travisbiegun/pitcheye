import { createServerComponentClient } from '@supabase/auth-helpers-nextjs';
import { cookies } from 'next/headers';

export function getSupabase() {
  return createServerComponentClient({ cookies });
}
