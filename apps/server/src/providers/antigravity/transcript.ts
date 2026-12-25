import { DatabaseSync } from 'node:sqlite';

export interface Turn {
  task: string;
  started: number;
  answer?: string;
  ended?: number;
}

// agy 1.6 stores protobuf messages in SQLite. Only read the visible input/output
// and timestamps. Tool arguments, reasoning and other fields stay in the CLI.
function field(data: Uint8Array, number: number): Uint8Array | number | undefined {
  let offset = 0;
  function varint(): number {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < data.length; shift += 7) {
      const byte = data[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128) return value;
    }
    throw new Error('Invalid agy protobuf varint');
  }
  while (offset < data.length) {
    const key = varint();
    const wire = key & 7;
    const match = Math.floor(key / 8) === number;
    if (wire === 0) {
      const value = varint();
      if (match) return value;
    } else if (wire === 2) {
      const size = varint();
      if (offset + size > data.length) throw new Error('Truncated agy protobuf field');
      if (match) return data.subarray(offset, offset + size);
      offset += size;
    } else if (wire === 1 || wire === 5) {
      offset += wire === 1 ? 8 : 4;
    } else {
      throw new Error('Unsupported agy protobuf field');
    }
  }
}

function timestamp(metadata: Uint8Array, key: number): number | undefined {
  const time = field(metadata, key);
  if (!(time instanceof Uint8Array)) return;
  const ms = Number(field(time, 1)) * 1000 + Math.floor(Number(field(time, 2) ?? 0) / 1e6);
  return Number.isFinite(new Date(ms).getTime()) ? ms : undefined;
}

export function readTurns(path: string): Turn[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const turns: Turn[] = [];
    let current: Turn | undefined;
    const steps = db.prepare(`
      SELECT step_type, status, metadata, step_payload FROM steps
      WHERE step_type IN (14, 15) AND step_format = 0 ORDER BY idx
    `);
    for (const step of steps.iterate()) {
      const user = step.step_type === 14;
      if (user) current = undefined;
      if (!(step.metadata instanceof Uint8Array) || !(step.step_payload instanceof Uint8Array)) continue;
      const message = field(step.step_payload, user ? 19 : 20);
      if (!(message instanceof Uint8Array)) continue;
      const body = field(message, user ? 2 : 1);
      if (!(body instanceof Uint8Array)) continue;
      const text = Buffer.from(body).toString('utf8').trim();
      if (!text) continue;
      if (user) {
        const started = timestamp(step.metadata, 1);
        if (!started) continue;
        current = { task: text, started };
        turns.push(current);
      } else if (current && step.status === 3 && !field(message, 7)) {
        // A planner response with tool calls is intermediate, even if it has text.
        const ended = timestamp(step.metadata, 8) ?? timestamp(step.metadata, 7);
        if (!ended || ended < current.started) continue;
        current.answer = text;
        current.ended = ended;
      }
    }
    return turns;
  } finally {
    db.close();
  }
}
