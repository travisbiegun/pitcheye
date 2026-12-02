import { UserButton, UserProfile } from '@clerk/nextjs';

export function TopNav() {
  return (
    <UserButton>
      <UserProfile.Page label="Billing" url="billing" labelIcon={<span>$</span>}>
        <div>Billing settings</div>
      </UserProfile.Page>
    </UserButton>
  );
}
