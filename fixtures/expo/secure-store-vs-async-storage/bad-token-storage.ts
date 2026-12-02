import AsyncStorage from '@react-native-async-storage/async-storage';

export async function saveAuthToken(accessToken: string) {
  await AsyncStorage.setItem('clerk_session_token', accessToken);
}

export async function getAuthToken() {
  return AsyncStorage.getItem('clerk_session_token');
}
