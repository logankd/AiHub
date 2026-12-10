export interface SessionLostRecord {
  agentId: string;
  story: string;
  role: string;
  state: string;
}

export interface SessionLost {
  gate: string;
  runningAgentIds: string[];
  roles: string[];
}

export const noGateValues = new Set(['', '-']);
const defaultSilenceThresholdMilliseconds = 600_000;

export function buildSessionLost(story: { id: string; gate: string }, records: SessionLostRecord[]): SessionLost | undefined {
  const runningRecords = records.filter(record => record.story === story.id && record.state === 'running');
  if (noGateValues.has(story.gate) && runningRecords.length === 0) {
    return undefined;
  }

  return { gate: story.gate, runningAgentIds: runningRecords.map(record => record.agentId), roles: runningRecords.map(record => record.role) };
}

export function markSilenceAlert(silenceStartByAgentId: Map<string, number>, agentId: string, lastActivityMilliseconds: number, nowMilliseconds: number, thresholdMilliseconds = defaultSilenceThresholdMilliseconds): boolean {
  const silenceStart = silenceStartByAgentId.get(agentId);
  if (silenceStart !== undefined) {
    if (lastActivityMilliseconds <= silenceStart) {
      return false;
    }

    silenceStartByAgentId.delete(agentId);
  }

  if (nowMilliseconds - lastActivityMilliseconds < thresholdMilliseconds) {
    return false;
  }

  silenceStartByAgentId.set(agentId, lastActivityMilliseconds);
  return true;
}
