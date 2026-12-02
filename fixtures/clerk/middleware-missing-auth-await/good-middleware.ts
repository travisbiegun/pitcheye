import { clerkMiddleware } from '@clerk/nextjs/server';

export default clerkMiddleware(async (auth) => {
  const { userId } = await auth();
  if (!userId) await auth.protect();
});
