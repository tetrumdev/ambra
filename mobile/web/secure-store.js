// Web preview only (metro.config.js): expo-secure-store has no web module, so keep its values in localStorage.
const store = {
  get: key => { try { return localStorage.getItem(key); } catch { return null; } },
  set: (key, value) => { try { localStorage.setItem(key, value); } catch { /* private window */ } },
  remove: key => { try { localStorage.removeItem(key); } catch { /* private window */ } },
};

export const getItem = store.get;
export const setItem = store.set;
export const getItemAsync = async key => store.get(key);
export const setItemAsync = async (key, value) => store.set(key, value);
export const deleteItemAsync = async key => store.remove(key);
export const isAvailableAsync = async () => true;
export const WHEN_UNLOCKED = 0;
export const AFTER_FIRST_UNLOCK = 1;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 2;
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 3;
