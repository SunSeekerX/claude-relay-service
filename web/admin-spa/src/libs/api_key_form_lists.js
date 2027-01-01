import { getApiKeyTagsApi } from '@/libs/http_apis'
import { isOk } from '@/libs/http_envelope'

export const WEEKLY_RESET_DAY_OPTIONS = [
  { value: 1, label: '周一' },
  { value: 2, label: '周二' },
  { value: 3, label: '周三' },
  { value: 4, label: '周四' },
  { value: 5, label: '周五' },
  { value: 6, label: '周六' },
  { value: 7, label: '周日' }
]

export const WEEKLY_RESET_HOUR_OPTIONS = Array.from({ length: 24 }, (_, hour) => ({
  value: hour,
  label: `${String(hour).padStart(2, '0')}:00`
}))

export const API_KEY_AVAILABLE_SERVICES = [
  { key: 'claude', label: 'Claude' },
  { key: 'gemini', label: 'Gemini' },
  { key: 'codex', label: 'Codex' },
  { key: 'droid', label: 'Droid' },
  { key: 'bedrock', label: 'Bedrock' },
  { key: 'azure', label: 'Azure' },
  { key: 'ccr', label: 'CCR' }
]

export const fetchApiKeyTags = async () => {
  const res = await getApiKeyTagsApi()
  return isOk(res) ? res.data || [] : []
}

export const appendTagFromInput = (tags, inputRef) => {
  if (inputRef.value && inputRef.value.trim()) {
    const tag = inputRef.value.trim()
    if (!tags.includes(tag)) {
      tags.push(tag)
    }
    inputRef.value = ''
  }
}

export const appendRestrictedModelFromForm = (form) => {
  if (form.modelInput && !form.restrictedModels.includes(form.modelInput)) {
    form.restrictedModels.push(form.modelInput)
    form.modelInput = ''
  }
}
