<script setup lang="ts">
import type { DisplayAppearance } from '~/composables/useBroadcastBox';

// A small sketch of the room screen: between meetings, and while recording.
// It shows which parts are on, not the exact look; the appliance draws that.
defineProps<{
  appearance: DisplayAppearance;
  imageUrl?: string;
}>();
const { t } = useI18n();
const k = (key: string) => t(`settings.broadcastBox.roomScreen.${key}`);
</script>

<template>
  <div class="grid grid-cols-2 gap-3" data-testid="screen-preview">
    <figure>
      <div
        class="relative aspect-video overflow-hidden rounded-md bg-gray-900 text-white"
      >
        <img
          v-if="imageUrl"
          :src="imageUrl"
          alt=""
          class="absolute inset-0 size-full"
          :class="
            appearance.image_fit === 'fit' ? 'object-contain' : 'object-cover'
          "
          data-testid="preview-image"
        />
        <span
          v-if="appearance.widgets.clock"
          class="absolute right-2 top-1 text-sm font-semibold drop-shadow"
          data-testid="preview-clock"
          >19:00</span
        >
        <span
          v-if="appearance.widgets.status"
          class="absolute bottom-1 left-2 text-xs drop-shadow"
          data-testid="preview-status"
          >{{ k('preview.ready') }}</span
        >
      </div>
      <figcaption class="mt-1 text-xs text-muted">
        {{ k('preview.waiting') }}
      </figcaption>
    </figure>
    <figure>
      <div
        class="relative aspect-video overflow-hidden rounded-md bg-gray-700 text-white"
      >
        <UIcon
          name="i-lucide-video"
          class="absolute inset-0 m-auto size-6 opacity-50"
        />
        <span
          class="absolute left-2 top-1 rounded bg-red-700 px-1 text-xs font-semibold"
          >● REC</span
        >
        <span
          v-if="appearance.widgets.elapsed"
          class="absolute right-2 top-1 text-xs drop-shadow"
          data-testid="preview-elapsed"
          >0:12:34</span
        >
        <span
          v-if="appearance.widgets.title"
          class="absolute bottom-1 left-2 text-xs drop-shadow"
          data-testid="preview-title"
          >{{ k('preview.title') }}</span
        >
      </div>
      <figcaption class="mt-1 text-xs text-muted">
        {{ k('preview.recording') }}
      </figcaption>
    </figure>
  </div>
</template>
