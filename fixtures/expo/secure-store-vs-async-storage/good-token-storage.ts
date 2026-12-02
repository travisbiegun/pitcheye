import * as SecureStore from 'expo-secure-store';

export async function saveAuthToken(accessToken: string) {
  await SecureStore.setItemAsync('clerk_session_token', accessToken);
}

export async function getAuthToken() {
  return SecureStore.getItemAsync('clerk_session_token');
}
