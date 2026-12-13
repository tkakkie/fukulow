<script lang="ts">
  import StatusBanner from './ui/StatusBanner.svelte'

  let { message }: { message: string } = $props()
</script>

<StatusBanner tone="danger" role="alert" {message} />
