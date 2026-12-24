import {
  ALLOWED_TOPICS,
  type GuestMessage,
  type MessageAnalysis,
  type MessageTopic,
  type RoomInfo,
} from '../shared/types.ts';
import {
  containsForbiddenPromise,
  detectRefundRequest,
  detectSafetyRisk,
} from './decisionValidator.ts';
import type { GeminiService } from './geminiService.ts';

interface GeminiMessageOutput {
  topics: string[];
  isSafetyRisk: boolean;
  isRefundRequest: boolean;
  mentionsBrokenEquipment: boolean;
  affectedRoom?: string;
  equipmentIssue?: string;
  replyText: string;
  reasoning: string;
}

const MESSAGE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    topics: {
      type: 'array',
      items: { type: 'string' },
    },
    isSafetyRisk: { type: 'boolean' },
    isRefundRequest: { type: 'boolean' },
    mentionsBrokenEquipment: { type: 'boolean' },
    affectedRoom: { type: 'string' },
    equipmentIssue: { type: 'string' },
    replyText: { type: 'string' },
    reasoning: { type: 'string' },
  },
  required: ['topics', 'isSafetyRisk', 'isRefundRequest', 'mentionsBrokenEquipment', 'replyText', 'reasoning'],
};

const VALID_ROOMS = new Set([
  '101', '102', '103', '104', '105',
  '201', '202', '203', '204', '205',
  '301', '302', '303', '304', '305',
  '401', '402', '403', '404', '405',
]);

const BROKEN_EQUIPMENT_PATTERNS = [
  /\b(broken|not working|doesn't work|won't work|stopped working|out of order|leaking|leak|dripping|flooding|no hot water|cold water only|no power|power out|fuse|tripped|outlet|socket|light(s)? (flicker|out|dead|broken)|ac|air con(ditioning)?|heater|heating|radiator|thermostat|shower|toilet|drain|clogged|sink|tap|faucet|tv|television|remote|wifi|wi-fi|lock|key ?card|door|window|handle|safe|kettle|fridge|refrigerator|microwave|smoke detector|alarm|fan|exhaust|pipe|curtain|blind|bed frame|lamp)\b/i,
];

export function extractRoomFromText(text: string, fallbackRoom?: string): string | undefined {
  const match = /\b(?:room\s*)?([1-4]0[1-5])\b/i.exec(text);
  if (match && VALID_ROOMS.has(match[1])) {
    return match[1];
  }
  if (fallbackRoom && VALID_ROOMS.has(fallbackRoom)) {
    return fallbackRoom;
  }
  return undefined;
}

