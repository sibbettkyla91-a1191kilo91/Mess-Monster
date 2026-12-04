import { useEffect, useRef } from "react";
import { Animated, StyleSheet, Text, View } from "react-native";

import { getMoodIndicatorAnchor } from "@/store/accessory-config";
import {
  MOOD_INDICATOR_COLORS,
  MoodIndicatorColors,
  MoodIndicatorKind,
} from "@/store/mood-indicator";
import { AdultVariant } from "@/store/types";

type Props = {
  kind: MoodIndicatorKind;
  monster: "nilly" | "luna";
  adultVariant: AdultVariant;
  /** The monster picture box this indicator is laid out against. */
  size: number;
  reduceMotion: boolean;
};

// Kept readable on a small phone and calm on a tablet.
const MIN_DIAMETER = 34;
const MAX_DIAMETER = 64;
export const MOOD_INDICATOR_FADE_MS = 320;
const ENTER_RISE = 4;

/**
 * A small, gentle sign beside an adult's head that it would like some care.
 * Purely visual: it never takes a touch (taps fall through to the monster),
 * and screen readers hear the description on the monster itself, so this
 * subtree is hidden from them to avoid saying it twice.
 *
 * Motion is one soft fade-in when it first appears — nothing loops. With
 * the OS "reduce motion" setting on, it simply appears.
 */
export function MoodIndicator({
  kind,
  monster,
  adultVariant,
  size,
  reduceMotion,
}: Props) {
  const anchor = getMoodIndicatorAnchor(monster, adultVariant);
  const colors = MOOD_INDICATOR_COLORS[monster];
  const d = Math.round(
    Math.min(MAX_DIAMETER, Math.max(MIN_DIAMETER, anchor.scale * size)),
  );

  const appear = useRef(new Animated.Value(reduceMotion ? 1 : 0)).current;

  useEffect(() => {
    if (reduceMotion) {
      appear.setValue(1);
      return;
    }
    appear.setValue(0);
    const anim = Animated.timing(appear, {
      toValue: 1,
      duration: MOOD_INDICATOR_FADE_MS,
      useNativeDriver: true,
    });
    anim.start();
    return () => anim.stop();
  }, [kind, reduceMotion, appear]);

  const rise = appear.interpolate({
    inputRange: [0, 1],
    outputRange: [ENTER_RISE, 0],
  });

  return (
    <View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      // No left/right: the parent's alignItems centres this frame exactly
      // over the sprite box, like the ground shadow.
      style={{ position: "absolute", top: 0, width: size, height: size }}
    >
      <Animated.View
        testID={`mood-indicator-${kind}`}
        style={{
          position: "absolute",
          left: anchor.x * size - d / 2,
          top: anchor.y * size - d / 2,
          width: d,
          height: d,
          opacity: appear,
          transform: [{ translateY: rise }],
        }}
      >
        {kind === "sad" ? (
          <SadBubble d={d} colors={colors} />
        ) : (
          <UnwellFace d={d} colors={colors} />
        )}
      </Animated.View>
    </View>
  );
}

/** A thought bubble with ":(" inside, trailing two dots toward the head. */
function SadBubble({ d, colors }: { d: number; colors: MoodIndicatorColors }) {
  const dot = (diameter: number, left: number, top: number) => (
    <View
      style={{
        position: "absolute",
        left,
        top,
        width: diameter,
        height: diameter,
        borderRadius: diameter,
        backgroundColor: colors.fill,
        borderColor: colors.edge,
        borderWidth: 1.5,
      }}
    />
  );
  const big = Math.round(d * 0.26);
  const small = Math.round(d * 0.16);
  return (
    <>
      {dot(small, -d * 0.36 - small / 2, d * 1.34 - small / 2)}
      {dot(big, -d * 0.12 - big / 2, d * 1.08 - big / 2)}
      <View
        style={[
          styles.round,
          {
            width: d,
            height: d,
            borderRadius: d,
            backgroundColor: colors.fill,
            borderColor: colors.edge,
            shadowColor: colors.edge,
          },
        ]}
      >
        <Text
          allowFontScaling={false}
          style={{
            color: colors.ink,
            fontSize: Math.round(d * 0.36),
            fontWeight: "700",
            includeFontPadding: false,
          }}
        >
          :(
        </Text>
      </View>
    </>
  );
}

/**
 * A round face with sleepy, drooping eyes, a wobbly mouth and one cool
 * drop: "under the weather", not hurting. No bubble tail, a second fill
 * tone — never mistaken for the sad bubble.
 */
function UnwellFace({ d, colors }: { d: number; colors: MoodIndicatorColors }) {
  const eyeW = Math.round(d * 0.2);
  const eyeH = Math.max(2, Math.round(d * 0.065));
  const eye = (left: number, tilt: string) => (
    <View
      style={{
        position: "absolute",
        left,
        top: d * 0.36,
        width: eyeW,
        height: eyeH,
        borderRadius: eyeH,
        backgroundColor: colors.ink,
        transform: [{ rotate: tilt }],
      }}
    />
  );
  const drop = Math.round(d * 0.22);
  return (
    <View
      style={[
        styles.round,
        {
          width: d,
          height: d,
          borderRadius: d,
          backgroundColor: colors.unwellFill,
          borderColor: colors.edge,
          shadowColor: colors.edge,
        },
      ]}
    >
      {eye(d * 0.24, "12deg")}
      {eye(d * 0.76 - eyeW, "-12deg")}
      <Text
        allowFontScaling={false}
        style={{
          position: "absolute",
          top: d * 0.42,
          left: 0,
          right: 0,
          textAlign: "center",
          color: colors.ink,
          fontSize: Math.round(d * 0.34),
          lineHeight: Math.round(d * 0.4),
          fontWeight: "700",
          includeFontPadding: false,
        }}
      >
        ~
      </Text>
      <View
        style={{
          position: "absolute",
          right: -drop * 0.2,
          top: -drop * 0.15,
          width: drop,
          height: drop,
          backgroundColor: colors.drop,
          borderTopLeftRadius: 0,
          borderTopRightRadius: drop,
          borderBottomLeftRadius: drop,
          borderBottomRightRadius: drop,
          // The sharp corner starts top-left; turning 45° clockwise points
          // it straight up, so it reads as a drop.
          transform: [{ rotate: "45deg" }],
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  round: {
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 2,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.35,
    shadowRadius: 6,
    elevation: 0,
  },
});
