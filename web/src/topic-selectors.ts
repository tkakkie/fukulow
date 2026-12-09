import type { Message, TimelineItem, TopicSummary } from './api'
import { countSequencesAfter, type TopicEvidence } from './message-window'
import { latestMessageCopy, mergeMessageState } from './identity-order'

export type TopicSummaryError = 'retryable' | 'non_retryable'
export type TopicBaseline = { asOfSeq: number; summary: TopicSummary }
export type TopicLine = {
  kind: 'topic'
  topicId: string
  position: number
  baseline: TopicBaseline | null
  latestMessage: Message
  messageCount: number | null
  summaryError: TopicSummaryError | null
}
export type MainTimelineLine = Extract<TimelineItem, { kind: 'message' }> | TopicLine
export const linePosition = (line: MainTimelineLine) => line.kind === 'message' ? line.message.created_seq : line.position

/** Projection records never supply cursor evidence; only the controller's unfiltered window is input here. */
export function selectMainTimeline(messages: Message[], pageMessages: Iterable<Message>, baselines: Iterable<TopicBaseline>, evidence?: TopicEvidence): MainTimelineLine[] {
  const records = new Map<number, Message>()
  for (const m of pageMessages) records.set(m.created_seq, m)
  for (const m of messages) records.set(m.created_seq, records.has(m.created_seq) ? latestMessageCopy(records.get(m.created_seq)!, m) : m)
  const topics = new Map<string, TopicLine>()
  for (const baseline of baselines) {
    const summary = baseline.summary
    topics.set(summary.id, { kind: 'topic', topicId: summary.id, position: summary.last_seq,
      baseline, latestMessage: summary.latest_message, messageCount: summary.message_count, summaryError: null })
  }
  const lines: MainTimelineLine[] = []
  for (const m of records.values()) {
    if (m.deleted) continue
    if (m.topic_id === null) { lines.push({ kind: 'message', message: m }); continue }
    let topic = topics.get(m.topic_id)
    if (!topic) {
      topic = { kind: 'topic', topicId: m.topic_id, position: m.created_seq, baseline: null, latestMessage: m, messageCount: null, summaryError: null }
      topics.set(m.topic_id, topic)
    } else {
      if (!evidence && topic.baseline && m.created_seq > topic.baseline.asOfSeq) topic.messageCount = (topic.messageCount ?? 0) + 1
      if (topic.latestMessage.deleted && m.id !== topic.latestMessage.id) {
        topic.latestMessage = m
        topic.position = m.created_seq
      } else {
        topic.latestMessage = latestMessageCopy(topic.latestMessage, m)
        topic.position = Math.max(topic.position, m.created_seq)
      }
    }
  }
  if (evidence) for (const topic of topics.values()) {
    topic.position = Math.max(topic.position, evidence.sequences.get(topic.topicId)?.at(-1)?.end ?? 0)
    if (topic.baseline) topic.messageCount = topic.baseline.asOfSeq < Math.max(evidence.floor, evidence.mutations.get(topic.topicId) ?? 0) ? null : topic.baseline.summary.message_count +
      countSequencesAfter(evidence.sequences.get(topic.topicId) ?? [], topic.baseline.asOfSeq)
  }
  return [...lines, ...topics.values()].sort((a, b) => linePosition(a) - linePosition(b))
}

export function selectTopicMessages(topicId: string, messages: Message[], pageMessages: Iterable<Message>): Message[] {
  const records = new Map<number, Message>()
  const matching = new Set(messages.filter(m => m.topic_id === topicId).map(m => m.id))
  for (const m of pageMessages) if (m.topic_id === topicId || matching.has(m.id)) records.set(m.created_seq, m)
  for (const m of messages) if (m.topic_id === topicId || records.has(m.created_seq))
    records.set(m.created_seq, mergeMessageState(records.get(m.created_seq), m))
  return [...records.values()].filter(m => m.topic_id === topicId && !m.deleted).sort((a, b) => a.created_seq - b.created_seq)
}
