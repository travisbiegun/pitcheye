import * as WebBrowser from 'expo-web-browser';
import * as AuthSession from 'expo-auth-session';
import { useOAuth } from '@clerk/clerk-expo';

WebBrowser.maybeCompleteAuthSession();

export function OAuthButton() {
  const { startOAuthFlow } = useOAuth({ strategy: 'oauth_google' });
  async function onPress() {
    const redirectUrl = AuthSession.makeRedirectUri();
    await startOAuthFlow({ redirectUrl });
  }
  return <button onClick={onPress}>Continue with Google</button>;
}
