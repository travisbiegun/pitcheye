export default async function ListingPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const id = (params as unknown as { id: string }).id;
  const tab = (searchParams as unknown as { tab?: string }).tab;
  return <div>{id} {tab}</div>;
}
