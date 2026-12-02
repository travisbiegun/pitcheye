const API_BASE = process.env.EXPO_PUBLIC_API_URL;

export async function fetchListings() {
  if (!API_BASE) throw new Error('Missing EXPO_PUBLIC_API_URL');
  const res = await fetch(`${API_BASE}/api/trpc/listing.list`);
  return res.json();
}
