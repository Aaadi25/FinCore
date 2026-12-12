export interface SseEvent {
  type: string;
  data: any;
}

/** Incremental SSE parser for fetch() streams (EventSource cannot POST or send auth headers). */
export function createSseParser(onEvent: (e: SseEvent) => void) {
  let buffer = '';
  return (chunk: string) => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const type = /^event: (.*)$/m.exec(block)?.[1] ?? 'message';
      const dataLine = /^data: (.*)$/m.exec(block)?.[1];
      if (dataLine === undefined) continue;
      try {
        onEvent({ type, data: JSON.parse(dataLine) });
      } catch {
        /* ignore malformed event */
      }
    }
  };
}
