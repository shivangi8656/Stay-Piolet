import {
  normalizeRoomType,
  type ParsedPreferences,
  type RoomType,
} from '../shared/types.ts';
import type { GeminiService } from './geminiService.ts';

interface GeminiPrefOutput {
  mandatoryStepFree?: boolean;
  mandatoryFloor?: number | null;
  excludedFloors?: number[];
  minRoomType?: string | null;
  preferredFloor?: number | null;
  preferHighFloor?: boolean;
  preferLowFloor?: boolean;
  preferQuiet?: boolean;
  preferAwayFromLift?: boolean;
  preferNearLift?: boolean;
  preferNearRoom?: string | null;
  mandatoryNotes?: string[];
  flexibleNotes?: string[];
  summary?: string;
}

const PREF_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    mandatoryStepFree: { type: 'boolean' },
    mandatoryFloor: { type: 'integer' },
    excludedFloors: { type: 'array', items: { type: 'integer' } },
    minRoomType: { type: 'string' },
    preferredFloor: { type: 'integer' },
    preferHighFloor: { type: 'boolean' },
    preferLowFloor: { type: 'boolean' },
    preferQuiet: { type: 'boolean' },
    preferAwayFromLift: { type: 'boolean' },
    preferNearLift: { type: 'boolean' },
    preferNearRoom: { type: 'string' },
    mandatoryNotes: { type: 'array', items: { type: 'string' } },
    flexibleNotes: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
  },
  required: ['mandatoryStepFree', 'preferQuiet', 'summary'],
};

const VALID_ROOMS = new Set([
  '101', '102', '103', '104', '105',
  '201', '202', '203', '204', '205',
  '301', '302', '303', '304', '305',
  '401', '402', '403', '404', '405',
]);

/**
 * Deterministic rule-first parser for booking comments.
 * Distinguishes mandatory requirements (step_free, strict floor bans, required floor)
 * from flexible preferences (quiet, high/low floor, near room).
 */
