/**
 * Every save the app needs before a player can touch anything.
 *
 * Several actions write two of these at once (a reward touches tasks,
 * player, pet and shop; a purchase touches shop and player), so the app
 * opens only once all of them have loaded. One save failing to load holds
 * the whole app on the gentle "couldn't open" screen rather than letting a
 * half-loaded house write over the part that is missing.
 *
 * The subscription store is not here: nothing in the app imports it yet.
 */
import { usePetStore } from "./use-pet-store";
import { usePhotoStore } from "./use-photo-store";
import { usePlayerStore } from "./use-player-store";
import { useStoreStore } from "./use-store-store";
import { useTasksStore } from "./use-tasks-store";

export interface PersistedStoreHandle {
  persist: {
    hasHydrated: () => boolean;
    onFinishHydration: (fn: (state: unknown) => void) => () => void;
    rehydrate: () => Promise<void> | void;
  };
}

export const PERSISTED_STORES: readonly {
  name: string;
  store: PersistedStoreHandle;
}[] = [
  { name: "mm-player", store: usePlayerStore },
  { name: "mm-pet", store: usePetStore },
  { name: "mm-store-owned", store: useStoreStore },
  { name: "mm-tasks", store: useTasksStore },
  { name: "mm-photos", store: usePhotoStore },
];
