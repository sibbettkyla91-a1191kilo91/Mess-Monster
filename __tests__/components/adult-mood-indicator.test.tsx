/**
 * Adult mood indicators.
 *
 * An adult keeps the room look it earned no matter how it feels. A low mood
 * shows as a small sign beside its head — a ":(" thought bubble for "sad",
 * an unwell face for "sick" — never by swapping, fading or tinting the art.
 * The sign takes no touches, adds no looping motion, honours Reduce Motion,
 * and leaves worn accessories and younger stages exactly as they were.
 */
import {
  act,
  configure,
  fireEvent,
  render,
} from "@testing-library/react-native";
import { AccessibilityInfo, Animated, Image, StyleSheet } from "react-native";

import { LivingMonster } from "@/components/living-monster";
import { MOOD_INDICATOR_FADE_MS } from "@/components/mood-indicator";
import {
  ACCESSORY_SLOTS,
  getMoodIndicatorAnchor,
  getSlotAnchor,
} from "@/store/accessory-config";
import { getItemArt } from "@/store/item-art";
import {
  getAdultMoodIndicator,
  MOOD_INDICATOR_DESCRIPTIONS,
} from "@/store/mood-indicator";
import { STAGE_SPRITES } from "@/store/monster-sprites";
import { getStoreItem } from "@/store/store-items";
import { AdultVariant, EvolutionStage } from "@/store/types";
import { PetMood } from "@/store/use-pet-store";
import { EquippedMap } from "@/store/use-store-store";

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

jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });

// The indicator is deliberately hidden from screen readers (the monster
// itself carries its description), so queries must look at hidden elements
// too. Being hidden is asserted on its own in the touch tests below.
configure({ defaultIncludeHiddenElements: true });

const VARIANTS: AdultVariant[] = [
  "base",
  "kitchen",
  "livingroom",
  "bedroom",
  "bathroom",
];
const MONSTERS = ["nilly", "luna"] as const;
const MOODS: PetMood[] = ["thriving", "happy", "neutral", "sad", "sick"];
const SIZE = 280;

// RN's jest preset ships AccessibilityInfo as a shared jest.fn mock; put back
// exactly what a test changes rather than restoring every mock.
const reduceMotionMock = AccessibilityInfo.isReduceMotionEnabled as jest.Mock;

afterEach(() => {
  reduceMotionMock.mockImplementation(() => Promise.resolve(false));
});

type RenderOpts = {
  monster?: "nilly" | "luna";
  stage?: EvolutionStage;
  adultVariant?: AdultVariant;
  mood?: PetMood;
  equipped?: EquippedMap;
  onPress?: () => void;
  onLongPress?: () => void;
};

function renderMonster(opts: RenderOpts = {}) {
  const props = {
    monster: opts.monster ?? "nilly",
    stage: opts.stage ?? "adult",
    adultVariant: opts.adultVariant ?? "kitchen",
    mood: opts.mood ?? "happy",
    equipped: opts.equipped ?? {},
  };
  const onPress = opts.onPress ?? jest.fn();
  const onLongPress = opts.onLongPress ?? jest.fn();
  const element = (p: typeof props) => (
    <LivingMonster
      {...p}
      size={SIZE}
      accent="#52b788"
      accessibilityLabel="Care for Moth"
      onPress={onPress}
      onLongPress={onLongPress}
    />
  );
  const screen = render(element(props));
  return {
    screen,
    rerender: (next: Partial<typeof props>) =>
      screen.rerender(element({ ...props, ...next })),
  };
}

/** Lets the async reduce-motion read land. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** What a screen reader hears after "Care for Moth", if anything. */
const spokenMood = (screen: ReturnType<typeof render>): string | undefined =>
  screen.getByLabelText("Care for Moth").props.accessibilityValue?.text;

const sprite = (screen: ReturnType<typeof render>) =>
  screen.UNSAFE_getAllByType(Image)[0].props.source;

const indicators = (screen: ReturnType<typeof render>) => [
  ...screen.queryAllByTestId("mood-indicator-sad"),
  ...screen.queryAllByTestId("mood-indicator-unwell"),
];

/** A style number, whether the host got it plain or as an Animated node. */
function num(v: unknown): number {
  if (typeof v === "number") return v;
  return (v as { __getValue(): number }).__getValue();
}