export function classifyMessageDeterministic(
  message: Pick<GuestMessage, 'text' | 'room' | 'guestName'>,
  rooms: RoomInfo[],
): MessageAnalysis {
  const text = message.text.trim();
  const topics = new Set<MessageTopic>();

  const isSafety = detectSafetyRisk(text);
  const isRefund = detectRefundRequest(text);

  if (isSafety) topics.add('safety');
  if (isRefund) topics.add('refund');

  if (
    /\b(noise|noisy|loud|music|party|banging|shouting|stomping|barking|neighbor|neighbour|can't sleep|cannot sleep|quiet|construction|drilling)\b/i.test(text) ||
    /\b(ruido|ruidoso|m[uú]sica alta|bruit|bruyant|l[äa]rm|laut|rumore|barulho)\b/i.test(text) ||
    /(噪音|太吵|吵闹|睡不着)/i.test(text)
  ) {
    topics.add('noise');
  }
  if (
    /\b(late arrival|arriv(?:e|ing|al)\s+late|arrive after|delayed flight|flight delayed|late (?:to\s+)?check[- ]?in|after midnight|stuck in traffic|running late|check in late)\b/i.test(text) ||
    /\b(llegada tard[ií]a|llegar tarde|vuelo retrasado|arriv[ée]e tardive|vol retard[ée]|sp[äa]te anreise|versp[äa]tet|arrivo in ritardo|chegada tardia)\b/i.test(text) ||
    /(晚到|深夜入住|航班延误|延迟入住)/i.test(text)
  ) {
    topics.add('late_arrival');
  }
  if (
    /\b(early check[- ]?in|arrive early|check in early|drop (off )?(bags|luggage)|before check[- ]?in|room ready early)\b/i.test(text) ||
    /\b(check[- ]?in temprano|llegar temprano|arriv[ée]e anticip[ée]e|fr[üu]her check[- ]?in|check[- ]?in anticipato)\b/i.test(text) ||
    /(提前入住|早到|寄存行李)/i.test(text)
  ) {
    topics.add('early_checkin');
  }
  if (
    /\b(lost|forgot|left behind|left my|misplaced|missing item|charger|passport|wallet|keys|ring|coat|jacket|bag|phone|found my)\b/i.test(text) ||
    /\b(perd[ií]|olvid[ée]|dej[ée] mi|pasaporte|cartera|perdu|oubli[ée]|verloren|vergessen|perso|dimenticato|esqueci)\b/i.test(text) ||
    /(遗失|丢了|忘了|落下|充电器|护照|钱包|钥匙)/i.test(text)
  ) {
    topics.add('lost_property');
  }

  const hasEquipmentMatch =
    BROKEN_EQUIPMENT_PATTERNS.some((rx) => rx.test(text)) ||
    /\b(no funciona|roto|fuga|gotea|sin agua caliente|ne marche pas|cass[ée]|kaputt|defekt|funktioniert nicht|rotto|non funziona|quebrado)\b/i.test(text) ||
    /(坏了|漏水|没热水|没电|空调不制冷|打不开|故障)/.test(text);

  if (
    hasEquipmentMatch ||
    /\b(room\s*(problem|issue|dirty|unclean|mess|stain|smell|odor|odour|bugs|towels?|pillows?|blankets?|sheets?|heating|cooling|cold|hot|water|wifi|tv|light|lock|door|window|bathroom|toilet|shower|sink|ac))\b/i.test(
      text,
    ) ||
    /\b((?:extra|more|missing|no|dirty|clean|fresh|need(?:s)?|only one)\s+(?:towels?|pillows?|blankets?|sheets?|linens?|soap|toilet paper)|room (?:is |was )?(?:dirty|unclean|messy|freezing|boiling)|(?:stains?|bad smell|foul odor|odour|bugs|cockroach(?:es)?|ants|mold|mould))\b/i.test(
      text,
    ) ||
    /\b(sucia|toallas|almohadas|sale|serviettes|schmutzig|handt[üu]cher|sporca|asciugamani)\b/i.test(text) ||
    /(脏|异味|毛巾|枕头|被子|虫子|霉)/.test(text)
  ) {
    topics.add('room_problem');
  }

  if (
    topics.size === 0 ||
    (/\?/.test(text) && /\b(what|when|where|how|do you|is there|is \w+ available|can i|could you tell|breakfast|parking|wifi password|checkout time|check-out|policy|address)\b/i.test(text))
  ) {
    if (topics.size === 0 || /\b(breakfast|parking|checkout time|check-out|wifi password|directions|address|hours|policy|luggage)\b/i.test(text)) {
      topics.add('question');
    }
  }

  if (topics.size === 0) {
    topics.add('question');
  }

  const affectedRoom = extractRoomFromText(text, message.room);
  const mentionsBrokenEquipment =
    hasEquipmentMatch &&
    Boolean(affectedRoom) &&
    !/\b(dirty towel|extra towel|extra pillow|no towels|missing towel|dirty sheet|housekeeping only)\b/i.test(text);

  const equipmentIssue = mentionsBrokenEquipment
    ? text.slice(0, 140)
    : undefined;

  const sortedTopics = Array.from(topics);
  const escalate = sortedTopics.includes('refund') || sortedTopics.includes('safety');
  const roomObj = affectedRoom ? rooms.find((r) => r.room === affectedRoom) : undefined;

  const suggestedReply = buildSafeDeterministicReply({
    guestName: message.guestName,
    topics: sortedTopics,
    escalate,
    affectedRoom,
    roomObj,
    mentionsBrokenEquipment,
  });

  const reasoningParts = [`Topics: ${sortedTopics.join(', ')}`];
  if (isSafety) reasoningParts.push('Safety keyword match -> escalate=true, 30m deadline');
  else if (isRefund) reasoningParts.push('Refund/compensation request -> escalate=true');
  else reasoningParts.push('Routine inquiry -> escalate=false');
  if (mentionsBrokenEquipment && affectedRoom) {
    reasoningParts.push(`Maintenance flagged for room ${affectedRoom}`);
  }

  return {
    topics: sortedTopics,
    escalate,
    isSafety,
    isRefund,
    mentionsBrokenEquipment,
    affectedRoom,
    equipmentIssue,
    suggestedReply,
    source: 'rule',
    reasoning: reasoningParts.join(' · '),
  };
}

function buildSafeDeterministicReply(params: {
  guestName?: string;
  topics: MessageTopic[];
  escalate: boolean;
  affectedRoom?: string;
  roomObj?: RoomInfo;
  mentionsBrokenEquipment: boolean;
}): string {
  const { guestName, topics, affectedRoom, mentionsBrokenEquipment } = params;
  const greeting = guestName ? `Dear ${guestName},` : 'Hello,';
  const roomRef = affectedRoom ? `room ${affectedRoom}` : 'your room';
  const lines: string[] = [];

  if (topics.includes('safety')) {
    lines.push(
      `Thank you for alerting us immediately regarding the safety concern${affectedRoom ? ` in ${roomRef}` : ''}. Your safety is our top priority—we are escalating this urgently to our on-duty management team right away.`,
    );
    lines.push(
      'If there is any immediate danger, please move to a safe area away from the hazard and contact local emergency services immediately. Our team is reviewing this right now and will follow up with you promptly.',
    );
  } else {
    if (topics.includes('room_problem')) {
      if (mentionsBrokenEquipment && affectedRoom) {
        lines.push(
          `Thank you for letting us know about the equipment issue in ${roomRef}. We apologize for the inconvenience and have logged this for our maintenance team to inspect and attend to as soon as possible.`,
        );
      } else {
        lines.push(
          `Thank you for letting us know about the issue with ${roomRef}. We apologize for the inconvenience and have noted it for our operations team to review promptly.`,
        );
      }
    }
    if (topics.includes('noise')) {
      lines.push(
        `We are sorry to hear about the noise disturbance. We have recorded your concern so our front desk team can follow up appropriately.`,
      );
    }
    if (topics.includes('late_arrival')) {
      lines.push(
        `Thank you for letting us know about your late arrival. We have noted this on your booking details and look forward to welcoming you when you arrive.`,
      );
    }
    if (topics.includes('early_checkin')) {
      lines.push(
        `Thank you for requesting an early check-in. Room availability is subject to housekeeping turnover, and we will assign a ready room matching your booking as soon as one becomes available.`,
      );
    }
    if (topics.includes('lost_property')) {
      lines.push(
        `Thank you for letting us know about your misplaced item. We have logged the details for our team to check and will update you if it is located.`,
      );
    }
    if (topics.includes('refund')) {
      lines.push(
        `We have received your request regarding a refund or billing adjustment and have escalated it to our hotel management team for formal review. Our team will follow up directly regarding the outcome.`,
      );
    }
    if (topics.includes('question') && lines.length === 0) {
      lines.push(
        `Thank you for reaching out to Azzurro Hotels. We have received your message and our front desk team is here to assist you with any details you need during your stay.`,
      );
    }
  }

  return `${greeting} ${lines.join(' ')} Kind regards, Azzurro Hotels Reception`;
}

/**
 * Hybrid message processor: deterministic rules always run first to guarantee safety,
 * refund escalation, allowed-topic compliance, and zero-promise guardrails.
 * Gemini adds nuanced multi-topic detection and empathetic context-aware replies when available.
 */
export async function analyzeMessageHybrid(
  message: GuestMessage,
  rooms: RoomInfo[],
  gemini: GeminiService,
  rulesOnly: boolean,
): Promise<MessageAnalysis> {
  const base = classifyMessageDeterministic(message, rooms);

  if (rulesOnly || !gemini.isAvailable) {
    return base;
  }

  const roomContext = message.room ? `Known guest room: ${message.room}.` : 'Guest room unknown.';
  const aiResult = await gemini.generateStructuredJson<GeminiMessageOutput>({
    systemInstruction:
      'You are the front-desk guest communication specialist at Azzurro Hotels. ' +
      `Allowed topics ONLY: ${ALLOWED_TOPICS.join(', ')}. ` +
      'Choose ALL applicable topics from that exact list. ' +
      'Strict escalation policy: escalate is true ONLY for refund requests or potential safety risks. ' +
      'Reply rules: concise (2-4 sentences), empathetic, professional, context-aware. ' +
      'NEVER promise refunds, discounts, credits, or compensation. ' +
      'NEVER claim a repair, cleaning, or action has already been completed. ' +
      'For safety risks, prioritize guest safety, instruct moving to a safe area if needed, and state the team is escalating immediately.',
    prompt: `Guest name: ${message.guestName ?? 'Guest'}\n${roomContext}\nMessage: "${message.text}"`,
    schema: MESSAGE_SCHEMA,
    thinkingLevel: 'minimal',
    timeoutMs: 6_500,
  });

  if (!aiResult) {
    return { ...base, source: 'gemini_fallback' };
  }

  const allowedSet = new Set<string>(ALLOWED_TOPICS);
  const mergedTopics = new Set<MessageTopic>(base.topics);
  if (Array.isArray(aiResult.topics)) {
    for (const t of aiResult.topics) {
      if (allowedSet.has(t)) mergedTopics.add(t as MessageTopic);
    }
  }

  const isSafety = base.isSafety || Boolean(aiResult.isSafetyRisk) || mergedTopics.has('safety');
  const isRefund = base.isRefund || Boolean(aiResult.isRefundRequest) || mergedTopics.has('refund');

  if (isSafety) mergedTopics.add('safety');
  if (isRefund) mergedTopics.add('refund');

  const finalTopics = Array.from(mergedTopics);
  const escalate = finalTopics.includes('refund') || finalTopics.includes('safety');

  const aiRoom = aiResult.affectedRoom && VALID_ROOMS.has(aiResult.affectedRoom.trim())
    ? aiResult.affectedRoom.trim()
    : undefined;
  const affectedRoom = base.affectedRoom ?? aiRoom;

  const mentionsBrokenEquipment =
    base.mentionsBrokenEquipment || (Boolean(aiResult.mentionsBrokenEquipment) && Boolean(affectedRoom));
  const equipmentIssue = mentionsBrokenEquipment
    ? (aiResult.equipmentIssue?.trim() || base.equipmentIssue || message.text.slice(0, 140))
    : undefined;

  let suggestedReply = typeof aiResult.replyText === 'string' ? aiResult.replyText.trim() : '';
  if (!suggestedReply || containsForbiddenPromise(suggestedReply) || suggestedReply.length > 1000) {
    suggestedReply = base.suggestedReply;
  }

  return {
    topics: finalTopics,
    escalate,
    isSafety,
    isRefund,
    mentionsBrokenEquipment,
    affectedRoom,
    equipmentIssue,
    suggestedReply,
    source: 'gemini_validated',
    reasoning: `${aiResult.reasoning || base.reasoning} (validated by rule guardrails)`,
  };
}
