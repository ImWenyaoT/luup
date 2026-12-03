import type { ResearchRole } from "../domain.ts";
import { newId, nowIso } from "../domain.ts";
import type { SessionEvent, SessionRecord } from "./events.ts";

/** Append-only Session log。 */
export class SessionLog {
  readonly record: SessionRecord;

  constructor(
    role: ResearchRole,
    options: { parentSessionId?: string | null; id?: string; createdAt?: string; clock?: () => Date } = {},
  ) {
    const clock = options.clock ?? (() => new Date());
    this.record = {
      id: options.id ?? newId(`sess_${role}`),
      role,
      parentSessionId: options.parentSessionId ?? null,
      events: [],
      createdAt: options.createdAt ?? nowIso(clock),
    };
  }

  static fromRecord(record: SessionRecord): SessionLog {
    const log = new SessionLog(record.role, {
      id: record.id,
      parentSessionId: record.parentSessionId,
      createdAt: record.createdAt,
    });
    log.record.events.push(...structuredClone(record.events));
    return log;
  }

  append(event: SessionEvent): void {
    this.record.events.push(event);
  }

  snapshot(): SessionRecord {
    return {
      ...this.record,
      events: [...this.record.events],
    };
  }
}
