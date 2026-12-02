import { clerkMiddleware } from '@clerk/nextjs/server';

export default clerkMiddleware((auth) => {
  const { userId } = auth();
  if (!userId) auth().protect();
});
