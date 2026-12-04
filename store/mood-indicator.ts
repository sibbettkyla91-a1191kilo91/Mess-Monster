import { LUNA_PALETTE, NILLY_PALETTE } from "@/monster-theme";

import type { EvolutionStage } from "./types";
import type { PetMood } from "./use-pet-store";

/**
 * Adult mood indicators.
 *
 * Younger stages show low moods with their own sad sprites. An adult keeps
 * its earned room look no matter how it feels, so a low mood is shown as a
 * small indicator floating beside its head instead — never by swapping,
 * fading, or tinting the art.
 *
 * Moods come straight from `deriveMood` in use-pet-store: "sad" gets the
 * thought bubble, "sick" gets the unwell face, everything else gets nothing.
 * No new thresholds, no new saved state.
 */

export type MoodIndicatorKind = "sad" | "unwell";

export function getAdultMoodIndicator(
  stage: EvolutionStage,
  mood: PetMood,
): MoodIndicatorKind | null {
  // "ascended" draws the adult art too (see getMonsterSprite).
  if (stage !== "adult" && stage !== "ascended") return null;
  if (mood === "sad") return "sad";
  if (mood === "sick") return "unwell";
  return null;
}

/**
 * What a screen reader says alongside "Care for …". Gentle and forward-
 * looking: the monster would like care; nobody did anything wrong.
 */
export const MOOD_INDICATOR_DESCRIPTIONS: Record<MoodIndicatorKind, string> = {
  sad: "Feeling a little low. Some company would be lovely.",
  unwell: "Feeling a bit under the weather. A little care would help.",
};

export interface MoodIndicatorColors {
  /** Bubble / face fill. */
  fill: string;
  /** Unwell face fill — a second tone so the two never read alike. */
  unwellFill: string;
  /** Outline and trailing dots. */
  edge: string;
  /** The face itself. */
  ink: string;
  /** The little cool drop on the unwell face. */
  drop: string;
}

/**
 * Taken from each monster's own palette. Luna's outline is her warm gold,
 * not her red accent: red reads as alarm, and this is an invitation.
 */
export const MOOD_INDICATOR_COLORS: Record<
  "nilly" | "luna",
  MoodIndicatorColors
> = {
  nilly: {
    fill: NILLY_PALETTE.surfaceRaised,
    unwellFill: NILLY_PALETTE.accentSoft,
    edge: NILLY_PALETTE.accent,
    ink: NILLY_PALETTE.text,
    drop: "#8ec5e8",
  },
  luna: {
    fill: LUNA_PALETTE.surfaceRaised,
    unwellFill: LUNA_PALETTE.accentSoft,
    edge: LUNA_PALETTE.particle,
    ink: LUNA_PALETTE.ink,
    drop: "#9cc7e8",
  },
};
