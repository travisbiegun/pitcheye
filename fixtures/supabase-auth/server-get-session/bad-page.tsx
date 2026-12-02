import { createClient } from '@/lib/supabase/server';

export default async function DashboardPage() {
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session?.user) return <div>Sign in required</div>;
  return <div>Welcome {session.user.email}</div>;
}
