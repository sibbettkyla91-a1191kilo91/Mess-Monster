/**
 * The adult mood indicator on the real Home screen, driven by the real pet
 * store: each monster's own health and happiness decide its own indicator,
 * through the existing deriveMood thresholds. Nilly feeling unwell never
 * puts a sign over Luna, switching monsters never mixes them up, care that
 * lifts the mood clears the sign, and the earned room art and worn
 * accessories stay exactly as they were throughout.
 */
import { act, configure, render } from "@testing-library/react-native";
import { Image } from "react-native";

import HomeScreen from "@/app/(tabs)/index";
import { getItemArt } from "@/store/item-art";
import { MOOD_INDICATOR_DESCRIPTIONS } from "@/store/mood-indicator";
import { STAGE_SPRITES } from "@/store/monster-sprites";
import { getStoreItem } from "@/store/store-items";
import { PetSlice } from "@/store/types";
import { usePetStore } from "@/store/use-pet-store";
import { usePlayerStore } from "@/store/use-player-store";
import { useStoreStore } from "@/store/use-store-store";

jest.mock("@react-native-async-storage/async-storage", () => ({
  getItem: jest.fn().mockResolvedValue(null),
  setItem: jest.fn().mockResolvedValue(undefined),
  removeItem: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("expo-haptics", () => ({
  impactAsync: jest.fn().mockResolvedValue(undefined),
  selectionAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
}));

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), replace: jest.fn() }),
}));

jest.mock("@/utils/daily-nudge", () => ({
  requestNudgePermission: jest.fn().mockResolvedValue(false),
  rescheduleDailyNudges: jest.fn().mockResolvedValue(undefined),
}));

jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });

// The indicator is hidden from screen readers on purpose (the monster
// carries the words), so queries must include hidden elements.
configure({ defaultIncludeHiddenElements: true });

// Home renders a lot; under a loaded full-suite run the default 5 s is
// tight for a test that mounts it and flips monsters several times.
jest.setTimeout(30_000);

const CROWN = "nilly-accessory-daisy-chain-crown";
const CHOKER = "luna-accessory-spiderweb-choker";

async function flushHydration() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

type Look = {
  health: number;
  happiness: number;
  adultVariant: PetSlice["adultVariant"];
};

/** Nilly and Luna as two grown adults, each with her own mood and look. */
function seedAdults(nilly: Look, luna: Look) {
  usePlayerStore.setState({
    selectedMonster: "nilly",
    monsterName: "Moth",
    totalPoints: 100,
    spentPoints: 0,
    lastTapReactionDate: "",
    tapReactionCount: 0,
  });
  const by = usePetStore.getState().byMonster;
  const grown = (slice: PetSlice, look: Look): PetSlice => ({
    ...slice,
    ...look,
    lastSessionAt: Date.now(),
    lastCaredAt: Date.now(),
    evolutionStage: "adult",
    pendingEvolution: null,
    pendingPremiumGate: null,
  });
  usePetStore.setState({
    byMonster: { nilly: grown(by.nilly, nilly), luna: grown(by.luna, luna) },
    ...grown(by.nilly, nilly),
    pendingMilestoneBanner: null,
  });
  useStoreStore.setState({
    byMonster: {
      nilly: { owned: {}, placed: {}, equipped: { head: CROWN } },
      luna: { owned: {}, placed: {}, equipped: { neck: CHOKER } },
    },
    owned: {},
    placed: {},
    equipped: { head: CROWN },
  });
}

async function mountHome(nilly: Look, luna: Look) {
  const screen = render(<HomeScreen />);
  await act(async () => {
    await flushHydration();
  });
  act(() => seedAdults(nilly, luna));
  return screen;
}

function select(monster: "nilly" | "luna") {
  act(() => {
    usePlayerStore.setState({ selectedMonster: monster });
  });
}

const sources = (screen: ReturnType<typeof render>) =>
  screen.UNSAFE_getAllByType(Image).map((i) => i.props.source);

const spoken = (screen: ReturnType<typeof render>): string | undefined =>
  screen.getByLabelText(/^Care for /).props.accessibilityValue?.text;

const sad = (s: ReturnType<typeof render>) =>
  s.queryByTestId("mood-indicator-sad");
const unwell = (s: ReturnType<typeof render>) =>
  s.queryByTestId("mood-indicator-unwell");

// Average of health and happiness, through the existing deriveMood bands:
// ≥75 thriving · ≥55 happy · ≥35 neutral · ≥15 sad · below that sick.
const SICK = { health: 10, happiness: 10 };
const SAD = { health: 25, happiness: 25 };
const THRIVING = { health: 90, happiness: 90 };

describe("adult mood indicator on Home", () => {
  it("keeps Nilly's and Luna's moods apart, each over her own earned look", async () => {
    const screen = await mountHome(
      { ...SICK, adultVariant: "kitchen" },
      { ...THRIVING, adultVariant: "bedroom" },
    );

    // Nilly, unwell, in her kitchen look, still wearing her crown.
    expect(unwell(screen)).toBeTruthy();
    expect(sad(screen)).toBeNull();
    expect(spoken(screen)).toBe(MOOD_INDICATOR_DESCRIPTIONS.unwell);
    expect(sources(screen)).toContain(STAGE_SPRITES.nilly.adult_kitchen);
    expect(sources(screen)).toContain(
      getItemArt(getStoreItem(CROWN)?.assetKey),
    );

    // Luna is thriving: no sign, her bedroom look, her choker.
    select("luna");
    expect(unwell(screen)).toBeNull();
    expect(sad(screen)).toBeNull();
    expect(spoken(screen)).toBeUndefined();
    expect(sources(screen)).toContain(STAGE_SPRITES.luna.adult_bedroom);
    expect(sources(screen)).toContain(
      getItemArt(getStoreItem(CHOKER)?.assetKey),
    );

    // And back: Nilly's sign is still hers, untouched by the visit.
    select("nilly");
    expect(unwell(screen)).toBeTruthy();
    expect(usePetStore.getState().byMonster.luna.health).toBe(90);
    expect(usePetStore.getState().byMonster.nilly.health).toBe(10);
  });

  it("shows Luna's own sad bubble while Nilly is well", async () => {
    const screen = await mountHome(
      { ...THRIVING, adultVariant: "bathroom" },
      { ...SAD, adultVariant: "livingroom" },
    );
    expect(sad(screen)).toBeNull();
    expect(unwell(screen)).toBeNull();

    select("luna");
    expect(sad(screen)).toBeTruthy();
    expect(screen.getByText(":(")).toBeTruthy();
    expect(spoken(screen)).toBe(MOOD_INDICATOR_DESCRIPTIONS.sad);
    expect(sources(screen)).toContain(STAGE_SPRITES.luna.adult_livingroom);
  });

  it("clears the sign once care lifts the mood, keeping the earned look", async () => {
    const screen = await mountHome(
      { ...SAD, adultVariant: "kitchen" },
      { ...THRIVING, adultVariant: "base" },
    );
    expect(sad(screen)).toBeTruthy();

    // The existing care path: a lift in health and happiness.
    act(() => {
      usePetStore.setState({ health: 70, happiness: 70 });
    });
    expect(sad(screen)).toBeNull();
    expect(unwell(screen)).toBeNull();
    expect(spoken(screen)).toBeUndefined();
    expect(sources(screen)).toContain(STAGE_SPRITES.nilly.adult_kitchen);
    expect(usePetStore.getState().byMonster.nilly.adultVariant).toBe("kitchen");
  });
});