/** Opacity of the animated body wrapper (the parent of the sprite box). */
function bodyOpacity(screen: ReturnType<typeof render>): number {
  let node = screen.UNSAFE_getAllByType(Image)[0].parent;
  while (node) {
    const style = StyleSheet.flatten(node.props?.style);
    if (style && style.opacity !== undefined) return num(style.opacity);
    node = node.parent;
  }
  return 1;
}

function opacityOf(el: { props: { style?: unknown } }): number {
  const flat = StyleSheet.flatten(el.props.style as object) as
    { opacity?: unknown } | undefined;
  return num(flat?.opacity);
}

describe("which moods get an indicator", () => {
  it("only an adult's sad and sick moods, with no new thresholds", () => {
    for (const stage of ["adult", "ascended"] as EvolutionStage[]) {
      expect(getAdultMoodIndicator(stage, "thriving")).toBeNull();
      expect(getAdultMoodIndicator(stage, "happy")).toBeNull();
      expect(getAdultMoodIndicator(stage, "neutral")).toBeNull();
      expect(getAdultMoodIndicator(stage, "sad")).toBe("sad");
      expect(getAdultMoodIndicator(stage, "sick")).toBe("unwell");
    }
    for (const stage of ["egg", "baby", "teen"] as EvolutionStage[]) {
      for (const mood of MOODS) {
        expect(getAdultMoodIndicator(stage, mood)).toBeNull();
      }
    }
  });

  it("speaks gently: an invitation, never blame", () => {
    for (const text of Object.values(MOOD_INDICATOR_DESCRIPTIONS)) {
      expect(text).not.toMatch(
        /\byou\b|forgot|neglect|abandon|ignor|dying|starv|fault|lonely|why/i,
      );
    }
  });
});

describe("adult on screen", () => {
  it("shows no indicator when the adult is well", async () => {
    for (const mood of ["thriving", "happy", "neutral"] as PetMood[]) {
      const { screen } = renderMonster({ mood });
      await settle();
      expect(indicators(screen)).toHaveLength(0);
      expect(spokenMood(screen)).toBeUndefined();
      screen.unmount();
    }
  });

  it("shows the :( thought bubble when the adult is sad", async () => {
    const { screen } = renderMonster({ mood: "sad" });
    await settle();

    expect(screen.getByTestId("mood-indicator-sad")).toBeTruthy();
    expect(screen.getByText(":(")).toBeTruthy();
    expect(screen.queryByTestId("mood-indicator-unwell")).toBeNull();
    expect(spokenMood(screen)).toBe(MOOD_INDICATOR_DESCRIPTIONS.sad);
  });

  it("shows the unwell face — not the sad bubble — when the adult is sick", async () => {
    const { screen } = renderMonster({ mood: "sick" });
    await settle();

    expect(screen.getByTestId("mood-indicator-unwell")).toBeTruthy();
    expect(screen.queryByTestId("mood-indicator-sad")).toBeNull();
    expect(screen.queryByText(":(")).toBeNull();
    expect(spokenMood(screen)).toBe(MOOD_INDICATOR_DESCRIPTIONS.unwell);
  });

  it("follows the mood as it changes, and clears once the adult is well again", async () => {
    const { screen, rerender } = renderMonster({ mood: "happy" });
    await settle();
    expect(indicators(screen)).toHaveLength(0);

    rerender({ mood: "sad" });
    expect(screen.getByTestId("mood-indicator-sad")).toBeTruthy();

    rerender({ mood: "sick" });
    expect(screen.getByTestId("mood-indicator-unwell")).toBeTruthy();
    expect(screen.queryByTestId("mood-indicator-sad")).toBeNull();

    rerender({ mood: "neutral" });
    expect(indicators(screen)).toHaveLength(0);
    expect(spokenMood(screen)).toBeUndefined();
  });

  it("never swaps, fades or hides the earned room sprite, in any mood", async () => {
    for (const monster of MONSTERS) {
      for (const adultVariant of VARIANTS) {
        const key = adultVariant === "base" ? "adult" : `adult_${adultVariant}`;
        const earned =
          STAGE_SPRITES[monster][key as keyof (typeof STAGE_SPRITES)["luna"]];
        const { screen, rerender } = renderMonster({
          monster,
          adultVariant,
          mood: "thriving",
        });
        for (const mood of MOODS) {
          rerender({ mood });
          expect(sprite(screen)).toBe(earned);
          expect(bodyOpacity(screen)).toBe(1);
          // The sprite itself carries no tint or opacity of its own.
          const style = StyleSheet.flatten(
            screen.UNSAFE_getAllByType(Image)[0].props.style,
          );
          expect(style.tintColor).toBeUndefined();
          expect(style.opacity).toBeUndefined();
        }
        screen.unmount();
      }
    }
  });

  it("keeps worn accessories on, beside the indicator", async () => {
    const crownId = "nilly-accessory-daisy-chain-crown";
    const braceletId = "nilly-accessory-friendship-bracelet";
    const crownArt = getItemArt(getStoreItem(crownId)?.assetKey);
    const braceletArt = getItemArt(getStoreItem(braceletId)?.assetKey);
    expect(crownArt).toBeTruthy();
    expect(braceletArt).toBeTruthy();

    for (const mood of ["happy", "sad", "sick"] as PetMood[]) {
      const { screen } = renderMonster({
        mood,
        equipped: { head: crownId, neck: braceletId },
      });
      await settle();
      const sources = screen
        .UNSAFE_getAllByType(Image)
        .map((img) => img.props.source);
      expect(sources).toContain(crownArt);
      expect(sources).toContain(braceletArt);
      screen.unmount();
    }
  });
});

