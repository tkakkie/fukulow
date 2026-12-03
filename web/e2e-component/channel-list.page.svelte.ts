import { mount } from 'svelte'
import ChannelList from '../src/ChannelList.svelte'
import type { Channel } from '../src/channels.svelte'

const denied = { allowed: false }
const channel: Channel = {
  id: 'target', kind: 'channel', archived: false, name: 'Channel', visibility: 'public',
  capabilities: {
    can_add_members: denied, can_remove_members: denied, can_manage_managers: denied,
    can_leave: { allowed: true }, can_rename: denied, can_archive: denied,
  },
}
let updated = $state(false)
let pending = false
const result = document.createElement('output')
document.body.append(result)
const start = () => {
  pending = true
  return () => { pending = false }
}

mount(ChannelList, {
  target: document.getElementById('app')!,
  props: {
    get channels() { return updated ? [{ ...channel, name: 'Renamed Channel' }] : [channel] },
    selectedId: null,
    channelUnreadCount: () => updated ? 1 : 0,
    get onchannelpointer() { return updated ? () => start() : start },
    onselect: () => { result.textContent = pending ? 'Prefetch joined' : 'Prefetch lost' },
  },
})
Object.assign(globalThis, { updateChannelRow: () => { updated = true } })
