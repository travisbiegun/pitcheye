// BUG: mobile Expo code reads NEXT_PUBLIC_* instead of EXPO_PUBLIC_* (undefined in Expo bundles)
export const apiConfig = {
  baseUrl: process.env.NEXT_PUBLIC_API_URL ?? '',
  clerkKey: process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY ?? '',
};