describe("placement", () => {
  type Rect = { l: number; t: number; r: number; b: number };
  const overlaps = (a: Rect, b: Rect) =>
    a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

  it("sits clear of every accessory slot on every adult look, and stays near the art", () => {
    for (const monster of MONSTERS) {
      for (const variant of VARIANTS) {
        const a = getMoodIndicatorAnchor(monster, variant);
        const bubble: Rect = {
          l: a.x - a.scale / 2,
          t: a.y - a.scale / 2,
          r: a.x + a.scale / 2,
          b: a.y + a.scale / 2,
        };
        for (const slot of ACCESSORY_SLOTS) {
          const s = getSlotAnchor(monster, "adult", slot);
          const piece: Rect = {
            l: s.x - s.scale / 2,
            t: s.y - s.scale / 2,
            r: s.x + s.scale / 2,
            b: s.y + s.scale / 2,
          };
          expect(overlaps(bubble, piece)).toBe(false);
        }
        // Up by the head, and inside the habitat's side margin on a phone
        // (the picture box is 72% of the screen width, centred).
        expect(a.y).toBeLessThan(0.3);
        expect(bubble.r).toBeLessThan(1.19);
      }
    }
  });

  it("scales with the monster but stays a tasteful size on any screen", async () => {
    for (const size of [180, 280, 560]) {
      const screen = render(
        <LivingMonster
          monster="luna"
          stage="adult"
          adultVariant="bedroom"
          mood="sad"
          equipped={{}}
          size={size}
          accent="#cc2222"
          accessibilityLabel="Care for Moth"
          onPress={jest.fn()}
        />,
      );
      await settle();
      const box = StyleSheet.flatten(
        screen.getByTestId("mood-indicator-sad").props.style,
      );
      const anchor = getMoodIndicatorAnchor("luna", "bedroom");
      expect(box.width).toBeGreaterThanOrEqual(34);
      expect(box.width).toBeLessThanOrEqual(64);
      // Centred on the configured anchor, whatever the screen size.
      expect((box.left as number) + (box.width as number) / 2).toBeCloseTo(
        anchor.x * size,
        0,
      );
      expect((box.top as number) + (box.height as number) / 2).toBeCloseTo(
        anchor.y * size,
        0,
      );
      screen.unmount();
    }
  });
});

describe("touch", () => {
  it("never takes a touch: taps and holds still reach the monster", async () => {
    const onPress = jest.fn();
    const onLongPress = jest.fn();
    for (const mood of ["sad", "sick"] as PetMood[]) {
      onPress.mockClear();
      onLongPress.mockClear();
      const { screen } = renderMonster({ mood, onPress, onLongPress });
      await settle();

      const kind = mood === "sad" ? "sad" : "unwell";
      const indicator = screen.getByTestId(`mood-indicator-${kind}`);
      // The whole overlay frame is touch-transparent and has no handlers.
      let n: typeof indicator | null = indicator;
      let touchless = false;
      let hidden = false;
      while (n) {
        // Stop at the monster's own Pressable: that one is meant to respond.
        if (n.props?.accessibilityLabel === "Care for Moth") break;
        if (n.props?.pointerEvents === "none") touchless = true;
        if (
          n.props?.importantForAccessibility === "no-hide-descendants" &&
          n.props?.accessibilityElementsHidden === true
        ) {
          hidden = true;
        }
        expect(n.props?.onPress).toBeUndefined();
        expect(n.props?.onStartShouldSetResponder).toBeUndefined();
        n = n.parent;
      }
      expect(touchless).toBe(true);
      // And it is hidden from screen readers — the monster carries the words.
      expect(hidden).toBe(true);

      act(() => {
        fireEvent.press(screen.getByLabelText("Care for Moth"));
      });
      act(() => {
        fireEvent(screen.getByLabelText("Care for Moth"), "longPress");
      });
      expect(onPress).toHaveBeenCalledTimes(1);
      expect(onLongPress).toHaveBeenCalledTimes(1);
      screen.unmount();
    }
  });
});

