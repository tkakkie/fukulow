import { createSubscriber } from 'svelte/reactivity'
import type { Topics } from './topics'

/** Reactive reads and user intents only; the session owns the controller lifetime. */
export function topicsAdapter(topics: Topics, channel: string) {
  const subscribe = createSubscriber(update => topics.subscribe(update, channel))
  return {
    get state() { subscribe(); return topics.get(channel) },
    loadMain: () => topics.loadMain(channel),
    loadMainLatest: (place?: () => boolean) => topics.loadMainLatest(channel, place),
    loadList: () => topics.loadList(channel),
    loadTopic: (id: string) => topics.loadTopic(channel, id),
    loadTopicLatest: (id: string, place?: () => boolean) => topics.loadTopicLatest(channel, id, place),
    releaseTopic: (id: string) => topics.releaseTopic(channel, id),
    bindMainPin: (pinned: () => boolean) => topics.bindMainPin(channel, pinned),
    bindTopicPin: (id: string, pinned: () => boolean) => topics.bindTopicPin(channel, id, pinned),
    setMainPinned: (pinned: boolean) => topics.setMainPinned(channel, pinned),
    setTopicPinned: (id: string, pinned: boolean) => topics.setTopicPinned(channel, id, pinned),
    loadSummary: (id: string) => topics.loadSummary(channel, id),
    ensureSummary: (id: string) => topics.ensureSummary(channel, id),
    retrySummary: (id: string) => topics.retrySummary(channel, id),
  }
}
export type TopicsAdapter = ReturnType<typeof topicsAdapter>
