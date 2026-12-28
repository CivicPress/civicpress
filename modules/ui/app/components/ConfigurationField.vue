<template>
  <div
    v-if="field !== undefined"
    class="border rounded-lg p-6 bg-white dark:bg-gray-800"
  >
    <!-- Dynamic form field based on type -->
    <div class="space-y-4">
      <!-- Object / array value (e.g. a credentials block): edit as JSON so it
           doesn't render as "[object Object]" in a text input. -->
      <UFormField
        v-if="isObjectValue"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UTextarea
          :model-value="jsonText"
          :rows="6"
          class="font-mono text-sm"
          @update:model-value="updateJson"
        />
        <p v-if="jsonError" class="mt-1 text-xs text-red-600 dark:text-red-400">
          {{ jsonError }}
        </p>
      </UFormField>

      <!-- String input -->
      <UFormField
        v-else-if="fieldType === 'string'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UInput
          :model-value="value"
          :placeholder="getPlaceholder(field)"
          :type="getInputType(field)"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- Textarea -->
      <UFormField
        v-else-if="fieldType === 'textarea'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UTextarea
          :model-value="value"
          :placeholder="getPlaceholder(field)"
          :rows="3"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- Number input -->
      <UFormField
        v-else-if="fieldType === 'number'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UInput
          :model-value="value"
          type="number"
          :placeholder="getPlaceholder(field)"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- Boolean checkbox -->
      <UFormField
        v-else-if="fieldType === 'boolean'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UCheckbox :model-value="value" @update:model-value="updateValue" />
      </UFormField>

      <!-- Array/Select -->
      <UFormField
        v-else-if="fieldType === 'array'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <USelect
          :model-value="value"
          :items="getSelectOptions(field)"
          :placeholder="getPlaceholder(field)"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- URL input -->
      <UFormField
        v-else-if="fieldType === 'url'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UInput
          :model-value="value"
          type="url"
          :placeholder="getPlaceholder(field)"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- Email input -->
      <UFormField
        v-else-if="fieldType === 'email'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UInput
          :model-value="value"
          type="email"
          :placeholder="getPlaceholder(field)"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- Phone input -->
      <UFormField
        v-else-if="fieldType === 'phone'"
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UInput
          :model-value="value"
          type="tel"
          :placeholder="getPlaceholder(field)"
          @update:model-value="updateValue"
        />
      </UFormField>

      <!-- Default to string input -->
      <UFormField
        v-else
        :label="fieldLabel"
        :description="meta.description"
        :required="meta.required"
      >
        <UInput
          :model-value="value"
          :placeholder="getPlaceholder(field)"
          @update:model-value="updateValue"
        />
      </UFormField>
    </div>

    <!-- Field hint -->
    <div
      v-if="getFieldHint(field)"
      class="mt-3 text-xs text-gray-500 dark:text-gray-400"
    >
      {{ getFieldHint(field) }}
    </div>
  </div>
  <div v-else class="border rounded-lg p-6 bg-white dark:bg-gray-800">
    <p class="text-sm text-gray-600 dark:text-gray-400">
      {{ t('settings.configuration.field.unsupported', { key: fieldKey }) }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { getFieldMeta } from '~/utils/config';

/**
 * Schema for a configuration field as returned by the configuration service.
 * The shape is loose because configs are user-supplied YAML with arbitrary
 * `options`, `hint`, `placeholder` keys; only `type` is load-bearing.
 */
interface ConfigField {
  type?: string;
  placeholder?: string;
  hint?: string;
  options?: Array<{ label?: string; value: string | number | boolean }>;
  [key: string]: unknown;
}

interface Props {
  fieldKey: string;
  // `null` is an unset value in a plain (legacy) file: an empty text field.
  field: ConfigField | null;
  // Loose: configs are dynamic YAML; the template binds `value` to many
  // Nuxt UI inputs (UInput, UTextarea, USwitch, USelect, ...) each
  // expecting a different `AcceptableValue` type. `unknown` would force
  // a per-binding cast for no real safety win.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- see note
  value: any;
}

const props = defineProps<Props>();
const { t } = useI18n();
const emit = defineEmits<{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors `value` typing
  update: [key: string, value: any];
}>();

// Computed properties
const fieldLabel = computed(() => {
  // Convert snake_case to Title Case (the last part of a dotted key)
  return (props.fieldKey.split('.').pop() || props.fieldKey)
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
});

const meta = computed(() => getFieldMeta(props.field));

const fieldType = computed(() => {
  const f = props.field || {};
  if (!f.type) return 'string';

  const type = f.type;
  if (type.startsWith('string:')) {
    return type.split(':')[1]; // e.g., 'string:textarea' -> 'textarea'
  }

  return type;
});

// An object/array value has no scalar input; edit it as JSON instead of
// rendering "[object Object]" (e.g. a notifications channel `credentials` block
// nested deeper than the form's flat fields reach).
const isObjectValue = computed(
  () => props.value !== null && typeof props.value === 'object'
);
const jsonText = ref('');
const jsonError = ref('');
watch(
  () => props.value,
  (v) => {
    if (v !== null && typeof v === 'object') {
      jsonText.value = JSON.stringify(v, null, 2);
      jsonError.value = '';
    }
  },
  { immediate: true }
);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- UTextarea payload
const updateJson = (text: any) => {
  jsonText.value = text;
  try {
    const parsed = text.trim() === '' ? null : JSON.parse(text);
    jsonError.value = '';
    emit('update', props.fieldKey, parsed);
  } catch {
    jsonError.value = t('settings.configuration.field.invalidJson');
  }
};

// Helper functions
const getPlaceholder = (field: ConfigField | null) => {
  if (field?.placeholder) return field.placeholder;

  // Generate placeholder based on field type
  switch (fieldType.value) {
    case 'email':
      return t('settings.configuration.field.enterEmail');
    case 'url':
      return 'https://example.com';
    case 'phone':
      return '+1 (555) 123-4567';
    case 'textarea':
      return t('settings.configuration.field.enterDescription');
    default:
      return t('settings.configuration.field.enter', {
        label: fieldLabel.value.toLowerCase(),
      });
  }
};

const getInputType = (field: ConfigField | null) => {
  if (field?.type && field.type.startsWith('string:')) {
    const subtype = field.type.split(':')[1];
    switch (subtype) {
      case 'email':
        return 'email';
      case 'url':
        return 'url';
      case 'phone':
        return 'tel';
      default:
        return 'text';
    }
  }
  return 'text';
};

const getSelectOptions = (field: ConfigField | null) => {
  if (field?.options && Array.isArray(field.options)) {
    return field.options.map((option) => ({
      label: option.label || String(option.value),
      value: option.value,
    }));
  }
  return [];
};

const getFieldHint = (field: ConfigField | null) => {
  if (field?.hint) return field.hint;

  // Generate hints based on field type
  switch (fieldType.value) {
    case 'url':
      return t('settings.configuration.field.hintUrl');
    case 'email':
      return t('settings.configuration.field.hintEmail');
    case 'phone':
      return t('settings.configuration.field.hintPhone');
    default:
      return null;
  }
};

// Event handlers
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- mirrors `value` typing
const updateValue = (newValue: any) => {
  emit('update', props.fieldKey, newValue);
};
</script>
