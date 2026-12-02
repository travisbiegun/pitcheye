export async function fetchListings() {
  const res = await fetch('http://localhost:3000/api/trpc/listing.list');
  return res.json();
}
