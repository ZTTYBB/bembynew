import { computed, ref } from 'vue';

export type InterfaceMode = 'classic' | 'workbench';
export const INTERFACE_MODE_KEY = 'bemby:interfaceMode';
/** The workbench is the default interface; the classic table stays a remembered opt-out. */
export const DEFAULT_INTERFACE_MODE: InterfaceMode = 'workbench';

export function readInterfaceMode(storage?: Pick<Storage, 'getItem'>): InterfaceMode {
  try {
    const value = (storage ?? window.localStorage).getItem(INTERFACE_MODE_KEY);
    return value === 'classic' ? 'classic' : DEFAULT_INTERFACE_MODE;
  } catch {
    return DEFAULT_INTERFACE_MODE;
  }
}

const mode = ref<InterfaceMode>(readInterfaceMode());
export function setInterfaceMode(value: InterfaceMode): void {
  mode.value = value;
  try { window.localStorage.setItem(INTERFACE_MODE_KEY, value); } catch { /* Storage is optional. */ }
}
export function syncInterfaceMode(event: StorageEvent): void {
  if (event.key === INTERFACE_MODE_KEY || event.key === null) mode.value = readInterfaceMode();
}
export function useInterfaceMode() {
  return { interfaceMode: computed(() => mode.value), setInterfaceMode };
}
