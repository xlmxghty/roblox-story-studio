import { EMOTIONS } from "../analysis/types";

/** JSON schema for Phase 1: Story Bible + scene-by-scene outline. */
export const STORY_PLAN_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string" },
    synopsis: { type: "string" },
    characters: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          aliases: { type: "array", items: { type: "string" } },
          role: { type: "string" },
          traits: { type: "string" },
          relationships: { type: "string" },
          speechStyle: { type: "string" },
        },
        required: ["name", "aliases", "role", "traits", "relationships", "speechStyle"],
      },
    },
    locations: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          description: { type: "string" },
        },
        required: ["name", "description"],
      },
    },
    scenes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          title: { type: "string" },
          location: { type: "string" },
          participants: { type: "array", items: { type: "string" } },
          summary: { type: "string" },
          transition: { type: "string", enum: ["cut", "fade"] },
          targetDurationSec: { type: "number" },
        },
        required: ["index", "title", "location", "participants", "summary", "transition", "targetDurationSec"],
      },
    },
  },
  required: ["title", "synopsis", "characters", "locations", "scenes"],
} as const;

/** JSON schema for Phase 2: planned-scene dialogue batch + rolling summary update. */
export const SCENE_BATCH_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          sceneIndex: { type: "integer" },
          kind: { type: "string", enum: ["dialogue", "narration"] },
          speaker: { type: ["string", "null"] },
          text: { type: "string" },
          emotion: { type: "string", enum: [...EMOTIONS] },
          intonation: { type: "string" },
          action: { type: "string" },
          location: { type: "string" },
          transition: { type: "string", enum: ["cut", "fade"] },
        },
        required: ["sceneIndex", "kind", "speaker", "text", "emotion", "intonation", "action", "location", "transition"],
      },
    },
    stateUpdate: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["lines", "stateUpdate"],
} as const;

/** JSON schema for ad-hoc line rewrites / unplanned continuations where planned scene indices do not apply. */
export const REWRITE_BATCH_SCHEMA = {
  type: "object",
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["dialogue", "narration"] },
          speaker: { type: ["string", "null"] },
          text: { type: "string" },
          emotion: { type: "string", enum: [...EMOTIONS] },
          intonation: { type: "string" },
          action: { type: "string" },
          location: { type: "string" },
          transition: { type: "string", enum: ["cut", "fade"] },
        },
        required: ["kind", "speaker", "text", "emotion", "intonation", "action", "location", "transition"],
      },
    },
    stateUpdate: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["lines", "stateUpdate"],
} as const;
