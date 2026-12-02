'use client';
import { useUser } from '@clerk/nextjs';

export function AdminApprovePanel({ listingId }: { listingId: string }) {
  const { user } = useUser();
  if (user?.publicMetadata?.role !== 'admin') return null;

  async function approve() {
    await fetch('/api/admin/approve', {
      method: 'POST',
      body: JSON.stringify({ listingId }),
    });
  }
  return <button onClick={approve}>Approve</button>;
}
