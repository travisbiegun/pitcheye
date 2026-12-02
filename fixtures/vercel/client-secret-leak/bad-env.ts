export const stripeConfig = {
  secret: process.env.NEXT_PUBLIC_STRIPE_SECRET_KEY!,
  resend: process.env.NEXT_PUBLIC_RESEND_API_KEY!,
};
