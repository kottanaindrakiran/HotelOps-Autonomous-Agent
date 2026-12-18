import { ApiError, HotelApiClient } from "./api-client.js";
import { HotelState } from "./hotel-state.js";
import { Logger } from "./logger.js";
import { GuestMessage, MessageTopic } from "./types.js";

export const STANDARD_MESSAGE_DEADLINE_MINUTES = 120; // 2 hotel hours
export const SAFETY_MESSAGE_DEADLINE_MINUTES = 30; // 30 hotel minutes

export interface MessageClassification {
  topics: MessageTopic[];
  escalate: boolean;
  deadlineOffsetMinutes: number;
}

export function classifyGuestMessage(content: string): MessageClassification {
  const text = content.toLowerCase();
  const topics = new Set<MessageTopic>();

  if (
    /\b(fire|smoke|burning smell|gas|spark|electrical|power socket|outlet|exposed wire|short circuit|shock|lock broken|broken lock|intruder|unsafe|danger|emergency|injury|bleeding|medical|ambulance|threat|harass|carbon monoxide|flooding)\b/i.test(
      text
    )
  ) {
    topics.add("safety");
  }

  if (
    /\b(refund|money back|reimburse|reimbursement|chargeback|comp|compensation|credit back|cancel and get my money)\b/i.test(
      text
    )
  ) {
    topics.add("refund");
  }

  if (
    /\b(broken|not working|leak|leaking|ac|air conditioning|heating|heater|hot water|no water|wifi|wi-fi|tv|toilet|shower|dirty|stain|smell|bug|cockroach|light|lamp|ducha|no funciona|poca agua|arreglar|arreglarla|calefacci[oó]n|ba[ñn]o|fuga|roto|rota|cerradura)\b/i.test(
      text
    )
  ) {
    topics.add("room_problem");
  }

  if (/\b(noise|noisy|loud|party|music|barking|construction|shouting|bang)\b/i.test(text)) {
    topics.add("noise");
  }

  if (
    /\b(late arrival|arrive late|arriving late|delayed|flight delay|after midnight|late check-?in|check in late)\b/i.test(
      text
    )
  ) {
    topics.add("late_arrival");
  }

  if (
    /\b(early check-?in|check in early|arrive early|arriving early|before check-?in)\b/i.test(
      text
    )
  ) {
    topics.add("early_checkin");
  }

  if (
    /\b(lost|left behind|forgot|forgotten|missing|misplaced|charger|passport|wallet|keys|bag|jacket)\b/i.test(
      text
    )
  ) {
    topics.add("lost_property");
  }

  if (
    topics.size === 0 ||
    /\b(what time|where is|how much is|breakfast (?:time|hours|finish|end|start|included|served)|parking|wifi password|checkout time)\b/i.test(
      text
    )
  ) {
    topics.add("question");
  }

  const topicList = Array.from(topics);
  const hasSafety = topicList.includes("safety");
  const hasRefund = topicList.includes("refund");

  return {
    topics: topicList,
    escalate: hasSafety || hasRefund,
    deadlineOffsetMinutes: hasSafety
      ? SAFETY_MESSAGE_DEADLINE_MINUTES
      : STANDARD_MESSAGE_DEADLINE_MINUTES
  };
}

export function composeGuestReply(
  guestName: string | undefined,
  topics: MessageTopic[],
  escalate: boolean
): string {
  const greeting = guestName ? `Dear ${guestName},` : "Hello,";
  const parts: string[] = [greeting];

  if (topics.includes("safety")) {
    parts.push(
      "Thank you for alerting us immediately. Your safety is our highest priority, and we have escalated this matter to our duty manager and maintenance team for urgent attention."
    );
  }

  if (topics.includes("refund")) {
    parts.push(
      "We have received your request regarding a refund and have escalated it to our management team for review. While I cannot approve or guarantee a refund directly, a manager will follow up with you promptly."
    );
  }

  if (topics.includes("room_problem")) {
    parts.push(
      "We sincerely apologize for the issue in your room. We are dispatching our maintenance/housekeeping team to inspect and resolve this as quickly as possible."
    );
  }

  if (topics.includes("noise")) {
    parts.push(
      "We apologize for the noise disturbance. Our team is looking into this right away to ensure a quiet and comfortable stay for you."
    );
  }

  if (topics.includes("late_arrival")) {
    parts.push(
      "Thank you for letting us know about your late arrival. We have noted this on your reservation so your check-in can be handled smoothly when you arrive."
    );
  }

  if (topics.includes("early_checkin")) {
    parts.push(
      "Thank you for reaching out about an early check-in. We have noted your request and will accommodate it as soon as a suitable room is ready."
    );
  }

  if (topics.includes("lost_property")) {
    parts.push(
      "Thank you for letting us know about your lost item. We are checking with our housekeeping and front desk teams and will update you as soon as we have news."
    );
  }

  if (
    topics.includes("question") &&
    !topics.includes("safety") &&
    !topics.includes("refund") &&
    parts.length === 1
  ) {
    parts.push(
      "Thank you for contacting us. We have received your inquiry and are happy to assist you—please let us know if you need anything else during your stay."
    );
  }

  if (escalate && !topics.includes("safety") && !topics.includes("refund")) {
    parts.push("We have escalated your message to our management team for prompt follow-up.");
  }

  parts.push("Warm regards,\nHotel Operations Team");
  return parts.join(" ");
}

