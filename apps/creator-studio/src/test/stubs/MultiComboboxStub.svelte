<script lang="ts">
  let {
    options,
    value,
    onValueChange,
  }: {
    options: { value: string; label: string }[];
    value: string[];
    onValueChange: (v: string[]) => void;
  } = $props();
</script>

{#each options as o (o.value)}
  <button
    type="button"
    data-option={o.label}
    onclick={() =>
      onValueChange(
        value.includes(o.value) ? value.filter((v) => v !== o.value) : [...value, o.value]
      )}
  >
    {o.label}
  </button>
{/each}
