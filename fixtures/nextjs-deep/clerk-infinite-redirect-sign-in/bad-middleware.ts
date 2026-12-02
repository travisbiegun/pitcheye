import { clerkMiddleware, createRouteMatcher } from '@clerk/nextjs/server';

// BUG: carves out webhooks, but forgets /sign-in and /sign-up -> infinite redirect loop
const isPublicRoute = createRouteMatcher([
  '/api/webhooks(.*)',
  '/api/uploadthing(.*)',
  '/api/inngest(.*)',
  '/.well-known(.*)',
]);

export default clerkMiddleware(async (auth, req) => {
  if (!isPublicRoute(req)) {
    await auth.protect();
  }
});

export const config = { matcher: ['/((?!_next|.*\\..*).*)', '/'] };