describe("motion", () => {
  it("fades in once, then holds still", async () => {
    // The fade runs on the native driver, which a test cannot watch frame by
    // frame, so check what was asked of it: one short fade to fully shown,
    // started once, never repeated.
    const timingSpy = jest.spyOn(Animated, "timing");
    const fades = () =>
      timingSpy.mock.calls.filter(
        ([, cfg]) =>
          cfg.toValue === 1 && cfg.duration === MOOD_INDICATOR_FADE_MS,
      );
    const { screen, rerender } = renderMonster({ mood: "happy" });
    await settle();
    expect(fades()).toHaveLength(0);

    rerender({ mood: "sad" });
    expect(opacityOf(screen.getByTestId("mood-indicator-sad"))).toBe(0);
    expect(fades()).toHaveLength(1);

    act(() => {
      jest.advanceTimersByTime(30_000);
    });
    rerender({ mood: "sad" });
    expect(fades()).toHaveLength(1);
    timingSpy.mockRestore();
  });

  it("adds no looping animation of its own", async () => {
    // A mood change restarts the body's own bob loop at every stage, as it
    // always has. An adult (indicator) and a teen (none) must start exactly
    // the same number of loops for the same change.
    const loopSpy = jest.spyOn(Animated, "loop");
    const loopsFor = async (stage: EvolutionStage) => {
      const { screen, rerender } = renderMonster({ stage, mood: "happy" });
      await settle();
      loopSpy.mockClear();
      rerender({ mood: "sad" });
      rerender({ mood: "sick" });
      const n = loopSpy.mock.calls.length;
      screen.unmount();
      return n;
    };
    const adult = await loopsFor("adult");
    const teen = await loopsFor("teen");
    loopSpy.mockRestore();
    expect(adult).toBe(teen);
  });

  it("with Reduce Motion on, simply appears — no fade, no rise", async () => {
    reduceMotionMock.mockImplementation(() => Promise.resolve(true));
    const { screen, rerender } = renderMonster({ mood: "happy" });
    await settle();

    rerender({ mood: "sick" });
    const indicator = screen.getByTestId("mood-indicator-unwell");
    // Fully visible on the very first frame, before any timer runs.
    expect(opacityOf(indicator)).toBe(1);
    const transform = StyleSheet.flatten(indicator.props.style).transform as {
      translateY: unknown;
    }[];
    expect(num(transform[0].translateY)).toBe(0);
  });
});

describe("younger stages are unchanged", () => {
  it("still swap to their sad sprites, still fade when neutral or sick, and get no indicator", async () => {
    for (const monster of MONSTERS) {
      for (const stage of ["egg", "baby", "teen"] as const) {
        const { screen, rerender } = renderMonster({
          monster,
          stage,
          mood: "happy",
        });
        await settle();
        expect(sprite(screen)).toBe(STAGE_SPRITES[monster][stage]);
        expect(bodyOpacity(screen)).toBe(stage === "egg" ? 0.75 : 1);

        for (const mood of ["sad", "sick"] as PetMood[]) {
          rerender({ mood });
          expect(sprite(screen)).toBe(STAGE_SPRITES[monster][`sad_${stage}`]);
          expect(indicators(screen)).toHaveLength(0);
        }
        rerender({ mood: "sick" });
        expect(bodyOpacity(screen)).toBe(0.75);
        rerender({ mood: "neutral" });
        expect(bodyOpacity(screen)).toBe(0.75);
        rerender({ mood: "sad" });
        expect(bodyOpacity(screen)).toBe(stage === "egg" ? 0.75 : 1);
        expect(spokenMood(screen)).toBeUndefined();
        screen.unmount();
      }
    }
  });
});