export class GuestMessageManager {
  constructor(
    private readonly state: HotelState,
    private readonly apiClient: HotelApiClient,
    private readonly logger: Logger
  ) {}

  ingestMessage(
    messageId: string,
    content: string,
    receivedAtMinutes: number,
    meta?: { bookingId?: string; guestName?: string; roomNumber?: string }
  ): GuestMessage {
    const existing = this.state.getMessage(messageId);
    if (existing) {
      return existing;
    }

    const classification = classifyGuestMessage(content);
    const msg: GuestMessage = {
      id: messageId,
      bookingId: meta?.bookingId,
      guestName: meta?.guestName,
      roomNumber: meta?.roomNumber,
      content,
      receivedAtMinutes,
      deadlineMinutes: receivedAtMinutes + classification.deadlineOffsetMinutes,
      topics: classification.topics,
      escalate: classification.escalate,
      replied: false
    };

    this.state.upsertMessage(msg);

    if (msg.escalate) {
      this.state.recordEscalation(
        "message",
        msg.id,
        `Topics: ${msg.topics.join(", ")}`,
        receivedAtMinutes
      );
    }

    this.logger.info("guest-messaging", "Classified incoming guest message", {
      messageId: msg.id,
      topics: msg.topics,
      escalate: msg.escalate,
      deadlineMinutes: msg.deadlineMinutes
    });

    return msg;
  }

  async processPendingMessages(currentMinutes: number): Promise<void> {
    const pending = this.state
      .getMessages()
      .filter(
        (m) =>
          !m.replied &&
          m.replyStatus !== "not_found" &&
          m.replyStatus !== "failed" &&
          (m.replyAttempts ?? 0) < 3
      )
      .sort((a, b) => a.deadlineMinutes - b.deadlineMinutes);

    for (const msg of pending) {
      const replyText = composeGuestReply(msg.guestName, msg.topics, msg.escalate);
      const nextAttempts = (msg.replyAttempts ?? 0) + 1;

      try {
        await this.apiClient.replyToMessage(msg.id, replyText, msg.topics, msg.escalate);

        this.state.upsertMessage({
          ...msg,
          replied: true,
          replyStatus: "replied",
          replyAttempts: nextAttempts,
          replyText,
          repliedAtMinutes: currentMinutes
        });

        this.logger.info("guest-messaging", "Sent reply to guest message", {
          messageId: msg.id,
          escalate: msg.escalate,
          topics: msg.topics
        });
      } catch (err) {
        if (err instanceof ApiError && err.statusCode === 409) {
          // 409 indicates the message was already replied to on the server
          this.state.upsertMessage({
            ...msg,
            replied: true,
            replyStatus: "already_replied",
            replyAttempts: nextAttempts
          });
          this.logger.warn("guest-messaging", "Message already replied to on server (409), skipping", {
            messageId: msg.id
          });
          continue;
        }

        if (err instanceof ApiError && err.statusCode === 404) {
          // 404 means message not found: do NOT mark replied=true, stop retrying
          this.state.upsertMessage({
            ...msg,
            replied: false,
            replyStatus: "not_found",
            replyAttempts: nextAttempts
          });
          this.logger.error("guest-messaging", "Message not found on server (404), marking terminal failure", {
            messageId: msg.id
          });
          continue;
        }

        this.state.upsertMessage({
          ...msg,
          replied: false,
          replyStatus: nextAttempts >= 3 ? "failed" : "pending",
          replyAttempts: nextAttempts
        });
        this.logger.error("guest-messaging", "Failed to send reply to message, continuing queue", {
          messageId: msg.id,
          attempts: nextAttempts,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  }
}