export function parsePreferencesDeterministic(
  comment: string,
  explicitStepFree = false,
  bookedRoomType?: RoomType,
): ParsedPreferences {
  const raw = String(comment ?? '').trim();
  const lower = raw.toLowerCase();

  const mandatoryNotes: string[] = [];
  const flexibleNotes: string[] = [];
  const excludedFloors: number[] = [];
  const excludedRooms: string[] = [];

  let stepFree = explicitStepFree;
  if (explicitStepFree) {
    mandatoryNotes.push('step_free flag requires Floor 1');
  }

  // Mobility equipment and explicit inability to navigate stairs require step-free access.
  const usesMobilityEquipment = /\bmobility (?:chair|scooter)\b/i.test(raw);
  const cannotNavigateStairs =
    /\b(?:cannot|can['\u2019]t|unable to) (?:use|climb|take|manage|go up|go down) (?:any |the )?(?:stairs|steps)\b/i.test(raw) ||
    /\b(?:climbing|using|taking) (?:the )?(?:stairs|steps) (?:is|are) (?:impossible|unsafe)\b/i.test(raw) ||
    /\b(?:cannot|can['\u2019]t|unable to) carry [^.!?]{1,50} (?:up|down) (?:the )?(?:stairs|steps)\b/i.test(raw);

  // Mandatory accessibility / mobility cues (even when step_free flag is false)
  if (usesMobilityEquipment || cannotNavigateStairs ||
    /\b(wheel[- ]?chair|step[- ]?free|no stairs|cannot (?:use|climb|take|do|manage) stairs|can't (?:use|climb|take|do|manage) stairs|unable to (?:use|climb) stairs|limited mobility|mobility (?:issue|aid|impair|restrict|problem|needs)|walker|crutches|rollator|ground floor (?:only|required|needed|must|essential)|floor 1 (?:only|required|needed|must)|first floor (?:only|required|needed|must)|must be (?:on )?(?:floor 1|ground floor|1st floor)|accessible room|disabled access|handicap|stroller.*no lift|broken leg|hip replacement|bad knee[s]?.*stairs)\b/i.test(
      raw,
    )
  ) {
    stepFree = true;
    if (!mandatoryNotes.includes('step_free flag requires Floor 1')) {
      mandatoryNotes.push('Accessibility requirement detected — Floor 1 only');
    }
  }

  // Represent explicit bounds with the same hard exclusions used by the validator.
  const floorRef = String.raw`(?:floor\s*[1-4]\b|(?:first|second|third|fourth|[1-4](?:st|nd|rd|th)?)\s+floor\b)`;
  const boundPattern = new RegExp(
    String.raw`(?:(at least|no lower than|not below|at most|no higher than|not above)\s+(?:the\s+)?(${floorRef})|(${floorRef})\s+or\s+(higher|above|lower|below)\b)`, 'gi',
  );
  const bounds = [...raw.matchAll(boundPattern)];
  for (const [, prefix, prefixFloor, suffixFloor, suffix] of bounds) {
    const ref = (prefixFloor ?? suffixFloor).toLowerCase();
    const floor = Number(ref.match(/[1-4]/)?.[0] ??
      (['first', 'second', 'third', 'fourth'].findIndex((word) => ref.startsWith(word)) + 1));
    const minimum = /^(at least|no lower than|not below|higher|above)$/i.test(prefix ?? suffix);
    for (let candidate = 1; candidate <= 4; candidate += 1) {
      if (minimum ? candidate < floor : candidate > floor) excludedFloors.push(candidate);
    }
    mandatoryNotes.push(`Requires Floor ${floor} or ${minimum ? 'higher' : 'lower'}`);
  }

  // Required exact floor vs preferred floor
  let requiredFloor: number | undefined;
  let preferredFloor: number | undefined;

  const mandatoryFloorRx = /\b(must be|only|require[sd]?|need[s]?|essential)\b[^.]{0,30}\b(?:floor\s*([1-4])|([1-4])(?:st|nd|rd|th)\s*floor)\b/i;
  const mfMatch = mandatoryFloorRx.exec(raw);
  if (mfMatch && bounds.length === 0) {
    const f = Number.parseInt(mfMatch[2] || mfMatch[3], 10);
    if (f >= 1 && f <= 4) {
      requiredFloor = f;
      mandatoryNotes.push(`Must be assigned on Floor ${f}`);
    }
  }

  const prefFloorRx = /\b(?:floor\s*([1-4])|([1-4])(?:st|nd|rd|th)\s*floor)\b/i;
  const pfMatch = prefFloorRx.exec(raw);
  if (pfMatch && !requiredFloor && bounds.length === 0) {
    const f = Number.parseInt(pfMatch[1] || pfMatch[2], 10);
    if (f >= 1 && f <= 4) {
      const idx = pfMatch.index;
      const before = lower.slice(Math.max(0, idx - 22), idx);
      if (/\b(not|no|avoid|except|hate|never|don't want|without|skip|refuse)\b/.test(before)) {
        excludedFloors.push(f);
        mandatoryNotes.push(`Avoid Floor ${f}`);
      } else {
        preferredFloor = f;
        flexibleNotes.push(`Prefers Floor ${f}`);
      }
    }
  }

  // Ground floor phrasing (mandatory if necessity words appear, else flexible)
  if (!stepFree && /\b(ground floor|first floor|lower floor|low floor|downstairs)\b/i.test(raw)) {
    if (/\b(must|need|require|cannot|can't|only|no stairs|elderly|hip|knee|mobility|unable|difficult|struggle|injury|injured|recovering|surgery)\b/i.test(raw)) {
      stepFree = true;
      mandatoryNotes.push('Ground floor necessity detected — Floor 1 only');
    } else if (!preferredFloor) {
      preferredFloor = 1;
      flexibleNotes.push('Prefers low / ground floor');
    }
  }

  // High floor / top floor / quiet / lift preferences
  const preferHighFloor = /\b(high(?:er)? floor|top floor|upper floor|good view|city view|above street|above the noise|street noise (?:keeps|kept|makes))\b/i.test(raw);
  if (preferHighFloor) flexibleNotes.push('Prefers high floor');

  const preferLowFloor = /\b(low(?:er)? floor|ground floor|near lobby|close to lobby)\b/i.test(raw);
  if (preferLowFloor && !preferHighFloor) flexibleNotes.push('Prefers low floor');

  const preferQuiet = /\b(quiet|light sleeper|silent|peaceful|away from noise|away from street|noise sensitive|baby sleeping|early start|conference call)\b/i.test(raw);
  if (preferQuiet) flexibleNotes.push('Prefers quiet room (higher floor / away from lift)');

  const preferAwayFromLift = /\b(away from (the )?(lift|elevator)|not near (the )?(lift|elevator)|far from (the )?(lift|elevator))\b/i.test(raw);
  if (preferAwayFromLift) flexibleNotes.push('Prefers away from lift (rooms x04/x05)');

  const preferNearLift = /\b(near (the )?(lift|elevator)|close to (the )?(lift|elevator))\b/i.test(raw);
  if (preferNearLift) flexibleNotes.push('Prefers near lift (rooms x01/x02)');

  // Check proximity to an explicit room number (validated against real 20 rooms)
  let preferNearRoom: string | undefined;
  const nearRoomMatch = /\b(?:near|next to|close to|adjoining|beside|with|same floor as)\s+(?:room\s*)?([1-4]0[1-5])\b/i.exec(raw);
  if (nearRoomMatch && VALID_ROOMS.has(nearRoomMatch[1])) {
    preferNearRoom = nearRoomMatch[1];
    flexibleNotes.push(`Prefers near room ${preferNearRoom}`);
  }

  // Check excluded rooms
  const avoidRoomMatch = /\b(?:not|avoid|never|skip|without)\s+(?:room\s*)?([1-4]0[1-5])\b/i.exec(raw);
  if (avoidRoomMatch && VALID_ROOMS.has(avoidRoomMatch[1])) {
    excludedRooms.push(avoidRoomMatch[1]);
    mandatoryNotes.push(`Avoid room ${avoidRoomMatch[1]}`);
  }

  // Mandatory minimum room size from comments (extra guests, bigger bed, family/kids)
  let minRoomType: RoomType | undefined;
  const familyRequest =
    /\b(family room|crib|cot|with (?:two|2|three|3|four|4) kids|children|kids? (?:are |is )?joining|child(?:ren)? (?:are |is )?coming|four guests|4 guests|three guests|3 guests|group of [34]|family of [34]|extra bed for kids|need(?:s)? (?:a )?family|two extra guests|2 extra)\b/i.test(
      raw,
    );
  const extraPersonJoining =
    /\b((?:sister|brother|partner|wife|husband|girlfriend|boyfriend|friend|mother|father|mom|dad|colleague|guest|person|someone|companion|relative|cousin|son|daughter|plus[- ]?one)\s+(?:is\s+|will\s+be\s+)?(?:joining|coming|staying|sharing)|joining me(?: now| too)?|bringing (?:my |a |an )?(?:sister|brother|partner|wife|husband|friend|guest|someone|companion|mom|dad|mother|father)|another (?:person|guest|adult)|one more (?:person|guest|adult)|extra (?:person|guest|adult)|two of us|2 of us|both of us|sharing (?:a |the )?room|we are (?:two|2|a couple))\b/i.test(
      raw,
    );
  const biggerBedOrSpace =
    /\b((?:bigger|larger)\s+(?:bed|room|space|one)|double bed|twin beds?|queen bed|king bed|(?:bigger|larger)(?:\s+(?:bed|room|space|one))?\s+than (?:i |we )?booked|upgrade(?: me| us)? to (?:a )?double|need(?:s)? (?:a )?double|more room|more space|room for two|for two people|for 2 people|couple|two adults|2 adults)\b/i.test(
      raw,
    );

  const bookedForTwo =
    /\b(?:room|space) for (?:two|2)\b/i.test(raw) ||
    /\b(?:bring|bringing|travelling with|traveling with) (?:a |my )?plus[- ]one\b/i.test(raw);

  if (familyRequest) {
    minRoomType = 'family';
    mandatoryNotes.push('Comment requires family room capacity (min: family)');
  } else if (extraPersonJoining || biggerBedOrSpace || bookedForTwo) {
    // If single was booked, definitely upgrade mandatory minimum to double.
    // If double was already booked and they explicitly ask for a bigger room/bed than booked or an extra person joining, upgrade to family.
    if (!bookedRoomType || bookedRoomType === 'single') {
      minRoomType = 'double';
      mandatoryNotes.push('Comment requires larger bed / additional guest capacity (min: double)');
    } else if (
      bookedRoomType === 'double' &&
      (extraPersonJoining ||
        /\b((?:bigger|larger)(?:\s+(?:bed|room|space|one))?\s+than (?:i |we )?booked|more space than a double|upgrade(?: me| us)? to (?:a )?family)\b/i.test(
          raw,
        ))
    ) {
      minRoomType = 'family';
      mandatoryNotes.push('Comment requests larger than booked double / additional guest (min: family)');
    } else {
      minRoomType = 'double';
      mandatoryNotes.push('Comment confirms double minimum capacity');
    }
  }

  // Check for "no top floor" / "afraid of heights"
  if (/\b(afraid of heights|vertigo|no top floor|not floor 4|avoid top floor|fear of heights)\b/i.test(raw)) {
    if (!excludedFloors.includes(4)) excludedFloors.push(4);
    mandatoryNotes.push('Avoid Floor 4 (heights)');
  }

  // Check for "no ground floor" / "not floor 1"
  if (!stepFree && /\b(no ground floor|not ground floor|avoid ground floor|not first floor)\b/i.test(raw)) {
    if (!excludedFloors.includes(1)) excludedFloors.push(1);
    mandatoryNotes.push('Avoid Floor 1');
  }

  const allNotes = [...mandatoryNotes, ...flexibleNotes];
  const unrecognizedComment = raw.length > 0 && allNotes.length === 0;
  const needsReview = unrecognizedComment;

  const summary =
    allNotes.length > 0
      ? allNotes.join(' · ')
      : raw
        ? 'Unrecognized booking comment — flagged for interpretation/review'
        : 'Standard assignment rules';

  return {
    mandatory: {
      stepFree,
      minRoomType,
      requiredFloor: requiredFloor ?? (stepFree ? 1 : undefined),
      excludedFloors: Array.from(new Set(excludedFloors)),
      excludedRooms: Array.from(new Set(excludedRooms)),
      notes: mandatoryNotes,
    },
    flexible: {
      preferredFloor: stepFree ? 1 : preferredFloor,
      preferHighFloor: !stepFree && preferHighFloor,
      preferLowFloor,
      preferQuiet,
      preferAwayFromLift,
      preferNearLift,
      preferNearRoom,
      notes: flexibleNotes,
    },
    summary,
    source: 'rule',
    validated: true,
    unrecognizedComment,
    needsReview,
    rawComment: raw,
  };
}

/**
 * Hybrid parser: runs deterministic rules immediately, and enhances ambiguous
 * non-empty comments using Gemini when available and not in rules-only mode.
 * Validates all AI outputs strictly against known hotel geometry (Floors 1–4, rooms x01–x05).
 */
export async function parsePreferencesHybrid(
  comment: string,
  explicitStepFree: boolean,
  gemini: GeminiService,
  rulesOnly: boolean,
  bookedRoomType?: RoomType,
): Promise<ParsedPreferences> {
  const base = parsePreferencesDeterministic(comment, explicitStepFree, bookedRoomType);
  const raw = String(comment ?? '').trim();

  // Skip LLM call if comment is empty, rules-only, or Gemini unavailable
  if (!raw || rulesOnly || !gemini.isAvailable) {
    return base;
  }

  const isSimpleComment = raw.length < 18 && base.mandatory.notes.length === 0 && base.flexible.notes.length === 0;
  if (isSimpleComment) return base;

  const aiResult = await gemini.generateStructuredJson<GeminiPrefOutput>({
    systemInstruction:
      'You extract structured hotel room constraints from guest booking comments for a 4-floor, 20-room hotel. ' +
      'Rooms are 101-105 (Floor 1, step-free), 201-205 (Floor 2), 301-305 (Floor 3), 401-405 (Floor 4). ' +
      'Units ending in 1 or 2 are single, 3 or 4 are double, 5 is family. ' +
      'Never invent amenities (like balcony, pool, sea view, bathtub) that do not exist in the hotel schema. ' +
      'If a guest mentions a wheelchair, cannot climb stairs, limited mobility, or needing ground floor, set mandatoryStepFree=true. ' +
      'If another person is joining or they ask for a bigger/larger bed than single, set minRoomType="double". ' +
      'If 3+ guests or family/kids need space, set minRoomType="family". ' +
      'Distinguish mandatory requirements (accessibility, minimum room size, strict bans) from flexible preferences (quiet, high floor).',
    prompt: `Booked room type: ${bookedRoomType ?? 'unknown'}\nExplicit step_free flag: ${explicitStepFree}\nGuest comment: "${raw}"`,
    schema: PREF_SCHEMA,
    thinkingLevel: 'minimal',
    timeoutMs: 5_000,
  });

  if (!aiResult) {
    return { ...base, source: 'gemini_fallback' };
  }

  // Strictly validate AI output against real hotel facts & keep rule-detected safety/step_free flags
  const explicitFloor = base.mandatory.requiredFloor !== undefined || base.mandatory.excludedFloors.length > 0;
  const stepFree = base.mandatory.stepFree || (!explicitFloor && aiResult.mandatoryStepFree === true);
  const excludedFloors = new Set(base.mandatory.excludedFloors);
  if (!explicitFloor && Array.isArray(aiResult.excludedFloors)) {
    for (const f of aiResult.excludedFloors) {
      if (Number.isInteger(f) && f >= 1 && f <= 4) {
        if (!(stepFree && f === 1)) excludedFloors.add(f);
      }
    }
  }

  let requiredFloor = base.mandatory.requiredFloor ?? (stepFree ? 1 : undefined);
  if (!explicitFloor && !stepFree && !requiredFloor && typeof aiResult.mandatoryFloor === 'number' && aiResult.mandatoryFloor >= 1 && aiResult.mandatoryFloor <= 4) {
    requiredFloor = aiResult.mandatoryFloor;
  }

  let preferredFloor = base.flexible.preferredFloor;
  if (!stepFree && !preferredFloor && typeof aiResult.preferredFloor === 'number' && aiResult.preferredFloor >= 1 && aiResult.preferredFloor <= 4) {
    preferredFloor = aiResult.preferredFloor;
  }

  let minRoomType = base.mandatory.minRoomType;
  if (!minRoomType && aiResult.minRoomType) {
    const normalized = normalizeRoomType(aiResult.minRoomType);
    if (normalized === 'family' || normalized === 'double') minRoomType = normalized;
  }

  const preferNearRoom =
    base.flexible.preferNearRoom ||
    (aiResult.preferNearRoom && VALID_ROOMS.has(aiResult.preferNearRoom.trim())
      ? aiResult.preferNearRoom.trim()
      : undefined);

  const mergedMandatoryNotes = Array.from(
    new Set([...base.mandatory.notes, ...(Array.isArray(aiResult.mandatoryNotes) ? aiResult.mandatoryNotes.slice(0, 3) : [])]),
  ).filter(Boolean);
  const mergedFlexibleNotes = Array.from(
    new Set([...base.flexible.notes, ...(Array.isArray(aiResult.flexibleNotes) ? aiResult.flexibleNotes.slice(0, 3) : [])]),
  ).filter(Boolean);

  const recognizedAny =
    stepFree ||
    Boolean(minRoomType) ||
    Boolean(requiredFloor) ||
    excludedFloors.size > 0 ||
    base.mandatory.excludedRooms.length > 0 ||
    Boolean(preferredFloor) ||
    Boolean(aiResult.preferHighFloor) ||
    Boolean(aiResult.preferLowFloor) ||
    Boolean(aiResult.preferQuiet) ||
    Boolean(aiResult.preferAwayFromLift) ||
    Boolean(aiResult.preferNearLift) ||
    Boolean(preferNearRoom) ||
    mergedMandatoryNotes.length > 0 ||
    mergedFlexibleNotes.length > 0;

  return {
    mandatory: {
      stepFree,
      minRoomType,
      requiredFloor,
      excludedFloors: Array.from(excludedFloors),
      excludedRooms: base.mandatory.excludedRooms,
      notes: mergedMandatoryNotes,
    },
    flexible: {
      preferredFloor: stepFree ? 1 : preferredFloor,
      preferHighFloor: !stepFree && (base.flexible.preferHighFloor || Boolean(aiResult.preferHighFloor)),
      preferLowFloor: base.flexible.preferLowFloor || Boolean(aiResult.preferLowFloor),
      preferQuiet: base.flexible.preferQuiet || Boolean(aiResult.preferQuiet),
      preferAwayFromLift: base.flexible.preferAwayFromLift || Boolean(aiResult.preferAwayFromLift),
      preferNearLift: base.flexible.preferNearLift || Boolean(aiResult.preferNearLift),
      preferNearRoom,
      notes: mergedFlexibleNotes,
    },
    summary: typeof aiResult.summary === 'string' && aiResult.summary.trim() ? aiResult.summary.trim() : base.summary,
    source: 'gemini_validated',
    validated: true,
    unrecognizedComment: raw.length > 0 && !recognizedAny,
    needsReview: raw.length > 0 && !recognizedAny,
    rawComment: raw,
  };
}
